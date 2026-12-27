'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { mainBinaryName, productName } = require('../../src-tauri/tauri.conf.json');
const { runLayoutSmokeTest } = require('./layout-smoke.cjs');

async function main() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'music-metadata-layout-'));
  fs.writeFileSync(path.join(data, 'import-column-widths.json'), JSON.stringify({ title: 320 }));
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ panelRatio: 0.75 }));
  const root = path.resolve(__dirname, '../..');
  const exe = path.join(root, 'src-tauri', 'target', 'debug', mainBinaryName + (process.platform === 'win32' ? '.exe' : ''));
  const child = spawn(exe, [], {
    env: {
      ...process.env,
      MUSIC_METADATA_DATA_DIR: data,
      MUSIC_METADATA_WEBVIEW_EPHEMERAL: '1',
      MUSIC_METADATA_LAYOUT_SMOKE: '1'
    },
    stdio: ['pipe', 'pipe', 'inherit']
  });
  child.stdin.on('error', () => {});
  const exit = once(child, 'close');
  const lines = readline.createInterface({ input: child.stdout });
  const waiting = new Map();
  let sequence = 0;
  lines.on('line', (line) => {
    const prefix = 'NATIVE_SMOKE ';
    if (!line.startsWith(prefix)) return;
    const reply = JSON.parse(line.slice(prefix.length));
    waiting.get(reply.id)?.(reply);
  });
  const send = (request) => {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`No response from WKWebView/WebView2 for ${request.action} ${id}.`));
      }, 10000);
      waiting.set(id, ({ result, error }) => {
        clearTimeout(timer);
        waiting.delete(id);
        if (error) reject(new Error(error));
        else resolve(result);
      });
      child.stdin.write(`${JSON.stringify({ ...request, id })}\n`);
    });
  };
  const evaluate = (script) => send({ action: 'eval', script });
  try {
    await delay(1200);
    const startup = await evaluate(`(async () => {
      const search = document.getElementById('globalSearch');
      const start = performance.now();
      while (!document.getElementById('logViewport').textContent.includes('Metadata worker ready.')) {
        if (performance.now() - start > 8000) break;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      const status = await window.musicApp.app.status();
      return {
        worker: status.result?.worker,
        workerReady: document.getElementById('workspaceStatus').classList.contains('worker-ready'),
        renderer: Boolean(search && document.getElementById('importFilesButton')),
        title: document.title,
        brand: document.querySelector('.brand strong')?.textContent,
        restoredWidth: JSON.parse(localStorage.getItem('music-metadata-editor.column-widths.v1'))?.title
      };
    })()`);
    assert.equal(startup.worker?.ready, true, JSON.stringify(startup));
    assert.equal(startup.workerReady, true, JSON.stringify(startup));
    assert.equal(startup.renderer, true);
    assert.equal(startup.title, productName);
    assert.equal(startup.brand, productName);
    assert.equal(startup.restoredWidth, 320);
    const report = await runLayoutSmokeTest({
      evaluate,
      resize: (width, height) => send({ action: 'resize', width, height })
    });
    console.log(`LAYOUT_SMOKE ${JSON.stringify(report)}`);
    if (!report.passed) process.exitCode = 1;
  } finally {
    child.stdin.end(JSON.stringify({ action: 'close' }) + '\n');
    const timer = setTimeout(() => child.kill(), 9000);
    try { assert.deepEqual(await exit, [0, null]); }
    finally {
      clearTimeout(timer);
      fs.rmSync(data, { recursive: true, force: true });
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
