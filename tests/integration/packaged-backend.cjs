'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const target = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)[1].trim();
const binaries = process.env.MUSIC_METADATA_BUNDLE_DIR || path.join(root, 'src-tauri', 'binaries');
const suffix = process.platform === 'win32' ? '.exe' : '';
const executable = (name) => path.join(binaries, name + (process.env.MUSIC_METADATA_BUNDLE_DIR ? '' : `-${target}`) + suffix);
const sha256 = (source) => createHash('sha256').update(fs.readFileSync(source)).digest('hex');

function startBackend(data, native) {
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
      assert.ok(Object.hasOwn(native, message.action), `Unexpected native request ${message.action}`);
      write({ kind: 'native-result', id: message.id, payload: native[message.action] });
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
  fs.writeFileSync(cover, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lTcAAAAASUVORK5CYII=', 'base64'));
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
  const wavScan = await success(backend, 'library:scan', { paths: wavPaths });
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
  const saved = await success(backend, 'metadata:save', { previewId: preview.previewId });
  assert.equal(saved.outputRecord.metadata.title, 'Đã chỉnh');
  assert.equal(saved.outputRecord.artwork[0].mime, 'image/png');
  assert.equal(fs.readFileSync(saved.sidecarPath, 'utf8').trim(), '[00:00.01] Lời bài hát');
  const audioHash = (file) => ffmpeg('-i', file, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-');
  assert.equal(audioHash(saved.outputPath), audioHash(records[0].absolutePath));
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
  await success(backend, 'library:reset-for-import', { paths: [second] });
  assert.deepEqual(await success(backend, 'library:list'), []);
  const replacement = await success(backend, 'library:scan', { paths: [second], scanId: 2 });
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
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'))).discogsToken, 'sample-credential');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(data, 'library.sqlite3'));
  const count = (table) => db.prepare(`SELECT count(*) as count FROM ${table}`).get().count;
  const audit = count('audit_log');
  assert.ok(audit > 0);
  const cache = count('library_cache');
  assert.ok(cache > 0);
  assert.equal((await success(restarted, 'cache:clear')).records, cache);
  assert.equal(count('library_cache'), 0);
  assert.equal(count('audit_log'), audit);
  db.close();
  await restarted.stop();
});
