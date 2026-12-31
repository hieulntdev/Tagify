'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AppError, object, publicError } = require('../../shared/schemas');
const { privateDirectory, readProfileFile } = require('./profile');

const credentialLimits = { acoustIdApiKey: 200, discogsToken: 500 };
const credentialKeys = Object.keys(credentialLimits);
const providerNames = { acoustIdApiKey: 'AcoustID', discogsToken: 'Discogs' };
const credentialMessages = {
  CREDENTIAL_UNAVAILABLE: 'The system credential store is unavailable. Unlock it or try again.',
  CREDENTIAL_DENIED: 'The system denied credential access. Check the credential store permissions and try again.',
  CREDENTIAL_CANCELLED: 'Credential access was cancelled. Try again when ready.',
  CREDENTIAL_CONFLICT: 'Legacy and system credentials differ. Resolve the conflict in the system credential store and retry.',
  CREDENTIAL_INVALID: 'The system credential store returned an invalid credential.',
  CREDENTIAL_VERIFY: 'The system credential could not be verified. Retry before using that provider.',
  SETTINGS_BUSY: 'Another Tagify instance is updating Settings. Try again.',
  SETTINGS_PERMISSION: 'Cannot lock Settings. Check the application profile permissions.'
};

function defaults() {
  return {
    theme: 'dark', recursiveImport: true, confirmImport: true, panelRatio: 0.65, fpcalcPath: '',
    enableLyricsLookup: true, preferSyncedLyrics: true, preserveExistingLyrics: true,
    exportLrcSidecar: false, requireLyricsReview: true
  };
}

function validateSettings(patch, persisted = false) {
  object(patch, 'settings');
  const schema = defaults();
  const limits = { ...credentialLimits, fpcalcPath: 4096 };
  for (const [key, value] of Object.entries(patch)) {
    if (persisted && key === 'credentialMigration') {
      if (value !== 1) throw new AppError('SETTINGS_INVALID', 'Invalid credential migration state.');
      continue;
    }
    if (!Object.hasOwn(schema, key) && !Object.hasOwn(credentialLimits, key)) {
      if (persisted) continue;
      throw new AppError('INVALID_REQUEST', 'Unknown setting.');
    }
    let valid = typeof value === 'boolean';
    if (key === 'theme') valid = ['light', 'dark', 'system'].includes(value);
    else if (key === 'panelRatio') valid = Number.isFinite(value) && value >= 0.45 && value <= 0.75;
    else if (Object.hasOwn(limits, key)) {
      valid = typeof value === 'string' && value.isWellFormed() && value.length <= limits[key]
        && !/[\x00-\x1f\x7f]/u.test(value) && (key === 'fpcalcPath' || !/\s/u.test(value.trim()));
    }
    if (!valid) throw new AppError('INVALID_REQUEST', `Invalid setting: ${key}.`);
  }
}

function settingsError(error, operation) {
  const denied = ['EPERM', 'EACCES', 'EROFS'].includes(error.code);
  return new AppError(denied ? 'SETTINGS_PERMISSION' : `SETTINGS_${operation.toUpperCase()}`,
    `Cannot ${operation} settings.json${denied ? ' (permission denied)' : ''}. Existing settings were preserved.`);
}

class Settings {
  constructor(dataDir, requestNative) {
    this.dataDir = dataDir;
    this.requestNative = requestNative;
    this.queue = Promise.resolve();
    this.writingCredential = false;
    this.closing = false;
  }

  load() {
    let bytes;
    try {
      privateDirectory(this.dataDir);
      bytes = readProfileFile(this.dataDir, 'settings.json');
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw settingsError(error, 'read');
    }
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new AppError('SETTINGS_JSON', 'settings.json contains invalid JSON or encoding. Settings were preserved.');
    }
    try {
      validateSettings(parsed, true);
    } catch {
      throw new AppError('SETTINGS_INVALID', 'settings.json contains invalid values. Settings were preserved.');
    }
    return parsed;
  }

  preferences(parsed = this.load()) {
    const { outputFolder, acoustIdApiKey, discogsToken, credentialMigration, ...ordinary } = parsed;
    return { ...defaults(), ...ordinary };
  }

  async native(operation, key, value) {
    if (this.closing && operation !== 'unlock') {
      throw new AppError('CREDENTIAL_CANCELLED', credentialMessages.CREDENTIAL_CANCELLED);
    }
    const writing = operation === 'create' || operation === 'set';
    if (writing) this.writingCredential = true;
    let reply;
    try {
      reply = await this.requestNative('credential-store', { operation, key, value });
    } catch {
      throw new AppError('CREDENTIAL_UNAVAILABLE', credentialMessages.CREDENTIAL_UNAVAILABLE);
    } finally {
      if (writing) this.writingCredential = false;
    }
    if (Object.hasOwn(credentialMessages, reply?.code)) {
      throw new AppError(reply.code, credentialMessages[reply.code]);
    }
    if (operation === 'get' && (reply?.value === null || typeof reply?.value === 'string')) return reply.value;
    if (operation === 'check' && typeof reply?.configured === 'boolean') return reply.configured;
    if (reply?.ok === true && !['get', 'check'].includes(operation)) return;
    throw new AppError('CREDENTIAL_UNAVAILABLE', credentialMessages.CREDENTIAL_UNAVAILABLE);
  }

  withLock(action) {
    const run = this.queue.then(async () => {
      await this.native('lock');
      try { return await action(); }
      finally { await this.native('unlock'); }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  hasLegacy(parsed) {
    return credentialKeys.some((key) => Object.hasOwn(parsed, key));
  }

  async migrateLocked(parsed) {
    if (!this.hasLegacy(parsed)) return;
    const entries = credentialKeys.map((key) => [key, parsed[key]?.trim()]).filter(([, value]) => value);
    const current = await Promise.all(entries.map(([key]) => this.native('get', key)));
    for (const [index, [, value]] of entries.entries()) {
      if (current[index] !== null && current[index] !== value) {
        throw new AppError('CREDENTIAL_CONFLICT', credentialMessages.CREDENTIAL_CONFLICT);
      }
    }
    for (const [index, [key, value]] of entries.entries()) {
      if (current[index] === null) await this.native('create', key, value);
    }
    for (const [key, value] of entries) {
      if (await this.native('get', key) !== value) {
        throw new AppError('CREDENTIAL_VERIFY', credentialMessages.CREDENTIAL_VERIFY);
      }
    }
    // Leave verified matching items in place on failure. The original file
    // remains the retry checkpoint until one atomic secret-free replacement.
    this.commit(this.preferences(parsed));
  }

  async migrate() {
    if (this.hasLegacy(this.load())) {
      await this.withLock(() => this.migrateLocked(this.load()));
    }
  }

  commit(preferences) {
    if (this.closing) throw new AppError('CREDENTIAL_CANCELLED', credentialMessages.CREDENTIAL_CANCELLED);
    const file = path.join(this.dataDir, 'settings.json');
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    let created = false;
    let published = false;
    try {
      const previous = fs.lstatSync(file, { throwIfNoEntry: false });
      if (previous && !(previous.mode & 0o200)) throw Object.assign(new Error(), { code: 'EACCES' });
      const fd = fs.openSync(temporary, 'wx', 0o600);
      created = true;
      try {
        fs.writeFileSync(fd, JSON.stringify({ ...preferences, credentialMigration: 1 }, null, 2));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file);
      published = true;
      if (process.platform !== 'win32') {
        const parent = fs.openSync(this.dataDir, 'r');
        try { fs.fsyncSync(parent); }
        finally { fs.closeSync(parent); }
      }
    } catch (error) {
      if (created && !published) {
        try { fs.unlinkSync(temporary); } catch { /* The temporary file contains preferences only. */ }
      }
      if (published) throw new AppError('SETTINGS_SYNC', 'Settings were replaced but disk synchronization could not be confirmed.');
      throw settingsError(error, 'write');
    }
  }

  async statuses() {
    try {
      await this.migrate();
    } catch (error) {
      return { acoustIdApiKey: null, discogsToken: null, credentialError: publicError(error) };
    }
    const status = {};
    await Promise.all(credentialKeys.map(async (key) => {
      try { status[key] = await this.native('check', key); }
      catch (error) {
        status[key] = null;
        status.credentialError = publicError(error);
      }
    }));
    return status;
  }

  snapshot(status = {}) {
    const preferences = this.preferences();
    const visible = Object.fromEntries(Object.keys(defaults()).map((key) => [key, preferences[key]]));
    for (const key of credentialKeys) visible[key] = status[key] == null ? null : status[key] ? '••••••••' : '';
    if (status.credentialError) visible.credentialError = status.credentialError;
    return visible;
  }

  async visible() {
    this.load();
    return this.snapshot(await this.statuses());
  }

  async update(patch) {
    validateSettings(patch);
    const outcomes = {};
    for (const key of credentialKeys) {
      if (patch[key]?.trim()) outcomes[key] = 'not attempted';
    }
    try {
      await this.withLock(async () => {
        const parsed = this.load();
        await this.migrateLocked(parsed);
        const { acoustIdApiKey, discogsToken, ...preferences } = patch;
        for (const key of Object.keys(outcomes)) {
          const value = patch[key].trim();
          outcomes[key] = 'unverified';
          try {
            await this.native('set', key, value);
          } catch (error) {
            // A lost reply can follow a successful write. Only explicit rejections
            // establish failure without a read-back.
            if (['CREDENTIAL_DENIED', 'CREDENTIAL_CANCELLED', 'CREDENTIAL_INVALID'].includes(error.code)) {
              outcomes[key] = 'failed';
            }
            throw error;
          }
          if (await this.native('get', key) !== value) {
            throw new AppError('CREDENTIAL_VERIFY', credentialMessages.CREDENTIAL_VERIFY);
          }
          outcomes[key] = 'saved';
        }
        if (Object.hasOwn(preferences, 'fpcalcPath')) preferences.fpcalcPath = preferences.fpcalcPath.trim();
        this.commit({ ...this.preferences(parsed), ...preferences });
      });
    } catch (error) {
      if (!Object.keys(outcomes).length) throw error;
      const { code, message } = publicError(error);
      const summary = Object.entries(outcomes).map(([key, result]) => `${providerNames[key]} ${result}`).join(', ');
      throw new AppError(code, `${summary}. ${message}`, { credentialOutcomes: outcomes });
    }
    return this.visible();
  }

  async get(key) {
    await this.migrate();
    return this.native('get', key);
  }

  reset() {
    const { fpcalcPath, ...preferences } = defaults();
    return this.update(preferences);
  }
}

module.exports = { Settings, validateSettings };
