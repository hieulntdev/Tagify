'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { version } = require('../../package.json');
const { PythonBridge } = require('../../src/main/workers/python-bridge');

test('python worker completes a JSONL handshake', async (context) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-worker-'));
  const bridge = new PythonBridge({ appRoot: path.resolve(__dirname, '../..'), databasePath: path.join(folder, 'test.sqlite3') });
  context.after(async () => { await bridge.stop(); fs.rmSync(folder, { recursive: true, force: true }); });
  const result = await bridge.start();
  assert.equal(result.workerVersion, version);
  assert.equal(typeof result.mutagenAvailable, 'boolean');
});

test('worker stderr and multiline errors cannot forward private data', { skip: process.platform === 'win32' }, async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-diagnostics-'));
  const fixture = path.join(folder, 'worker');
  fs.writeFileSync(fixture, `#!/usr/bin/env node
const readline = require('node:readline');
const lines = readline.createInterface({input: process.stdin});
lines.on('line', json => {
  const { requestId, action } = JSON.parse(json);
  let reply;
  if (action === 'ping') {
    process.stderr.write('Authorization: Bearer FAKE_CREDENTIAL_MARKER\\n/raw/PRIVATE_PATH_MARKER\\n');
    process.stderr.write('Unexpected worker error.\\n');
    reply = { ok: true, result: { workerVersion: 'fixture' } };
  } else if (action === 'shutdown') {
    reply = { ok: true };
    lines.close();
  } else {
    reply = { ok: false, error: { code: 'READ_FAILED', message: 'URL https://example.invalid/?token=FAKE_CREDENTIAL_MARKER\\n/raw/PRIVATE_PATH_MARKER', details: { nested: { token: 'FAKE_CREDENTIAL_MARKER' } } } };
  }
  process.stdout.write(JSON.stringify({ requestId, ...reply }) + '\\n');
});
`, { mode: 0o700 });
  const bridge = new PythonBridge({ workerExecutable: fixture });
  const lines = [];
  bridge.on('diagnostic', (line) => lines.push(line));
  t.after(async () => { await bridge.stop(); fs.rmSync(folder, { recursive: true, force: true }); });
  await bridge.start();
  await assert.rejects(bridge.request('read_metadata'), (error) => {
    assert.equal(error.code, 'READ_FAILED');
    assert.doesNotMatch(error.message, /MARKER/u);
    assert.equal(error.details, undefined);
    return true;
  });
  assert.deepEqual(lines, ['The worker reported an additional diagnostic.', 'Unexpected worker error.']);
});
