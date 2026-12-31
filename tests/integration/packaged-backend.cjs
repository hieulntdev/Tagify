'use strict';

const { mockCredentialHost } = require('./fixtures/credential-host.cjs');

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
const target = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)[1].trim();
const binaries = process.env.MUSIC_METADATA_BUNDLE_DIR || path.join(root, 'src-tauri', 'binaries');
const suffix = process.platform === 'win32' ? '.exe' : '';
const executable = (name) => path.join(binaries, name + (process.env.MUSIC_METADATA_BUNDLE_DIR ? '' : `-${target}`) + suffix);
const sha256 = (source) => createHash('sha256').update(fs.readFileSync(source)).digest('hex');

const credentialHosts = new WeakMap();
function startBackend(data, native) {
  if (!credentialHosts.has(native)) credentialHosts.set(native, mockCredentialHost());
  const credential = credentialHosts.get(native);
  const child = spawn(executable('music-backend'), [], {
    env: { ...process.env, MUSIC_METADATA_DATA_DIR: data, MUSIC_METADATA_WORKER_EXECUTABLE: executable('metadata-worker') },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true
  });
  const closed = once(child, 'close');
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const received = [];
  const pending = new Map();
  let id = 0;
  const write = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  child.stdin.on('error', () => {});
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.kind === 'result') {
      pending.get(message.id)?.(message.payload);
      pending.delete(message.id);
    } else if (message.kind === 'event') {
      received.push(message);
    } else if (message.kind === 'native') {
      const secureStore = message.action === 'credential-store';
      assert.ok(secureStore || Object.hasOwn(native, message.action), `Unexpected native request ${message.action}`);
      write({ kind: 'native-result', id: message.id, payload: secureStore ? credential(message.payload) : native[message.action] });
    }
  });
  child.once('close', () => {
    for (const reply of pending.values()) reply({ ok: false, error: { code: 'BACKEND_EXITED' } });
  });
  return {
    child,
    received,
    async request(channel, payload = null) {
      const requestId = ++id;
      return new Promise((resolve) => {
        pending.set(requestId, resolve);
        write({ kind: 'invoke', id: requestId, channel, payload });
      });
    },
    async stop() {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    }
  };
}

async function success(backend, channel, payload) {
  const response = await backend.request(channel, payload);
  assert.equal(response.ok, true, JSON.stringify(response.error));
  return response.result;
}

function ffmpeg(...args) {
  return execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' });
}

async function until(predicate, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(1);
  }
  assert.fail(message);
}

test('packaged Output validation agrees across Preview, Save, Rename and batch preflight',
  { skip: process.platform !== 'darwin', timeout: 75000 }, async (context) => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-output-validation-')));
    const source = path.join(sandbox, 'source');
    const output = path.join(sandbox, 'output');
    const deep = path.join(sandbox, ...Array(3).fill('d'.repeat(125)));
    fs.mkdirSync(source);
    fs.mkdirSync(output);
    fs.mkdirSync(deep, { recursive: true });
    context.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
    const short = path.join(source, 'Tiếng Việt.flac');
    const long = path.join(source, `${'界'.repeat(250)}.flac`);
    ffmpeg('-f', 'lavfi', '-i', 'anullsrc', '-t', '0.1', '-metadata', 'title=Café? dài để kiểm tra', short);
    // Write the fixture normally, then exercise the platform's long filename independently.
    const prepared = path.join(sandbox, 'fixture.flac');
    ffmpeg('-f', 'lavfi', '-i', 'anullsrc', '-t', '0.1', '-metadata', 'title=Cafe\u0301* dài để kiểm tra', prepared);
    fs.copyFileSync(prepared, long);
    const original = [short, long].map(sha256);
    const native = { 'pick-files': { canceled: false, filePaths: [short, long] },
      'pick-output': { canceled: false, filePaths: [output] } };
    const backend = startBackend(path.join(sandbox, 'profile'), native);
    context.after(() => backend.child.kill());
    const pick = await success(backend, 'library:pick-files');
    const scan = await success(backend, 'library:scan', { paths: pick.paths });
    const longId = scan.records.find((record) => record.absolutePath === long).fileId;
    const shortId = scan.records.find((record) => record.fileId !== longId).fileId;
    const fileIds = [shortId, longId];
    const patch = { syncedLyrics: '[00:00] Lời bài hát' };
    assert.equal((await backend.request('rename:preview', { fileIds, template: '{title}' })).error.code, 'OUTPUT_NOT_SELECTED');
    assert.equal((await backend.request('preflight_output', { outputFolder: source })).error.code, 'UNAUTHORIZED');
    await success(backend, 'output:pick-folder');
    const collision = await success(backend, 'rename:preview', { fileIds, template: '{title}' });
    assert.equal(collision.blocked, true);
    assert.ok(collision.entries.every((entry) => entry.outputConflict === 'DUPLICATE_OUTPUT'));
    const invalid = await success(backend, 'rename:preview', { fileIds: [shortId], template: 'a'.repeat(205) + '{title}'.repeat(3) });
    assert.ok(invalid.blocked);
    assert.equal(invalid.entries[0].outputConflict, 'OUTPUT_NAME_TOO_LONG');
    assert.equal((await backend.request('rename:apply', { previewId: invalid.previewId })).error.code, 'OUTPUT_NAME_TOO_LONG');
    assert.deepEqual(fs.readdirSync(output), []);

    await success(backend, 'settings:set', { exportLrcSidecar: true });
    const valid = await success(backend, 'metadata:preview', { fileId: longId, patch });
    assert.equal(valid.conflicts, 0);
    const saved = await success(backend, 'metadata:save', { previewId: valid.previewId });
    assert.equal(path.basename(saved.outputPath), path.basename(long));
    assert.equal(fs.readFileSync(saved.sidecarPath, 'utf8'), patch.syncedLyrics);
    assert.deepEqual(fs.readdirSync(output).sort(), [path.basename(saved.outputPath), path.basename(saved.sidecarPath)].sort());

    native['pick-output'].filePaths = [deep];
    await success(backend, 'output:pick-folder');
    const rejected = await success(backend, 'metadata:preview', { fileId: longId, patch });
    assert.equal(rejected.entries[0].outputConflict, 'OUTPUT_PATH_TOO_LONG');
    assert.equal((await backend.request('metadata:save', { previewId: rejected.previewId })).error.code, 'OUTPUT_PATH_TOO_LONG');
    const batch = await success(backend, 'batch:preview', { items: fileIds.map((fileId) => ({ fileId, patch })) });
    assert.equal(batch.entries.find((entry) => entry.fileId === longId).outputConflict, 'OUTPUT_PATH_TOO_LONG');
    fs.chmodSync(deep, 0o500);
    try {
      assert.equal((await backend.request('batch:save', { previewId: batch.previewId })).error.code, 'OUTPUT_PERMISSION_DENIED');
      assert.deepEqual(fs.readdirSync(deep), []);
    } finally {
      fs.chmodSync(deep, 0o700);
    }
    const job = await success(backend, 'batch:save', { previewId: batch.previewId });
    await until(() => backend.received.some(({ channel, payload }) => channel === 'jobs:progress' &&
      payload.id === job.id && payload.state === 'completed' && payload.saved === 1 && payload.failed === 1),
    'Batch did not save the valid item and reject the long path');
    assert.deepEqual(fs.readdirSync(deep).sort(), ['Tiếng Việt.flac', 'Tiếng Việt.lrc'].sort());
    assert.deepEqual([short, long].map(sha256), original);
    await backend.stop();
  });

test('packaged worker interruption is reconciled only after selecting Output again',
  { skip: process.platform !== 'darwin', timeout: 90000 }, async (context) => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-packaged-recovery-')));
    const data = path.join(sandbox, 'profile');
    const source = path.join(sandbox, 'source');
    const output = path.join(sandbox, 'output');
    const other = path.join(sandbox, 'other');
    for (const folder of [source, output, other]) fs.mkdirSync(folder);
    const inputs = Array.from({ length: 120 }, (_, index) => path.join(source, `${index}.wav`));
    ffmpeg('-f', 'lavfi', '-i', 'anullsrc', '-t', '0.1', inputs[0]);
    for (const file of inputs.slice(1)) fs.copyFileSync(inputs[0], file);
    const digest = sha256(inputs[0]);
    const native = { 'pick-files': { canceled: false, filePaths: inputs },
      'pick-output': { canceled: false, filePaths: [output] } };
    const backends = [];
    context.after(async () => {
      try { for (const backend of backends) await backend.stop(); }
      finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
    });
    const start = () => {
      const backend = startBackend(data, native);
      backends.push(backend);
      return backend;
    };
    const backend = start();
    const scan = await success(backend, 'library:scan', { paths: (await success(backend, 'library:pick-files')).paths });
    assert.equal(scan.records.length, inputs.length);
    await success(backend, 'output:pick-folder');
    const plan = await success(backend, 'rename:preview', {
      fileIds: scan.records.map(({ fileId }) => fileId), template: '{title}'
    });
    assert.equal(plan.blocked, false);
    const children = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8' })
      .trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
    const workers = children.filter(([pid, ppid, group]) => ppid === backend.child.pid && group === pid);
    assert.equal(workers.length, 1, 'expected the isolated worker process group');
    const [workerPid] = workers[0];
    const pending = backend.request('rename:apply', { previewId: plan.previewId });
    await until(() => fs.existsSync(plan.entries[0].to), 'Missing first packaged publish');
    process.kill(-workerPid, 'SIGKILL');
    const interrupted = await pending;
    assert.equal(interrupted.error.code, 'WORKER_UNAVAILABLE');
    assert.equal(interrupted.error.details.state, 'unknown');
    const published = plan.entries.filter(({ to }) => fs.existsSync(to));
    assert.ok(published.length > 0 && published.length < plan.entries.length);
    assert.equal(sha256(published[0].to), digest);
    const journals = path.join(data, 'transactions');
    const journalEntries = fs.readdirSync(journals);
    assert.ok(journalEntries.some((name) => name.endsWith('.json')));
    const files = fs.readdirSync(output);
    await backend.stop();

    const restarted = start();
    assert.equal((await success(restarted, 'app:status')).outputFolder, '');
    await until(() => restarted.received.some((event) => event.channel === 'worker:status'), 'Missing recovery discovery');
    const status = await success(restarted, 'app:status');
    assert.equal(status.worker.recovery.pending, 1);
    assert.equal(status.outputFolder, '');
    assert.doesNotMatch(JSON.stringify(status.worker.recovery), /source|profile|\.wav/);
    assert.deepEqual(fs.readdirSync(journals), journalEntries);
    assert.deepEqual(fs.readdirSync(output), files);
    native['pick-output'].filePaths = [other];
    assert.equal((await success(restarted, 'output:pick-folder')).recovery.pending, 1);
    native['pick-output'].filePaths = [output];
    for (let index = 0; index < 2; index++) {
      const selection = await success(restarted, 'output:pick-folder');
      assert.equal(selection.recovery.partial, 1, JSON.stringify(selection.recovery));
      assert.deepEqual(fs.readdirSync(output), files);
    }
    assert.ok(inputs.every((file) => sha256(file) === digest));
    assert.ok(published.every(({ to }) => sha256(to) === digest));
    assert.equal((await success(restarted, 'app:can-close', { commit: true })).writing, false);
  });

test('artwork tokens bind preview bytes across cache clear and batch save', { timeout: 75000 }, async (context) => {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-art-')));
  context.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const source = path.join(sandbox, 'source');
  const output = path.join(sandbox, 'output');
  const cover = path.join(sandbox, 'cover.png');
  const files = ['one.flac', 'two.flac'].map((name) => path.join(source, name));
  fs.mkdirSync(source);
  fs.mkdirSync(output);
  ffmpeg('-f', 'lavfi', '-i', 'anullsrc', '-t', '0.1', files[0]);
  fs.copyFileSync(files[0], files[1]);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(cover, png);
  const backend = startBackend(path.join(sandbox, 'data'), {
    'pick-files': { canceled: false, filePaths: files },
    'pick-output': { canceled: false, filePaths: [output] },
    'pick-artwork': { canceled: false, filePaths: [cover] }
  });
  context.after(() => backend.child.kill());
  const picked = await success(backend, 'library:pick-files');
  const { records } = await success(backend, 'library:scan', { paths: picked.paths });
  await success(backend, 'output:pick-folder');
  const artwork = await success(backend, 'artwork:pick');
  const request = { fileId: records[0].fileId, artworkOperation: { mode: 'replace', token: artwork.token } };
  const preview = await success(backend, 'metadata:preview', request);
  await success(backend, 'cache:clear');
  ffmpeg('-y', '-f', 'lavfi', '-i', 'color=red:size=16x16', '-frames:v', '1', cover);
  assert.equal((await backend.request('metadata:save', { previewId: preview.previewId })).error.code, 'ARTWORK_CHANGED');
  assert.deepEqual(fs.readdirSync(output), []);
  const expired = { ...request, artworkOperation: { mode: 'replace', token: 'expired' } };
  assert.equal((await backend.request('metadata:preview', expired)).error.code, 'ARTWORK_EXPIRED');
  fs.writeFileSync(cover, png);
  const batch = await success(backend, 'batch:preview', {
    fileIds: records.map((record) => record.fileId), artworkOperation: request.artworkOperation
  });
  const job = await success(backend, 'batch:save', { previewId: batch.previewId });
  for (let tick = 0; tick < 200; tick++) {
    const completed = backend.received.find(({ channel, payload }) =>
      channel === 'jobs:progress' && payload.id === job.id && payload.state === 'completed');
    if (completed) {
      assert.equal(completed.payload.saved, 2);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(fs.readdirSync(output).length, 2);
  for (const name of fs.readdirSync(output)) {
    const bytes = execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(output, name), '-map', '0:v',
      '-c', 'copy', '-f', 'image2pipe', '-']);
    assert.deepEqual(bytes, png);
  }
  const first = path.join(output, path.basename(records[0].absolutePath));
  const second = path.join(output, path.basename(records[1].absolutePath));
  const existing = sha256(second);
  fs.unlinkSync(first);
  const partial = await success(backend, 'batch:preview', {
    items: records.map(({ fileId }) => ({ fileId, patch: { title: 'New title' } }))
  });
  const partialJob = await success(backend, 'batch:save', { previewId: partial.previewId });
  let completed;
  for (let tick = 0; tick < 200 && !completed; tick++) {
    completed = backend.received.find(({ channel, payload }) =>
      channel === 'jobs:progress' && payload.id === partialJob.id && payload.state === 'completed');
    if (!completed) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(completed.payload.saved, 1);
  assert.equal(completed.payload.conflict, 1);
  assert.equal(completed.payload.results[records[0].fileId].audit.state, 'recorded');
  assert.equal(sha256(second), existing);
  assert.ok(fs.existsSync(first));
  await backend.stop();
});

test('packaged sidecars preserve the metadata workflow and source audio', { timeout: 75000 }, async (context) => {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'music-metadata-packaged-')));
  const data = path.join(sandbox, 'data');
  const source = path.join(sandbox, 'Nguồn nhạc');
  const output = path.join(sandbox, 'Bản sao');
  const input = path.join(source, 'Tiếng Việt một.flac');
  const second = path.join(source, 'Tiếng Việt hai.flac');
  const cover = path.join(sandbox, 'Bìa.png');
  for (const folder of [source, output]) fs.mkdirSync(folder);
  context.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.25', '-metadata', 'title=Nhạc thử', '-metadata', 'CUSTOM_FIELD=Giữ lại', input);
  fs.copyFileSync(input, second);
  fs.writeFileSync(cover, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const originalDigests = [sha256(input), sha256(second)];
  const native = {
    'pick-files': { canceled: false, filePaths: [input, second] },
    'pick-folder': { canceled: true, filePaths: [] },
    'pick-output': { canceled: false, filePaths: [output] },
    'pick-artwork': { canceled: false, filePaths: [cover] },
    'confirm-fpcalc': false
  };
  const backend = startBackend(data, native);
  context.after(() => backend.child.kill());
  const status = await success(backend, 'app:status');
  assert.ok(status.worker.ready || status.worker.starting, status.worker.message);
  assert.equal(status.settings.theme, 'dark');
  assert.equal(status.settings.confirmImport, true);
  assert.equal(status.outputFolder, '');
  assert.equal((await backend.request('not:an-api')).error.code, 'UNAUTHORIZED');
  assert.equal((await backend.request('library:scan', { paths: [input] })).error.code, 'INVALID_PATH');
  assert.deepEqual(await success(backend, 'library:pick-folder'), { canceled: true, paths: [] });
  const worker = backend.received.find((event) => event.channel === 'worker:status')?.payload;
  assert.equal(worker?.ready, true, worker?.message);
  const picked = await success(backend, 'library:pick-files');
  const scan = await success(backend, 'library:scan', { paths: picked.paths, recursive: true });
  assert.equal(scan.records.length, 2);
  const records = scan.records.sort((a, b) => a.absolutePath.localeCompare(b.absolutePath));
  assert.equal(records[0].metadata.title, 'Nhạc thử');
  await success(backend, 'output:pick-folder');

  const wavNames = ['01 Mo\u031b (feat. Ha\u0323\u0302u Vi).wav', '02 Mưa.wav'];
  const wavPaths = wavNames.map((name) => path.join(source, name));
  ffmpeg('-f', 'lavfi', '-i', 'anullsrc', '-t', '0.1', wavPaths[0]);
  fs.copyFileSync(wavPaths[0], wavPaths[1]);
  const wavDigest = sha256(wavPaths[0]);
  native['pick-files'].filePaths = wavPaths;
  const wavPick = await success(backend, 'library:pick-files');
  const wavScan = await success(backend, 'library:scan', { paths: wavPick.paths });
  const fileIds = wavScan.records.map((record) => record.fileId);
  assert.equal(fileIds.length, 2);
  const duplicate = await success(backend, 'rename:preview', {
    fileIds: records.map((record) => record.fileId), template: 'Same name'
  });
  assert.equal(duplicate.blocked, true);
  assert.ok(duplicate.entries.every((item) => item.outputConflict === 'DUPLICATE_OUTPUT'));
  let rename;
  for (const template of ['Same name', 'Copy - {title}', '{trackNumber:02} - {artist} - {title}', '{title} - {artist}']) {
    rename = await success(backend, 'rename:preview', { fileIds, template });
    assert.equal(rename.blocked, false, JSON.stringify(rename.entries.map((item) => path.basename(item.to))));
    for (const item of rename.entries) {
      assert.equal(path.basename(item.to), path.basename(item.from));
    }
  }
  await success(backend, 'rename:apply', { previewId: rename.previewId });
  for (const item of rename.entries) {
    assert.equal(sha256(item.from), wavDigest);
    assert.equal(sha256(item.to), wavDigest);
  }
  const repeated = await success(backend, 'rename:preview', { fileIds, template: '{title} - {artist}' });
  assert.equal(repeated.blocked, true);
  assert.ok(repeated.entries.every((item) => item.outputConflict === 'OUTPUT_EXISTS'));

  const settings = await success(backend, 'settings:set', { theme: 'dark', exportLrcSidecar: true, discogsToken: 'sample-credential' });
  assert.equal(settings.discogsToken, '••••••••');
  assert.equal((await backend.request('settings:set', { fpcalcPath: 'unconfirmed' })).error.code, 'FPCALC_NOT_CONFIRMED');

  const artwork = await success(backend, 'artwork:pick');
  const preview = await success(backend, 'metadata:preview', {
    fileId: records[0].fileId, patch: { title: 'Đã chỉnh', syncedLyrics: '[00:00.01] Lời bài hát' },
    artworkOperation: { mode: 'replace', token: artwork.token }
  });
  assert.equal(preview.conflicts, 0);
  assert.equal(preview.entries[0].artworkOperation.imageHash, sha256(cover));
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(data, 'library.sqlite3'));
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(FAIL, 'FAKE_CREDENTIAL_MARKER PRIVATE_PATH_MARKER'); END");
  const saved = await success(backend, 'metadata:save', { previewId: preview.previewId });
  assert.equal(saved.publication.state, 'published');
  assert.equal(saved.audit.state, 'failed');
  assert.match(saved.publication.warnings[0], /Audit log failed/);
  assert.doesNotMatch(JSON.stringify(saved.publication.warnings), /MARKER/u);
  assert.equal(saved.sourceRecord.status.saved, true);
  assert.equal((await backend.request('metadata:save', { previewId: preview.previewId })).error.code, 'PREVIEW_EXPIRED');
  db.exec('DROP TRIGGER reject_audit');
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = await success(backend, 'metadata:retry-audit', { auditId: saved.audit.auditId });
    assert.equal(retry.state, 'recorded');
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM audit_log').get().n, 1);
  db.close();
  assert.equal(saved.outputRecord.artwork[0].imageHash, artwork.imageHash);
  assert.equal(saved.outputRecord.metadata.title, 'Đã chỉnh');
  assert.equal(saved.outputRecord.artwork[0].mime, 'image/png');
  assert.equal(fs.readFileSync(saved.sidecarPath, 'utf8').trim(), '[00:00.01] Lời bài hát');
  const audioHash = (file) => ffmpeg('-i', file, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-');
  assert.equal(audioHash(saved.outputPath), audioHash(records[0].absolutePath));
  const pcmHash = (file) => ffmpeg('-i', file, '-map', '0:a:0', '-c:a', 'pcm_s32le', '-f', 'hash', '-');
  assert.equal(pcmHash(saved.outputPath), pcmHash(records[0].absolutePath));
  const tags = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', saved.outputPath], { encoding: 'utf8' });
  assert.match(tags, /"CUSTOM_FIELD": "Giữ lại"/i);
  const batch = await success(backend, 'batch:preview', {
    items: [{ fileId: records[1].fileId, patch: { title: 'Bản thứ hai' } }]
  });
  const job = await success(backend, 'batch:save', { previewId: batch.previewId });
  for (let tick = 0; tick < 200; tick += 1) {
    if (backend.received.some(({ channel, payload }) => channel === 'jobs:progress' && payload.id === job.id && payload.state === 'completed')) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(backend.received.some(({ channel, payload }) => channel === 'jobs:progress' && payload.id === job.id && payload.saved === 1));
  await success(backend, 'settings:set', { confirmImport: false });
  assert.equal((await backend.request('library:reset-for-import', { paths: [output] })).error.code, 'INVALID_PATH');
  assert.ok((await success(backend, 'library:list')).length > 1);
  native['pick-files'].filePaths = [second];
  const secondPick = await success(backend, 'library:pick-files');
  await success(backend, 'library:reset-for-import', { paths: secondPick.paths });
  assert.deepEqual(await success(backend, 'library:list'), []);
  const replacement = await success(backend, 'library:scan', { paths: secondPick.paths, scanId: 2 });
  assert.equal(replacement.records.length, 1);
  assert.deepEqual(await success(backend, 'library:list'), replacement.records);
  assert.ok(backend.received.some(({ channel, payload }) => channel === 'worker:event' && payload.scanId === 2));
  assert.deepEqual([sha256(input), sha256(second)], originalDigests);
  await backend.stop();

  const restarted = startBackend(data, native);
  context.after(() => restarted.child.kill());
  const reloaded = await success(restarted, 'app:status');
  assert.equal(reloaded.settings.theme, 'dark');
  assert.equal(reloaded.settings.confirmImport, false);
  assert.equal(reloaded.outputFolder, '');
  assert.equal(reloaded.application.version, require('../../package.json').version);
  const diagnostics = await success(restarted, 'app:diagnostics');
  assert.equal(diagnostics.worker.version, reloaded.application.version);
  assert.ok(diagnostics.worker.mutagen);
  assert.equal(diagnostics.discogs, true);
  assert.equal(typeof diagnostics.fpcalc, 'boolean');
  assert.doesNotMatch(JSON.stringify(diagnostics), /sample-credential|Tiếng Việt|Lời bài hát/);
  const reset = await success(restarted, 'settings:reset');
  assert.equal(reset.confirmImport, true);
  assert.equal(reset.exportLrcSidecar, false);
  assert.equal(reset.discogsToken, '••••••••');
  assert.equal(reset.discogsToken, '••••••••');
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'))).discogsToken, undefined);
  const reopened = new DatabaseSync(path.join(data, 'library.sqlite3'));
  const count = (table) => reopened.prepare(`SELECT count(*) as count FROM ${table}`).get().count;
  const audit = count('audit_log');
  assert.ok(audit > 0);
  const cache = count('library_cache');
  assert.ok(cache > 0);
  assert.equal((await success(restarted, 'cache:clear')).records, cache);
  assert.equal(count('library_cache'), 0);
  assert.equal(count('audit_log'), audit);
  reopened.close();
  await restarted.stop();
});

test('packaged picker grants are exact, consumed, and revoked on replacement', { timeout: 75000 }, async (context) => {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-packaged-scope-')));
  const data = path.join(sandbox, 'PRIVATE_PROFILE_MARKER');
  const directory = path.join(sandbox, 'PRIVATE_SOURCE_MARKER');
  const nested = path.join(directory, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const file = path.join(directory, 'Mùa hè.wav');
  const sibling = path.join(directory, 'Sibling.wav');
  const child = path.join(nested, 'Child.wav');
  const external = path.join(sandbox, 'outside.wav');
  ffmpeg('-f', 'lavfi', '-i', 'anullsrc', '-t', '0.1', file);
  for (const target of [sibling, child, external]) fs.copyFileSync(file, target);
  if (process.platform !== 'win32') fs.symlinkSync(external, path.join(directory, 'outside-link.wav'));
  const original = sha256(file);
  fs.mkdirSync(data, { mode: 0o755 });
  const settings = path.join(data, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ recursiveImport: false, discogsToken: 'FAKE_CREDENTIAL_MARKER' }), { mode: 0o644 });
  const native = {
    'pick-files': { canceled: false, filePaths: [file] },
    'pick-folder': { canceled: false, filePaths: [directory] },
    'pick-output': { canceled: false, filePaths: [nested] }
  };
  const backend = startBackend(data, native);
  try {
    const scan = (paths, recursive = true) => backend.request('library:scan', { paths, recursive, scanId: 101 });
    const picked = await success(backend, 'library:pick-files');
    for (const invalid of [sibling, directory, path.join(nested, '..', '..', 'outside.wav')]) {
      assert.equal((await scan([invalid])).error.code, 'INVALID_PATH');
    }
    const initial = await success(backend, 'library:scan', { paths: picked.paths });
    assert.equal(initial.records.length, 1);
    const id = initial.records[0].fileId;
    assert.equal((await scan(picked.paths)).error.code, 'INVALID_PATH');
    assert.equal((await backend.request('output:pick-folder')).error.code, 'OUTPUT_OVERLAPS_SOURCE');

    native['pick-files'] = { canceled: true, filePaths: [] };
    assert.equal((await success(backend, 'library:pick-files')).canceled, true);
    assert.equal((await scan(picked.paths)).error.code, 'INVALID_PATH');
    assert.equal((await success(backend, 'metadata:get', { fileId: id })).format, 'WAV');

    const folder = await success(backend, 'library:pick-folder');
    await success(backend, 'library:reset-for-import', { paths: folder.paths });
    assert.equal((await backend.request('metadata:get', { fileId: id })).error.code, 'FILE_NOT_FOUND');
    assert.equal((await scan([file])).error.code, 'INVALID_PATH');
    const nonrecursive = await scan(folder.paths);
    assert.equal(nonrecursive.ok, true, JSON.stringify(nonrecursive.error));
    assert.deepEqual(new Set(nonrecursive.result.records.map(({ absolutePath }) => absolutePath)), new Set([file, sibling]));

    await success(backend, 'settings:set', { recursiveImport: true });
    const recursive = await success(backend, 'library:pick-folder');
    const imported = await scan(recursive.paths);
    assert.deepEqual(new Set(imported.result.records.map(({ absolutePath }) => absolutePath)), new Set([file, sibling, child]));
    await success(backend, 'library:clear');
    assert.deepEqual(await success(backend, 'library:list'), []);
    assert.equal((await scan(recursive.paths)).error.code, 'INVALID_PATH');

    const diagnostic = await success(backend, 'app:diagnostics');
    assert.equal(diagnostic.discogs, true);
    assert.doesNotMatch(JSON.stringify(diagnostic), /MARKER/u);
    assert.doesNotMatch(JSON.stringify(backend.received.filter(({ channel }) => channel.startsWith('worker:'))), /MARKER/u);
    assert.equal((await success(backend, 'settings:get')).discogsToken, '••••••••');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(data).mode & 0o777, 0o700);
      for (const name of ['settings.json', 'library.sqlite3', 'library.sqlite3-wal', 'library.sqlite3-shm']) {
        assert.equal(fs.statSync(path.join(data, name)).mode & 0o777, 0o600, name);
      }
    }
    const { DatabaseSync } = require('node:sqlite');
    const conn = new DatabaseSync(path.join(data, 'library.sqlite3'), { readOnly: true });
    try { assert.deepEqual(new Set(conn.prepare('SELECT path FROM library_cache').all().map(({ path }) => path)), new Set([file, sibling, child])); }
    finally { conn.close(); }
    assert.ok([file, sibling, child, external].every((target) => sha256(target) === original));
  } finally {
    await backend.stop();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
