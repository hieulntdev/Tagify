'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Settings } = require('../../src/main/services/settings');
const { mockCredentialHost } = require('../integration/fixtures/credential-host.cjs');

const mask = '••••••••';
const marker = 'fixture-only-ñ';
const second = 'fixture-only-二';
const legacy = { theme: 'light', futurePreference: true, discogsToken: marker, acoustIdApiKey: second };

test('Settings rejects a granting ACL even with mode 0600', { skip: process.platform !== 'darwin' }, t => {
  const f = fixture(t, legacy);
  const { execFileSync } = require('node:child_process');
  execFileSync('chmod', ['+a', 'everyone allow read', f.file]);
  assert.throws(() => f.settings.load(), { code: 'SETTINGS_PERMISSION' });
  assert.match(execFileSync('ls', ['-le', f.file], { encoding: 'utf8' }), /allow read/);
  assert.deepEqual(f.calls, []);
});

function fixture(t, previous) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-settings-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const file = path.join(dir, 'settings.json');
  if (previous) fs.writeFileSync(file, JSON.stringify(previous), { mode: 0o600 });
  const host = mockCredentialHost();
  const calls = [];
  const native = (action, payload) => {
    assert.equal(action, 'credential-store');
    calls.push(payload.operation);
    return host(payload);
  };
  const seed = (key, value) => {
    host({ operation: 'lock' });
    host({ operation: 'set', key, value });
    host({ operation: 'unlock' });
  };
  return { dir, file, calls, native, seed, host, settings: new Settings(dir, native) };
}

test('startup can read preferences while Keychain waits and quitting cannot commit a late migration', async (t) => {
  const f = fixture(t, legacy);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const settings = new Settings(f.dir, async (action, payload) => {
    if (payload.operation === 'get') await pending;
    return f.native(action, payload);
  });
  const visible = settings.visible();
  await new Promise(resolve => setImmediate(resolve));
  const snapshot = settings.snapshot();
  assert.equal(snapshot.theme, 'light');
  assert.equal(snapshot.discogsToken, null);
  assert.equal(snapshot.acoustIdApiKey, null);
  assert.equal(settings.writingCredential, false);
  settings.closing = true;
  release();
  assert.equal((await visible).credentialError.code, 'CREDENTIAL_CANCELLED');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), legacy);
  assert.ok(!f.calls.includes('create'));
  assert.equal(f.calls.at(-1), 'unlock');
});

test('new profile, Unicode credential lifecycle, empty input and Reset Preferences', async (t) => {
  const f = fixture(t);
  assert.equal((await f.settings.visible()).discogsToken, '');
  assert.equal(fs.existsSync(f.file), false);
  assert.equal((await f.settings.update({ theme: 'light', discogsToken: marker, acoustIdApiKey: second })).discogsToken, mask);
  const restarted = new Settings(f.dir, f.native);
  assert.equal(await restarted.get('discogsToken'), marker);
  assert.equal(await restarted.get('acoustIdApiKey'), second);
  await restarted.update({ discogsToken: 'updated', acoustIdApiKey: '' });
  assert.equal(await restarted.get('discogsToken'), 'updated');
  assert.equal(await restarted.get('acoustIdApiKey'), second);
  await assert.rejects(restarted.update({ discogsToken: '\ud800' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(restarted.update({ credentialMigration: 1 }), { code: 'INVALID_REQUEST' });
  const reset = await restarted.reset();
  assert.equal(reset.theme, 'dark');
  assert.equal(reset.discogsToken, mask);
  assert.equal(reset.acoustIdApiKey, mask);
  assert.deepEqual(fs.readdirSync(f.dir), ['settings.json']);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /discogsToken|acoustIdApiKey|fixture-only|updated/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
});

test('migration is idempotent across same-process concurrency and restart with a matching item', async (t) => {
  const f = fixture(t, legacy);
  f.seed('acoustIdApiKey', second);
  const [first, concurrent] = await Promise.all([f.settings.visible(), f.settings.visible()]);
  assert.equal(first.discogsToken, mask);
  assert.equal(concurrent.acoustIdApiKey, mask);
  assert.equal(f.calls.filter((operation) => operation === 'create').length, 1);
  assert.equal((await new Settings(f.dir, f.native).visible()).discogsToken, mask);
  const parsed = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(parsed.credentialMigration, 1);
  assert.equal(parsed.theme, 'light');
  assert.equal(parsed.futurePreference, true);
  assert.doesNotMatch(JSON.stringify(parsed), /fixture-only|discogsToken|acoustIdApiKey/);
});

test('conflicts preserve both stores and preflight before creating any items', async (t) => {
  const f = fixture(t, legacy);
  f.seed('discogsToken', 'different');
  const result = await f.settings.visible();
  assert.equal(result.theme, 'light');
  assert.equal(result.discogsToken, null);
  assert.equal(result.credentialError.code, 'CREDENTIAL_CONFLICT');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), legacy);
  assert.equal(f.host({ operation: 'get', key: 'acoustIdApiKey' }).value, null);
  assert.equal(f.host({ operation: 'get', key: 'discogsToken' }).value, 'different');
  await assert.rejects(f.settings.reset(), { code: 'CREDENTIAL_CONFLICT' });
});

for (const stage of ['lock', 'first store', 'second store', 'read-back', 'settings write', 'after commit']) {
  test(`migration reconciles interruption at ${stage}`, async (t) => {
    const f = fixture(t, legacy);
    let creates = 0;
    let committed = false;
    const settings = new Settings(f.dir, (action, payload) => {
      if (payload.operation === 'create') creates++;
      const abort = (stage === 'lock' && payload.operation === 'lock')
        || (stage === 'first store' && payload.operation === 'create' && creates === 1)
        || (stage === 'second store' && payload.operation === 'create' && creates === 2)
        || (stage === 'read-back' && payload.operation === 'get' && creates === 2)
        || (stage === 'after commit' && committed && payload.operation === 'check');
      return abort ? { code: 'CREDENTIAL_UNAVAILABLE', message: marker } : f.native(action, payload);
    });
    const commit = settings.commit.bind(settings);
    settings.commit = (prefs) => {
      assert.doesNotMatch(JSON.stringify(prefs), /fixture-only|acoustIdApiKey|discogsToken/);
      if (stage === 'settings write') throw Object.assign(new Error(), { code: 'SETTINGS_WRITE' });
      commit(prefs);
      committed = true;
    };
    const result = await settings.visible();
    assert.equal(result.discogsToken, null);
    assert.ok(result.credentialError);
    assert.doesNotMatch(JSON.stringify(result), /fixture-only/);
    assert.deepEqual(fs.readdirSync(f.dir), ['settings.json']);
    const parsed = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    if (stage === 'after commit') assert.equal(parsed.discogsToken, undefined);
    else assert.deepEqual(parsed, legacy);
    const restarted = new Settings(f.dir, f.native);
    assert.equal((await restarted.visible()).discogsToken, mask);
    assert.equal(await restarted.get('acoustIdApiKey'), second);
    assert.equal(await restarted.get('discogsToken'), marker);
  });
}

test('migration validates corrupt state and differentiates denial, cancellation and missing', async (t) => {
  const f = fixture(t, { ...legacy, credentialMigration: 999 });
  await assert.rejects(f.settings.visible(), { code: 'SETTINGS_INVALID' });
  assert.deepEqual(f.calls, []);
  fs.writeFileSync(f.file, JSON.stringify({ theme: 'dark', credentialMigration: 1 }));
  const settings = new Settings(f.dir, (_action, payload) => {
    if (payload.operation === 'get') return { code: 'CREDENTIAL_CANCELLED' };
    return payload.key === 'discogsToken' ? { code: 'CREDENTIAL_DENIED' } : { configured: false };
  });
  const visible = await settings.visible();
  assert.equal(visible.discogsToken, null);
  assert.equal(visible.acoustIdApiKey, '');
  assert.equal(visible.credentialError.code, 'CREDENTIAL_DENIED');
  await assert.rejects(settings.get('discogsToken'), { code: 'CREDENTIAL_CANCELLED' });
});

test('Discogs retrieves only its token on demand and cancels before sending the request', async (t) => {
  const { DiscogsProvider } = require('../../src/main/services/metadata-match.service');
  const f = fixture(t);
  await f.settings.update({ discogsToken: marker, acoustIdApiKey: second });
  f.calls.length = 0;
  const controller = new AbortController();
  let requests = 0;
  const provider = new DiscogsProvider(async (key) => {
    assert.equal(key, 'discogsToken');
    return f.settings.get(key);
  }, {
    minInterval: 0,
    retries: 0,
    fetchImpl: async (url, options) => {
      requests++;
      assert.equal(new URL(url).origin, 'https://api.discogs.com');
      assert.equal(options.headers.authorization, 'Discogs token=' + marker);
      assert.ok(!url.includes(marker));
      return Response.json({ results: [] });
    }
  });
  assert.equal(provider.isAvailable(await f.settings.statuses()).available, true);
  assert.ok(!f.calls.includes('get'));
  await provider.searchTrack({ metadata: {} });
  assert.ok(!f.calls.includes('get'));
  const record = { metadata: { title: 'Synthetic' } };
  await provider.searchTrack(record);
  controller.abort();
  await assert.rejects(provider.searchTrack(record, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(requests, 1);
});

test('failed migration leaves matching items intact and retries after a read-only settings file', {
  skip: process.platform === 'win32'
}, async (t) => {
  const f = fixture(t, legacy);
  fs.chmodSync(f.file, 0o400);
  assert.equal((await f.settings.visible()).credentialError.code, 'SETTINGS_PERMISSION');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), legacy);
  assert.equal(f.host({ operation: 'get', key: 'discogsToken' }).value, marker);
  fs.chmodSync(f.file, 0o600);
  const recovered = await new Settings(f.dir, f.native).visible();
  assert.equal(recovered.discogsToken, mask);
  assert.equal(recovered.acoustIdApiKey, mask);
  assert.equal(f.calls.filter((operation) => operation === 'create').length, 2);
});

for (const [stage, operation, key, code, expected] of [
  ['second rejected', 'set', 'discogsToken', 'CREDENTIAL_DENIED', ['saved', 'failed']],
  ['first rejected', 'set', 'acoustIdApiKey', 'CREDENTIAL_CANCELLED', ['failed', 'not attempted']],
  ['store lost', 'set', 'discogsToken', 'CREDENTIAL_UNAVAILABLE', ['saved', 'unverified']],
  ['read unavailable', 'get', 'acoustIdApiKey', 'CREDENTIAL_UNAVAILABLE', ['unverified', 'not attempted']],
  ['read mismatch', 'get', 'discogsToken', 'CREDENTIAL_VERIFY', ['saved', 'unverified']]
]) {
  test('credential update reports independent outcomes and supports retry: ' + stage, async (t) => {
    const { publicError } = require('../../src/shared/schemas');
    const f = fixture(t, { theme: 'light' });
    const patch = { acoustIdApiKey: second, discogsToken: marker };
    const settings = new Settings(f.dir, (action, payload) => {
      if (payload.operation !== operation || payload.key !== key) return f.native(action, payload);
      if (code === 'CREDENTIAL_VERIFY') return { value: null };
      if (code === 'CREDENTIAL_UNAVAILABLE') f.native(action, payload);
      return { code, message: marker };
    });
    await assert.rejects(settings.update({ ...patch, theme: 'dark' }), (error) => {
      const result = publicError(error);
      assert.equal(result.code, code);
      assert.deepEqual(result.details.credentialOutcomes, {
        acoustIdApiKey: expected[0], discogsToken: expected[1]
      });
      assert.match(result.message, /AcoustID .*Discogs/);
      assert.doesNotMatch(JSON.stringify(result), /fixture-only/);
      return true;
    });
    const restarted = new Settings(f.dir, f.native);
    assert.equal((await restarted.visible()).theme, 'light');
    const retry = {};
    for (const [index, [name, value]] of Object.entries(patch).entries()) {
      assert.equal(await restarted.get(name), ['saved', 'unverified'].includes(expected[index]) ? value : null);
      if (expected[index] !== 'saved') retry[name] = value;
    }
    await restarted.update(retry);
    assert.equal((await restarted.reset()).theme, 'dark');
    for (const [name, value] of Object.entries(patch)) assert.equal(await restarted.get(name), value);
    assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /fixture-only|discogsToken|acoustIdApiKey/);
  });
}

test('unavailable store keeps preferences usable and prevents provider requests until retry', async (t) => {
  const { DiscogsProvider } = require('../../src/main/services/metadata-match.service');
  const f = fixture(t);
  await f.settings.update({ discogsToken: marker });
  let unavailable = true;
  const settings = new Settings(f.dir, (action, payload) => unavailable && ['get', 'check'].includes(payload.operation)
    ? { code: 'CREDENTIAL_UNAVAILABLE', message: marker } : f.native(action, payload));
  const provider = new DiscogsProvider(key => settings.get(key), {
    minInterval: 0, retries: 0, fetchImpl: async () => assert.fail('unexpected network request')
  });
  const visible = await settings.update({ theme: 'light' });
  assert.equal(visible.theme, 'light');
  assert.equal(visible.discogsToken, null);
  assert.equal(visible.credentialError.code, 'CREDENTIAL_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(visible), /fixture-only/);
  await assert.rejects(provider.searchTrack({ metadata: { title: 'Fixture' } }), { code: 'CREDENTIAL_UNAVAILABLE' });
  unavailable = false;
  assert.equal(await settings.get('discogsToken'), marker);
  assert.equal(await settings.get('acoustIdApiKey'), null);
});

for (const checkpoint of ['before create', 'first create', 'all created', 'read-back',
  'before replace', 'after replace', 'before directory sync']) {
  test('SIGKILL migration and restart: ' + checkpoint, { skip: process.platform === 'win32' }, async (t) => {
    const { fork } = require('node:child_process');
    const { once } = require('node:events');
    const f = fixture(t, legacy);
    const run = async stage => {
      const child = fork(path.join(__dirname, '../integration/fixtures/migration-child.cjs'), [f.dir, stage],
        { env: { MUSIC_METADATA_DATA_DIR: f.dir }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      child.on('message', ({ id, payload }) => child.send({ id, reply: f.native('credential-store', payload) }));
      return once(child, 'exit');
    };
    assert.deepEqual(await run(checkpoint), [null, 'SIGKILL']);
    // The parent owns the mock store. Release the dead client's lock as the native host does on exit.
    f.host({ operation: 'unlock' });
    const committed = ['after replace', 'before directory sync'].includes(checkpoint);
    if (!committed) assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), legacy);
    for (const name of fs.readdirSync(f.dir)) {
      if (name !== 'settings.json' || committed) {
        assert.doesNotMatch(fs.readFileSync(path.join(f.dir, name), 'utf8'), /fixture-only|discogsToken|acoustIdApiKey/);
      }
    }
    assert.deepEqual(await run('restart'), [0, null]);
    assert.deepEqual(await run('repeat'), [0, null]);
    assert.equal(f.calls.filter(op => op === 'create').length, 2);
    assert.ok(!f.calls.includes('set'));
    assert.equal(await f.settings.get('acoustIdApiKey'), second);
    assert.equal(await f.settings.get('discogsToken'), marker);
    assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /fixture-only|discogsToken|acoustIdApiKey/);
  });
}
