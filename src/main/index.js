'use strict';

const readline = require('node:readline');
const { tmpdir } = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { application, userAgent } = require('./application');
const { PythonBridge } = require('./workers/python-bridge');
const { JobManager } = require('./jobs/job-manager');
const { MusicBrainzService, candidatesFromAcoustId } = require('./services/musicbrainz.service');
const { MetadataMatchService, normalizeCandidate, calculateMatchScore, skippedMatch, classifyMatchResult } = require('./services/metadata-match.service');
const { selectBestMatch } = require('./services/auto-match.service');
const { matchesTwoFields } = require('./services/match-fields');
const { LrclibService, validateLrc } = require('./services/lrclib.service');
const { validateTemplate } = require('./services/rename.service');
const { buildBatchPatch, changesForPatch } = require('./services/batch-metadata.service');
const { beginMatchStatus, reviewedStatus, savedStatus } = require('./services/record-workflow');
const { OutputFolderSession, pathKey, planOutputEntries, validateOutputFolder } = require('./services/output.service');
const { AUDIO_EXTENSIONS, MAX_ARTWORK_BYTES, AUTO_MATCH_CONCURRENCY, MAX_AUTO_APPLY_TRACKS } = require('../shared/constants');
const { AppError, object, string, stringArray, fileIds, autoMatchFileIds, batchPreviewItems, metadataPatch, batchOperations, publicError } = require('../shared/schemas');

const dataDir = process.env.MUSIC_METADATA_DATA_DIR;
const workerExecutable = process.env.MUSIC_METADATA_WORKER_EXECUTABLE;
if (!dataDir || !workerExecutable) throw new Error('Start the metadata backend from the Tauri host.');
const handlers = new Map();
const nativeRequests = new Map();
let nativeRequestId = 0;
const library = new Map();
let libraryGeneration = 0;
let resettingLibrary = false;
const importedRoots = new Set();
const stagedArtwork = new Map();
const pendingDrafts = new Map();
const previews = new Map();
const activeOutputPaths = new Set();
const outputFolderSession = new OutputFolderSession();
const jobs = new JobManager();
const musicBrainz = new MusicBrainzService();
const metadataMatcher = new MetadataMatchService({ musicBrainz, getSettings: readSettings });
const lrclib = new LrclibService({ userAgent });
const shutdownController = new AbortController();
let worker;
let workerStatus = { ready: false, starting: true, message: 'Starting metadata worker…' };
let shuttingDown = false;
const activeRequests = new Set();
let clearingCache = false;
let shutdownPromise = null;

function settingsPath() { return path.join(dataDir, 'settings.json'); }
function defaults() {
  return {
    theme: 'dark', recursiveImport: true, confirmImport: true, panelRatio: 0.65, acoustIdApiKey: '', discogsToken: '', fpcalcPath: '',
    enableLyricsLookup: true, preferSyncedLyrics: true, preserveExistingLyrics: true,
    exportLrcSidecar: false, requireLyricsReview: true
  };
}

function validateSettings(patch, persisted = false) {
  object(patch, 'settings');
  const schema = defaults();
  const limits = { acoustIdApiKey: 200, discogsToken: 500, fpcalcPath: 4096 };
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(schema, key)) {
      if (persisted) continue;
      throw new AppError('INVALID_REQUEST', 'Unknown setting.');
    }
    let valid = typeof value === 'boolean';
    if (key === 'theme') valid = ['light', 'dark', 'system'].includes(value);
    else if (key === 'panelRatio') valid = Number.isFinite(value) && value >= 0.45 && value <= 0.75;
    else if (Object.hasOwn(limits, key)) {
      valid = typeof value === 'string' && value.length <= limits[key] && !/[\x00-\x1f\x7f]/u.test(value)
        && (key === 'fpcalcPath' || !/\s/u.test(value.trim()));
    }
    if (!valid) throw new AppError('INVALID_REQUEST', `Invalid setting: ${key}.`);
  }
}

function settingsError(error, operation) {
  const denied = ['EPERM', 'EACCES', 'EROFS'].includes(error.code);
  return new AppError(denied ? 'SETTINGS_PERMISSION' : `SETTINGS_${operation.toUpperCase()}`,
    `Cannot ${operation} settings.json${denied ? ' (permission denied)' : ''}. Existing settings were preserved.`);
}

function readSettings() {
  let bytes;
  let found = false;
  try {
    const file = settingsPath();
    if (!fs.lstatSync(file).isFile()) throw new Error('Invalid settings file');
    found = true;
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' && !found) return defaults();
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
  const { outputFolder: _legacyOutputFolder, ...persisted } = parsed;
  return { ...defaults(), ...persisted };
}

function safeSettings(current = readSettings()) {
  const visible = {};
  for (const key of Object.keys(defaults())) visible[key] = current[key];
  for (const key of ['acoustIdApiKey', 'discogsToken']) visible[key] = current[key] ? '••••••••' : '';
  return visible;
}

function writeSettings(patch) {
  validateSettings(patch);
  const next = { ...readSettings(), ...patch };
  for (const key of ['acoustIdApiKey', 'discogsToken', 'fpcalcPath']) {
    if (Object.hasOwn(patch, key)) next[key] = patch[key].trim();
  }
  const file = settingsPath();
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  let created = false;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const previous = fs.lstatSync(file, { throwIfNoEntry: false });
    if (previous && !(previous.mode & 0o200)) throw Object.assign(new Error(), { code: 'EACCES' });
    const fd = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(next, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    if (created) {
      try { fs.unlinkSync(temporary); } catch { /* Preserve the original write error. */ }
    }
    throw settingsError(error, 'write');
  }
  return safeSettings(next);
}

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function send(channel, payload) {
  writeMessage({ kind: 'event', channel, payload });
}

function requestNative(action, payload = null) {
  const id = ++nativeRequestId;
  return new Promise((resolve, reject) => {
    nativeRequests.set(id, { resolve, reject });
    writeMessage({ kind: 'native', id, action, payload });
  });
}

function handle(channel, callback) {
  handlers.set(channel, callback);
}

async function dispatch(channel, payload) {
  if (shuttingDown) return { ok: false, error: { code: 'APP_SHUTTING_DOWN', message: 'The application is shutting down.' } };
  if (resettingLibrary && !['match:draft-result', 'app:can-close'].includes(channel)) {
    return { ok: false, error: { code: 'IMPORT_BUSY', message: 'The current library is being replaced.' } };
  }
  if (clearingCache && !['app:status', 'app:can-close'].includes(channel)) {
    return { ok: false, error: { code: 'CACHE_BUSY', message: 'Wait for cache clearing to finish.' } };
  }
  const handler = handlers.get(channel);
  if (!handler) return { ok: false, error: { code: 'UNAUTHORIZED', message: 'Unknown application request.' } };
  const request = { channel };
  activeRequests.add(request);
  try { return { ok: true, result: await handler(payload) }; }
  catch (error) { return { ok: false, error: publicError(error) }; }
  finally { activeRequests.delete(request); }
}

function cleanupTemporaryArtwork() {
  for (const item of stagedArtwork.values()) {
    if (!item.temporary) continue;
    try { fs.unlinkSync(item.path); } catch (error) { if (error.code !== 'ENOENT') console.error(`Could not remove temporary artwork: ${error.message}`); }
  }
  stagedArtwork.clear();
}

async function performShutdown() {
  shuttingDown = true;
  shutdownController.abort();
  jobs.cancelAll();
  const workerStop = worker ? worker.stop({ gracefulTimeout: 3000, forceTimeout: 1500 }) : Promise.resolve();
  const [, jobsResult] = await Promise.allSettled([workerStop, jobs.waitForIdle(5000)]);
  if (jobsResult.status === 'fulfilled' && !jobsResult.value) console.error('Timed out waiting for active jobs to settle during shutdown.');
  previews.clear();
  cleanupTemporaryArtwork();
  workerStatus = { ready: false, message: 'Metadata worker stopped.' };
}

function requestShutdown(exitCode = 0) {
  if (exitCode) process.exitCode = exitCode;
  if (!shutdownPromise) {
    for (const pending of nativeRequests.values()) pending.reject(new Error('Application is shutting down.'));
    nativeRequests.clear();
    shutdownPromise = performShutdown().catch((error) => console.error(`Shutdown cleanup failed: ${error.message}`));
  }
  return shutdownPromise;
}

function recordFor(id) {
  const record = library.get(id);
  if (!record) throw new AppError('FILE_NOT_FOUND', 'This track is no longer in the current library.');
  return record;
}

function signature(record) { return { fileSize: record.fileSize, modifiedTimeNs: record.modifiedTimeNs }; }

function publicRecord(record, includeArtwork = true) {
  if (includeArtwork) return record;
  return { ...record, artwork: (record.artwork || []).map(({ previewDataUrl, ...item }) => item) };
}

function recordStatusObject(record) {
  if (record?.status && typeof record.status === 'object' && !Array.isArray(record.status)) return record.status;
  return { processingStatus: typeof record?.status === 'string' ? record.status : 'ready' };
}

function publishRecord(record, clearDraft = false) {
  library.set(record.fileId, record);
  send('library:record-updated', { record: publicRecord(record, false), clearDraft });
  return record;
}

function updateRecordStatus(fileId, patch, { clearDraft = false } = {}) {
  const source = recordFor(fileId);
  return publishRecord({ ...source, status: { ...recordStatusObject(source), ...patch } }, clearDraft);
}

function statusError(error, fallbackCode = 'INTERNAL_ERROR') {
  return {
    code: error?.code || fallbackCode,
    message: error?.message || 'An unexpected error occurred.',
    details: error?.details
  };
}

function isConflictError(error) {
  return ['FILE_CHANGED', 'OUTPUT_EXISTS', 'DUPLICATE_OUTPUT', 'OUTPUT_CONFLICT', 'RENAME_COLLISION'].includes(error?.code);
}

function resolveArtworkOperation(input) {
  if (input?.mode === 'replace') {
    const staged = stagedArtwork.get(input.token);
    if (!staged) throw new AppError('ARTWORK_EXPIRED', 'Choose the artwork file again.');
    return { mode: 'replace', path: staged.path };
  }
  return input?.mode === 'remove' ? { mode: 'remove' } : null;
}

async function stageRemoteArtwork(url, signal) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'coverartarchive.org') throw new AppError('INVALID_URL', 'Only Cover Art Archive suggestions can be staged.');
  const response = await fetch(url, {
    redirect: 'follow', signal: AbortSignal.any([signal, shutdownController.signal, AbortSignal.timeout(20000)]),
    headers: { 'User-Agent': musicBrainz.userAgent }
  });
  if (!response.ok) throw new AppError('NETWORK_ERROR', `Artwork download failed (HTTP ${response.status}).`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > MAX_ARTWORK_BYTES) throw new AppError('ARTWORK_TOO_LARGE', 'Artwork must be 15 MB or smaller.');
    chunks.push(chunk);
  }
  const extension = response.headers.get('content-type')?.includes('png') ? '.png' : '.jpg';
  const target = path.join(tmpdir(), `music-metadata-art-${crypto.randomUUID()}${extension}`);
  fs.writeFileSync(target, Buffer.concat(chunks, size), { mode: 0o600 });
  try {
    const details = await worker.request('stage_artwork', { path: target });
    signal.throwIfAborted();
    const token = crypto.randomUUID();
    stagedArtwork.set(token, { path: target, createdAt: Date.now(), temporary: true });
    return { token, ...details };
  } catch (error) {
    fs.rmSync(target, { force: true });
    throw error;
  }
}

function proposeDraft(jobId, record, match) {
  const proposalId = crypto.randomUUID();
  const expiresAt = Date.now() + 15000;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      pendingDrafts.delete(proposalId);
      shutdownController.signal.removeEventListener('abort', abort);
    };
    const abort = () => { cleanup(); reject(shutdownController.signal.reason); };
    const timer = setTimeout(() => {
      cleanup();
      reject(new AppError('DRAFT_APPLY_TIMEOUT', 'The editor did not acknowledge the draft update.'));
    }, 15000);
    pendingDrafts.set(proposalId, {
      match,
      complete(result) { cleanup(); resolve(result); }
    });
    shutdownController.signal.addEventListener('abort', abort, { once: true });
    send('match:draft-proposal', {
      proposalId, expiresAt, jobId, fileId: record.fileId, absolutePath: record.absolutePath,
      ...signature(record), patch: match.patch, artwork: match.artwork
    });
  });
}

function sameSource(record, current) {
  return record.absolutePath === current.absolutePath && record.fileSize === current.fileSize &&
    record.modifiedTimeNs === current.modifiedTimeNs;
}

function skipCompleteTrack(record) {
  const skipped = skippedMatch(record);
  if (skipped) updateRecordStatus(record.fileId, { processingStatus: 'skip', matchStatus: 'skip', matchError: null });
  return skipped;
}

function handleMatchFailure(record, error, signal) {
  const current = library.get(record.fileId);
  if (current && sameSource(record, current) && recordStatusObject(current).processingStatus !== 'saving') {
    const cancelled = signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
    updateRecordStatus(record.fileId, cancelled
      ? { processingStatus: 'cancelled', matchStatus: 'cancelled', matchError: null }
      : { processingStatus: 'error', matchStatus: 'failed', matchError: statusError(error, 'MATCH_FAILED') });
  }
  throw error;
}

async function autoApplyMatch(record, job, { signal }) {
  record = recordFor(record.fileId);
  try {
    return await applyBestMatch(record, job, signal);
  } catch (error) {
    handleMatchFailure(record, error, signal);
  }
}

async function applyBestMatch(record, job, signal) {
  const skipped = skipCompleteTrack(record);
  if (skipped) return { status: 'skipped', result: skipped };
  const result = await metadataMatcher.searchTrack(record, { signal, keepProviderCandidates: true });
  const match = await selectBestMatch(record, result, {
    signal, coverUrl: (id) => musicBrainz.coverArtUrl(id), stageArtwork: stageRemoteArtwork
  });
  const providerErrors = result.providerErrors;
  const outcome = classifyMatchResult({ ...result, candidates: match ? [match] : [] });
  const source = recordFor(record.fileId);
  const sourceStatus = recordStatusObject(source);
  const sourceChanged = !sameSource(record, source) || sourceStatus.processingStatus === 'saving';
  const details = { providerErrors, selection: match?.selection, artworkErrors: match?.artworkErrors };
  let keepArtwork = false;
  try {
    signal.throwIfAborted();
    if (sourceChanged) return { status: 'skipped', result: { ...details, reason: 'SOURCE_CHANGED' } };
    if (!match) {
      updateRecordStatus(record.fileId, {
        processingStatus: outcome.matchStatus, matchStatus: outcome.matchStatus, reviewStatus: null, matchError: outcome.matchError
      });
      return { status: outcome.jobStatus, result: details };
    }
    // An in-flight proposal can finish just before the editor cancels the batch.
    // Its acknowledgement records the actual outcome before the job stops.
    const draft = await proposeDraft(job.id, record, match);
    keepArtwork = draft.appliedFields.includes('artwork');
    if (draft.status === 'applied' || draft.reason === 'NO_CHANGES') {
      const current = recordFor(record.fileId);
      if (sameSource(record, current) && recordStatusObject(current).processingStatus !== 'saving') {
        if (draft.status === 'applied') {
          const matched = { ...current, status: { ...beginMatchStatus(current), matchStatus: 'matched' } };
          publishRecord({ ...matched, status: reviewedStatus(matched) });
        } else {
          updateRecordStatus(record.fileId, { processingStatus: 'matched', matchStatus: 'matched', matchError: null });
        }
      }
    }
    return { status: draft.status, result: { ...details, ...draft } };
  } finally {
    if (match?.artwork && !keepArtwork) {
      const token = match.artwork.token;
      const staged = stagedArtwork.get(token);
      if (staged) {
        stagedArtwork.delete(token);
        try { fs.rmSync(staged.path, { force: true }); }
        catch (error) { send('worker:diagnostic', { message: error.message }); }
      }
    }
  }
}

async function withOutputLock(entry, action) {
  const key = pathKey(entry.outputPath);
  if (activeOutputPaths.has(key)) throw new AppError('OUTPUT_BUSY', 'Another save is already writing this Output file.');
  activeOutputPaths.add(key);
  try { return await action(); }
  finally { activeOutputPaths.delete(key); }
}

function savePreview(type, entries, extra = {}) {
  const previewId = crypto.randomUUID();
  const preview = { previewId, type, entries, createdAt: Date.now(), ...extra };
  previews.set(previewId, preview);
  setTimeout(() => previews.delete(previewId), 10 * 60 * 1000).unref();
  return preview;
}

function lookupMetadata(input, record) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : record.metadata || {};
  const title = typeof value.title === 'string' ? value.title.slice(0, 1000) : '';
  const album = typeof value.album === 'string' ? value.album.slice(0, 1000) : '';
  const rawArtist = Array.isArray(value.artist) ? value.artist : typeof value.artist === 'string' ? [value.artist] : [];
  return { title, album, artist: rawArtist.filter((item) => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 1000)) };
}

function addLyricsOutputPlan(entry, record) {
  const synced = Object.hasOwn(entry.patch || {}, 'syncedLyrics') ? entry.patch.syncedLyrics : record.metadata?.syncedLyrics;
  const exportSidecar = Boolean(synced) && readSettings().exportLrcSidecar;
  const sidecarPath = path.join(path.dirname(entry.outputPath), `${path.basename(entry.outputPath, path.extname(entry.outputPath))}.lrc`);
  const sidecarConflict = fs.existsSync(sidecarPath);
  if (!exportSidecar) return {
    ...entry, exportLrcSidecar: false, sidecarPath: null,
    lyricsWarning: synced && sidecarConflict
      ? `An existing ${path.basename(sidecarPath)} may take priority over embedded lyrics in Navidrome.`
      : null
  };
  return {
    ...entry, patch: { ...entry.patch, syncedLyrics: synced }, exportLrcSidecar: true, sidecarPath,
    outputConflict: entry.outputConflict || (sidecarConflict ? 'OUTPUT_EXISTS' : null),
    changes: [...entry.changes, { field: 'LRC sidecar', before: '(none)', after: sidecarPath }]
  };
}

function emitLyricsLookupDiagnostic(result) {
  const candidate = result?.candidate;
  const synced = candidate?.syncedLyrics || '';
  const validation = validateLrc(synced);
  const syncedLines = validation.valid ? String(synced).split(/\r?\n/u).filter((line) => /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/u.test(line)).length : 0;
  send('worker:diagnostic', { message: '[Lyrics] Source: LRCLIB' });
  send('worker:diagnostic', { message: `[Lyrics] Plain: ${candidate?.plainLyrics ? 'Available' : 'Unavailable'}` });
  send('worker:diagnostic', { message: `[Lyrics] Synced: ${synced ? 'Available' : 'Unavailable'}` });
  send('worker:diagnostic', { message: `[Lyrics] Synced lines: ${syncedLines}` });
  if (synced && !validation.valid) send('worker:diagnostic', { message: '[Lyrics] Timestamp validation: Failed' });
  send('worker:diagnostic', { message: `[Lyrics] Lookup result: ${result?.status || 'unknown'}` });
}

function getPreview(previewId, type) {
  const preview = previews.get(string(previewId, 'previewId', { max: 64, allowEmpty: false }));
  if (!preview || preview.type !== type || Date.now() - preview.createdAt > 10 * 60 * 1000) {
    throw new AppError('PREVIEW_EXPIRED', 'This preview expired. Review the changes again before saving.');
  }
  return preview;
}

async function markSourceSaved(fileId, outputPath) {
  const source = recordFor(fileId);
  const record = {
    ...source,
    lastOutputPath: outputPath,
    status: savedStatus(source)
  };
  return publishRecord(record, true);
}

function registerHandlers() {
  handle('app:status', async () => {
    let settings, settingsError;
    try { settings = safeSettings(); } catch (error) { settingsError = publicError(error); }
    return {
      application,
      worker: workerStatus,
      settings, settingsError,
      outputFolder: outputFolderSession.current,
      count: library.size
    };
  });
  handle('app:can-close', async (payload) => {
    const writing = clearingCache || worker.unfinishedWrites.size > 0 || jobs.hasActiveType('batch-save')
      || [...activeRequests].some(({ channel }) =>
        ['metadata:save', 'batch:save', 'rename:apply', 'settings:set', 'settings:reset'].includes(channel));
    if (payload?.commit === true && !writing) shuttingDown = true;
    return { writing, busy: jobs.activeRuns.size > 0 || activeRequests.size > 1 };
  });
  handle('cache:clear', async () => {
    if (jobs.activeRuns.size || activeRequests.size > 1 || worker.pending.size || worker.unfinishedWrites.size) {
      throw new AppError('CACHE_BUSY', 'Wait for active tasks to finish before clearing the cache.');
    }
    clearingCache = true;
    try {
      const result = await worker.request('clear_cache');
      musicBrainz.cache.clear();
      metadataMatcher.searchCache.clear();
      lrclib.cache.clear();
      return result;
    } finally {
      clearingCache = false;
    }
  });
  handle('app:diagnostics', async () => {
    let settings;
    try { settings = safeSettings(); } catch (error) {
      if (!error.code?.startsWith('SETTINGS_')) throw error;
    }
    const fpcalc = worker.ready && settings ? await worker.request('fpcalc_status', { configuredPath: settings.fpcalcPath }) : null;
    return {
      worker: { ready: worker.ready && workerStatus.ready, version: workerStatus.version, mutagen: workerStatus.mutagen },
      platform: process.platform, architecture: process.arch,
      discogs: settings && Boolean(settings.discogsToken), acoustId: settings && Boolean(settings.acoustIdApiKey),
      fpcalc: fpcalc?.available
    };
  });
  handle('settings:get', async () => safeSettings());
  handle('settings:reset', async () => {
    const preferences = defaults();
    for (const key of ['acoustIdApiKey', 'discogsToken', 'fpcalcPath']) delete preferences[key];
    return writeSettings(preferences);
  });
  handle('settings:set', async (payload) => {
    const patch = object(payload, 'settings');
    validateSettings(patch);
    if (Object.hasOwn(patch, 'fpcalcPath')) {
      const executable = string(patch.fpcalcPath, 'fpcalcPath', { max: 4096 }).trim();
      if (executable && executable !== readSettings().fpcalcPath
          && !await requestNative('confirm-fpcalc', executable)) {
        throw new AppError('FPCALC_NOT_CONFIRMED', 'The Chromaprint executable path was not changed.');
      }
    }
    return writeSettings(patch);
  });

  handle('output:pick-folder', async () => {
    const current = outputFolderSession.current;
    const result = await requestNative('pick-output', current && fs.existsSync(current) ? current : null);
    if (result.canceled) return { canceled: true, path: current };
    const outputFolder = outputFolderSession.select(
      result.filePaths[0],
      [...library.values()].map((record) => record.absolutePath),
      [...importedRoots]
    );
    previews.clear();
    return { canceled: false, path: outputFolder };
  });

  handle('library:pick-files', async () => {
    const result = await requestNative('pick-files', AUDIO_EXTENSIONS.map((value) => value.slice(1)));
    if (result.canceled) return { canceled: true, paths: [] };
    result.filePaths.forEach((file) => importedRoots.add(path.dirname(path.resolve(file))));
    return { canceled: false, paths: result.filePaths };
  });
  handle('library:pick-folder', async () => {
    const result = await requestNative('pick-folder');
    if (result.canceled) return { canceled: true, paths: [] };
    result.filePaths.forEach((folder) => importedRoots.add(path.resolve(folder)));
    return { canceled: false, paths: result.filePaths };
  });
  function selectedPaths(payload) {
    object(payload, 'scan request');
    const paths = stringArray(payload.paths, 'paths', 2000).map((entry) => path.resolve(entry));
    for (const selected of paths) {
      const allowed = [...importedRoots].some((root) => selected === root || path.dirname(selected) === root || selected.startsWith(`${root}${path.sep}`));
      if (!allowed) throw new AppError('INVALID_PATH', 'Scan paths must come from the native import dialog.');
    }
    return paths;
  }
  handle('library:reset-for-import', async (payload) => {
    if (!selectedPaths(payload).length) throw new AppError('INVALID_PATH', 'Select files or a folder to import.');
    resettingLibrary = true;
    try {
      if (!await jobs.resetForImport()) {
        throw new AppError('IMPORT_BUSY', 'Current tasks are still stopping. Try importing again when they finish.');
      }
      libraryGeneration++;
      library.clear();
      previews.clear();
      cleanupTemporaryArtwork();
      return { cleared: true };
    } finally {
      resettingLibrary = false;
    }
  });
  handle('library:scan', async (payload) => {
    const paths = selectedPaths(payload);
    const generation = libraryGeneration;
    const result = await worker.request('scan', {
      paths, recursive: payload.recursive !== false, scanId: payload.scanId
    }, 10 * 60 * 1000);
    if (generation !== libraryGeneration) return { records: [], errors: [], discovered: 0 };
    for (const record of result.records) library.set(record.fileId, record);
    return { ...result, records: result.records.map((record) => publicRecord(record, false)) };
  });
  handle('library:list', async () => [...library.values()].map((record) => publicRecord(record, false)));
  handle('artwork:thumbnail', async (payload) => {
    const request = object(payload);
    const fileId = string(request.fileId, 'fileId', { max: 128, allowEmpty: false });
    const record = recordFor(fileId);
    const imageHash = record.artwork?.[0]?.imageHash;
    if (!imageHash || imageHash !== request.imageHash) return null;
    const thumbnail = await worker.request('artwork_thumbnail', { path: record.absolutePath, imageHash });
    return library.get(fileId)?.artwork?.[0]?.imageHash === imageHash ? thumbnail : null;
  });
  handle('metadata:get', async (payload) => {
    const id = string(object(payload).fileId, 'fileId', { max: 128, allowEmpty: false });
    const record = recordFor(id);
    const generation = libraryGeneration;
    try {
      const fresh = await worker.request('read_metadata', { path: record.absolutePath });
      if (generation !== libraryGeneration) throw new AppError('FILE_NOT_FOUND', 'The library has been replaced.');
      // A match or review can finish while the worker is reading the file.
      const previousStatus = recordStatusObject(recordFor(id));
      const hasOtherError = Boolean(previousStatus.saveError || previousStatus.matchError || previousStatus.error || previousStatus.failed);
      const merged = {
        ...fresh,
        status: {
          ...(fresh.status || {}),
          ...previousStatus,
          processingStatus: previousStatus.processingStatus === 'error' && !hasOtherError ? 'ready' : previousStatus.processingStatus,
          readError: null
        }
      };
      library.set(id, merged);
      return merged;
    } catch (error) {
      if (generation === libraryGeneration) updateRecordStatus(id, { processingStatus: 'error', readError: statusError(error, 'READ_FAILED') });
      throw error;
    }
  });
  handle('metadata:preview', async (payload) => {
    const request = object(payload, 'preview request');
    const record = recordFor(string(request.fileId, 'fileId', { max: 128, allowEmpty: false }));
    const patch = metadataPatch(request.patch || {});
    const artworkOperation = resolveArtworkOperation(request.artworkOperation);
    const result = await worker.request('preview_changes', { path: record.absolutePath, signature: signature(record), patch, artworkOperation });
    let entries = [{ fileId: record.fileId, path: record.absolutePath, signature: signature(record), patch, artworkOperation, changes: result.changes, conflict: result.conflict }];
    entries = planOutputEntries(entries, outputFolderSession.current, [...importedRoots]).map((entry) => addLyricsOutputPlan(entry, record));
    updateRecordStatus(record.fileId, {
      conflict: Boolean(entries[0].conflict || entries[0].outputConflict),
      conflictError: entries[0].outputConflict || (entries[0].conflict ? 'FILE_CHANGED' : null)
    });
    return savePreview('metadata', entries, {
      conflicts: entries[0].conflict || entries[0].outputConflict ? 1 : 0,
      warnings: [...(result.writable ? [] : [result.readOnlyReason]), ...(entries[0].lyricsWarning ? [entries[0].lyricsWarning] : [])],
      outputFolder: entries[0].outputFolder
    });
  });
  handle('metadata:mark-reviewed', async (payload) => {
    const request = object(payload, 'review request');
    const fileId = string(request.fileId, 'fileId', { max: 128, allowEmpty: false });
    const source = recordFor(fileId);
    const status = reviewedStatus(source);
    return publishRecord({ ...source, status: { ...status, matchError: null } }, false);
  });
  handle('metadata:save', async (payload) => {
    const preview = getPreview(object(payload).previewId, 'metadata');
    const entry = preview.entries[0];
    if (!entry.changes.length) return { unchanged: true };
    previews.delete(preview.previewId);
    try {
      updateRecordStatus(entry.fileId, { processingStatus: 'saving', saved: false, done: false, outputVerified: false, saveError: null });
      if (entry.outputConflict) throw new AppError(entry.outputConflict, entry.outputConflict === 'OUTPUT_EXISTS' ? 'The Output file already exists.' : 'Multiple source files map to the same Output name.');
      validateOutputFolder(entry.outputFolder, [entry.path], [...importedRoots]);
      const result = await withOutputLock(entry, () => worker.request('save_metadata', entry, 120000));
      return {
        sourceRecord: await markSourceSaved(entry.fileId, result.outputPath),
        outputRecord: result.record,
        outputPath: result.outputPath,
        sidecarPath: result.sidecarPath || null
      };
    } catch (error) {
      updateRecordStatus(entry.fileId, {
        processingStatus: 'error',
        saved: false,
        done: false,
        outputVerified: false,
        saveError: statusError(error, 'SAVE_FAILED'),
        conflict: isConflictError(error) || recordStatusObject(recordFor(entry.fileId)).conflict
      });
      throw error;
    }
  });

  handle('batch:preview', async (payload) => {
    const request = object(payload, 'batch preview');
    const snapshots = request.items
      ? batchPreviewItems(request.items)
      : batchPreviewItems(fileIds(request.fileIds).map((fileId) => ({ fileId, patch: {}, artworkOperation: null })));
    const operations = batchOperations(request.operations || {});
    const cleanup = request.cleanup === true;
    const find = typeof request.find === 'string' ? request.find : '';
    const replace = typeof request.replace === 'string' ? request.replace : '';
    const sequential = request.sequential === true;
    const batchArtworkOperation = resolveArtworkOperation(request.artworkOperation);
    const entries = [];
    let index = Number(request.startTrack || 1);
    for (const snapshot of snapshots) {
      const record = recordFor(snapshot.fileId);
      const patch = buildBatchPatch(record, snapshot.patch, operations, {
        cleanup, find, replace, sequential, trackNumber: index
      });
      if (sequential) index += 1;
      const changes = changesForPatch(record, patch);
      const artworkOperation = batchArtworkOperation || resolveArtworkOperation(snapshot.artworkOperation);
      if (artworkOperation) changes.push({ field: 'artwork', before: `${record.artwork?.length || 0} embedded image(s)`, after: artworkOperation.mode });
      let conflict = false;
      try {
        const current = fs.statSync(record.absolutePath, { bigint: true });
        conflict = current.size !== BigInt(record.fileSize) || current.mtimeNs !== BigInt(record.modifiedTimeNs);
      } catch { conflict = true; }
      entries.push({ fileId: snapshot.fileId, path: record.absolutePath, signature: signature(record), patch, artworkOperation, changes, conflict, writable: record.capabilities?.writeTags !== false });
    }
    let planned = planOutputEntries(entries, outputFolderSession.current, [...importedRoots])
      .map((entry) => addLyricsOutputPlan(entry, recordFor(entry.fileId)));
    const sidecarCounts = new Map();
    for (const entry of planned) if (entry.sidecarPath) {
      const key = pathKey(entry.sidecarPath); sidecarCounts.set(key, (sidecarCounts.get(key) || 0) + 1);
    }
    planned = planned.map((entry) => entry.sidecarPath && sidecarCounts.get(pathKey(entry.sidecarPath)) > 1
      ? { ...entry, outputConflict: entry.outputConflict || 'DUPLICATE_OUTPUT', conflict: true }
      : entry);
    for (const entry of planned) {
      updateRecordStatus(entry.fileId, {
        conflict: Boolean(entry.conflict || entry.outputConflict),
        conflictError: entry.outputConflict || (entry.conflict ? 'FILE_CHANGED' : null)
      });
    }
    const readOnly = planned.filter((entry) => !entry.writable && entry.changes.length).length;
    const conflicts = planned.filter((entry) => (entry.conflict || entry.outputConflict) && entry.changes.length).length;
    const warnings = [];
    if (readOnly) warnings.push(`${readOnly} read-only file(s) will fail.`);
    if (conflicts) warnings.push(`${conflicts} source or Output name conflict(s) will be reported without overwriting files.`);
    const lyricsPriorityWarnings = planned.filter((entry) => entry.lyricsWarning).length;
    if (lyricsPriorityWarnings) warnings.push(`${lyricsPriorityWarnings} file(s) have an existing LRC sidecar that may take priority over embedded lyrics in Navidrome.`);
    return savePreview('batch', planned, {
      affected: planned.filter((entry) => entry.changes.length).length,
      operations, conflicts, warnings, outputFolder: planned[0]?.outputFolder || validateOutputFolder(outputFolderSession.current, [], [...importedRoots])
    });
  });
  handle('batch:save', async (payload) => {
    if (jobs.hasActiveType('batch-save')) throw new AppError('BATCH_SAVE_IN_PROGRESS', 'A batch save is already running.');
    const preview = getPreview(object(payload).previewId, 'batch');
    const job = jobs.create('batch-save', preview.entries, async (entry) => {
      if (!entry.changes.length) return { status: 'skipped', result: { fileId: entry.fileId, reason: 'NO_CHANGES' } };
      try {
        updateRecordStatus(entry.fileId, { processingStatus: 'saving', saved: false, done: false, outputVerified: false, saveError: null });
        if (entry.outputConflict) throw new AppError(entry.outputConflict, entry.outputConflict === 'OUTPUT_EXISTS' ? 'The Output file already exists.' : 'Multiple source files map to the same Output name.');
        validateOutputFolder(entry.outputFolder, [entry.path], [...importedRoots]);
        const result = await withOutputLock(entry, () => worker.request('save_metadata', entry, 120000));
        await markSourceSaved(entry.fileId, result.outputPath);
        return { status: 'saved', result: { fileId: entry.fileId, outputPath: result.outputPath, sidecarPath: result.sidecarPath || null } };
      } catch (error) {
        updateRecordStatus(entry.fileId, {
          processingStatus: 'error',
          saved: false,
          done: false,
          outputVerified: false,
          saveError: statusError(error, 'SAVE_FAILED'),
          conflict: isConflictError(error) || recordStatusObject(recordFor(entry.fileId)).conflict
        });
        throw error;
      }
    }, { inProgressStatus: 'saving' });
    previews.delete(preview.previewId);
    return job;
  });

  handle('artwork:pick', async () => {
    const result = await requestNative('pick-artwork');
    if (result.canceled) return { canceled: true };
    const selected = result.filePaths[0];
    const details = await worker.request('stage_artwork', { path: selected });
    const token = crypto.randomUUID();
    stagedArtwork.set(token, { path: selected, createdAt: Date.now() });
    return { canceled: false, token, ...details };
  });
  handle('artwork:stage-remote', async (payload) => {
    const url = string(object(payload).url, 'url', { max: 500, allowEmpty: false });
    return stageRemoteArtwork(url, shutdownController.signal);
  });

  handle('rename:preview', async (payload) => {
    const request = object(payload); const ids = fileIds(request.fileIds); const template = validateTemplate(request.template);
    const files = ids.map((id) => { const record = recordFor(id); return { fileId: id, path: record.absolutePath, signature: signature(record), metadata: record.metadata }; });
    const outputFolder = validateOutputFolder(outputFolderSession.current, files.map((item) => item.path), [...importedRoots]);
    const result = await worker.request('rename_preview', { template, files });
    const planned = planOutputEntries(
      result.items.map((item) => ({ ...item, path: item.from })),
      outputFolder,
      [...importedRoots],
      (item) => path.basename(item.to)
    ).map((item) => ({ ...item, to: item.outputPath, changed: true, collision: Boolean(item.collision || item.outputConflict) }));
    return savePreview('rename', planned, { blocked: planned.some((item) => item.collision), template, outputFolder });
  });
  handle('rename:apply', async (payload) => {
    const preview = getPreview(object(payload).previewId, 'rename');
    if (preview.blocked) throw new AppError('RENAME_COLLISION', 'Resolve rename collisions before applying.');
    for (const entry of preview.entries) validateOutputFolder(entry.outputFolder, [entry.from], [...importedRoots]);
    const result = await worker.request('rename_apply', { items: preview.entries });
    previews.delete(preview.previewId); return result;
  });

  handle('match:search', async (payload) => {
    const request = object(payload); const record = recordFor(string(request.fileId, 'fileId', { max: 128, allowEmpty: false }));
    const result = skipCompleteTrack(record) || await metadataMatcher.searchTrack(record, { signal: shutdownController.signal });
    return { ...result, coverArtBase: 'https://coverartarchive.org', noMatch: result.status !== 'skip' && result.candidates.length === 0 };
  });
  handle('match:batch-start', async (payload) => {
    const request = object(payload, 'match batch');
    const autoApply = request.mode === 'auto-apply';
    if (request.mode !== undefined && !['manual', 'auto-apply'].includes(request.mode)) {
      throw new AppError('INVALID_REQUEST', 'Unknown Auto Match mode.');
    }
    if (jobs.hasActiveType('metadata-match') || jobs.hasActiveType('metadata-auto-apply')) {
      throw new AppError('AUTO_MATCH_IN_PROGRESS', 'An Auto Match batch is already running. Cancel it in Jobs before starting another.');
    }
    const ids = autoMatchFileIds(request.fileIds, autoApply ? MAX_AUTO_APPLY_TRACKS : undefined);
    const records = ids.map(recordFor);
    const providers = metadataMatcher.providerStatuses();
    if (autoApply) return jobs.create('metadata-auto-apply', records, autoApplyMatch, {
      concurrency: AUTO_MATCH_CONCURRENCY,
      inProgressStatus: 'searching',
      compactProgress: true,
      publicData: { providers, applied: 0 }
    });
    return jobs.create('metadata-match', records, async (record, _job, context) => {
      const current = recordFor(record.fileId);
      const skipped = skipCompleteTrack(current);
      if (skipped) return { status: 'skipped', result: skipped };
      publishRecord({ ...current, status: beginMatchStatus(current) }, false);
      try {
        const result = await metadataMatcher.searchTrack(recordFor(record.fileId), context);
        const { jobStatus, matchStatus, matchError } = classifyMatchResult(result);
        updateRecordStatus(record.fileId, {
          processingStatus: matchStatus,
          matchStatus,
          matchError
        });
        return { status: jobStatus, result: { ...result, status: matchStatus } };
      } catch (error) {
        handleMatchFailure(current, error, context.signal);
      }
    }, {
      concurrency: AUTO_MATCH_CONCURRENCY,
      inProgressStatus: 'searching',
      publicData: { providers }
    });
  });
  handle('match:draft-result', async (payload) => {
    const request = object(payload);
    const id = string(request.proposalId, 'proposalId', { max: 64, allowEmpty: false });
    const pending = pendingDrafts.get(id);
    if (!pending) throw new AppError('DRAFT_APPLY_EXPIRED', 'This draft update has expired.');
    const appliedFields = [...new Set(stringArray(request.appliedFields, 'appliedFields', 30))]
      .filter((field) => Object.hasOwn(pending.match.patch, field) || (field === 'artwork' && pending.match.artwork));
    const reason = ['DRAFT_CHANGED', 'SOURCE_CHANGED', 'TRACK_REMOVED', 'SAVE_IN_PROGRESS'].includes(request.reason) ? request.reason : 'NO_CHANGES';
    if (appliedFields.length) pending.complete({ status: 'applied', appliedFields });
    else if (request.reason === 'CANCELLED') pending.complete({ status: 'cancelled', appliedFields });
    else pending.complete({ status: 'skipped', reason, appliedFields });
    return { acknowledged: true };
  });
  handle('match:fingerprint', async (payload) => {
    const request = object(payload); const record = recordFor(string(request.fileId, 'fileId', { max: 128, allowEmpty: false }));
    const skipped = skipCompleteTrack(record);
    if (skipped) return { ...skipped, fingerprintGenerated: false, noMatch: false };
    const settings = readSettings();
    const key = settings.acoustIdApiKey;
    if (!key) throw new AppError('API_KEY_MISSING', 'Add an AcoustID API key in Settings before using fingerprint matching.');
    const fp = await worker.request('fingerprint', { path: record.absolutePath, configuredPath: settings.fpcalcPath }, 130000);
    const matches = await worker.request('acoustid', { ...fp, apiKey: key }, 30000);
    const fingerprintProvider = { displayName: 'AcoustID / MusicBrainz' };
    const candidates = candidatesFromAcoustId(matches).map((candidate) => {
      const normalized = normalizeCandidate({
        sourceId: candidate.id,
        title: candidate.title,
        artist: candidate.artist,
        album: candidate.album,
        releaseDate: candidate.date,
        releaseId: candidate.releaseId,
        musicBrainzRecordingId: candidate.id,
        providerConfidence: candidate.score / 100
      }, record.fileId, fingerprintProvider);
      normalized.matchScore = calculateMatchScore(record, normalized, { fingerprintConfidence: candidate.score / 100 });
      return normalized;
    }).filter((candidate) => matchesTwoFields(record.metadata, candidate));
    if (candidates.length) {
      updateRecordStatus(record.fileId, { processingStatus: 'matched', matchStatus: 'matched', matchError: null });
    }
    return { ...matches, candidates, fingerprintGenerated: true, noMatch: candidates.length === 0 };
  });
  handle('match:cover-url', async (payload) => ({ url: musicBrainz.coverArtUrl(string(object(payload).releaseId, 'releaseId', { max: 64 })) }));

  handle('lyrics:search', async (payload) => {
    const request = object(payload, 'lyrics request');
    const record = recordFor(string(request.fileId, 'fileId', { max: 128, allowEmpty: false }));
    const result = await lrclib.lookup(record, lookupMetadata(request.metadata, record), { signal: shutdownController.signal });
    emitLyricsLookupDiagnostic(result);
    return result;
  });
  handle('lyrics:batch-start', async (payload) => {
    const request = object(payload, 'lyrics batch');
    const items = Array.isArray(request.items) ? request.items : [];
    const ids = autoMatchFileIds(items.map((item) => item?.fileId));
    const metadataById = new Map(items.map((item) => [item.fileId, item.metadata]));
    if (jobs.hasActiveType('lyrics-lookup')) throw new AppError('LYRICS_LOOKUP_IN_PROGRESS', 'A lyrics lookup batch is already running.');
    return jobs.create('lyrics-lookup', ids.map(recordFor), async (record, _job, context) => {
      const result = await lrclib.lookup(record, lookupMetadata(metadataById.get(record.fileId), record), context);
      emitLyricsLookupDiagnostic(result);
      const status = result.status === 'notFound' ? 'noMatch' : 'matched';
      return { status, result };
    }, { concurrency: 1, inProgressStatus: 'searching', publicData: { provider: 'LRCLIB' } });
  });

  handle('jobs:cancel', async (payload) => ({ canceled: jobs.cancel(string(object(payload).jobId, 'jobId', { max: 64, allowEmpty: false })) }));
  handle('system:open-path', async (payload) => {
    const record = recordFor(string(object(payload).fileId, 'fileId', { max: 128, allowEmpty: false }));
    await requestNative('reveal-file', record.absolutePath); return { opened: true };
  });
}

async function startWorker() {
  worker = new PythonBridge({ workerExecutable, databasePath: path.join(dataDir, 'library.sqlite3') });
  worker.on('event', (event) => send('worker:event', event));
  worker.on('diagnostic', (message) => send('worker:diagnostic', { message }));
  try {
    const handshake = await worker.start();
    workerStatus = handshake.mutagenAvailable
      ? { ready: true, message: 'Metadata worker ready.' }
      : { ready: false, message: 'Mutagen is missing from the metadata worker.' };
    workerStatus.version = handshake.workerVersion;
    workerStatus.mutagen = handshake.mutagenVersion;
  } catch (error) {
    workerStatus = { ready: false, message: error.message, code: error.code };
  }
  send('worker:status', workerStatus);
}

registerHandlers();
jobs.on('progress', (progress, item) => send('jobs:progress',
  progress.type === 'metadata-auto-apply' && item ? { ...progress, item } : progress));
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const started = startWorker();
lines.on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { kind, id, channel, payload } = message;
  if (kind === 'native-result') {
    const pending = nativeRequests.get(id);
    nativeRequests.delete(id);
    if (message.error) pending?.reject(new AppError('NATIVE_ERROR', message.error));
    else pending?.resolve(payload);
  } else if (kind === 'invoke') {
    // Settings and the in-memory library are available before the worker handshake.
    if (channel !== 'app:status' && channel !== 'app:can-close' && channel !== 'library:list') await started;
    writeMessage({ kind: 'result', id, payload: await dispatch(channel, payload) });
  }
});
lines.once('close', () => requestShutdown());
for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => { requestShutdown(exitCode); lines.close(); process.stdin.pause(); });
}
// A stopped host can close the pipe while a queued event is being written.
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') console.error(error.message);
  lines.close();
  process.stdin.pause();
});
