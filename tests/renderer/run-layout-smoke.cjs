'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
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
      }, 35000);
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
        if (performance.now() - start > 31000) break;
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
    const standard = await evaluate(`(async () => {
      const byId = id => document.getElementById(id);
      const waitFor = async check => {
        for (let i = 0; i < 200; i++) {
          if (check()) return;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('Timed out waiting for application dialog');
      };
      byId('settingsButton').click();
      document.querySelector('[data-settings-tab="application"]').click();
      byId('aboutButton').click();
      const about = byId('aboutName').textContent === document.title + ' ' + byId('appVersion').textContent
        && byId('aboutLicense').textContent === 'License: GPL-3.0-or-later'
        && byId('aboutCopyright').textContent === 'Copyright © 2026 Hieu LNT';
      byId('appLicense').click();
      await waitFor(() => byId('infoContent').textContent.includes('GNU GENERAL PUBLIC LICENSE'));
      const license = byId('infoContent').textContent.includes('Version 3, 29 June 2007');
      byId('infoDialog').close();
      byId('whatsNew').click();
      const history = byId('infoContent').textContent.includes(byId('appVersion').textContent)
        && !byId('infoContent').textContent.includes('Unreleased');
      byId('infoDialog').close();
      byId('aboutDiagnostics').click();
      await waitFor(() => byId('infoDialog').open);
      const diagnostics = byId('infoContent').textContent.includes('Unverified') && !byId('copyDiagnostics').hidden;
      byId('infoDialog').close();
      byId('aboutDialog').close();
      byId('helpButton').click();
      const help = byId('infoContent').textContent.includes('Preview & Save');
      byId('infoDialog').close();
      byId('themeSetting').value = 'system';
      byId('saveSettings').click();
      await waitFor(() => !byId('settingsDialog').open);
      const system = (await window.musicApp.settings.get()).result.theme === 'system';
      byId('settingsButton').click();
      byId('resetSettings').click();
      byId('confirmDialog').close('cancel');
      await new Promise(resolve => setTimeout(resolve, 20));
      const cancel = byId('themeSetting').value === 'system';
      byId('resetSettings').click();
      byId('confirmDialog').close('confirm');
      await waitFor(() => byId('themeSetting').value === 'dark');
      byId('settingsDialog').close();
      return { about, license, history, diagnostics, help, system, cancel };
    })()`);
    assert.ok(Object.values(standard).every(Boolean), JSON.stringify(standard));
    console.log('Application dialogs verified.');
    const report = await runLayoutSmokeTest({
      evaluate,
      resize: (width, height) => send({ action: 'resize', width, height })
    });
    console.log(`LAYOUT_SMOKE ${JSON.stringify(report)}`);
    if (!report.passed) process.exitCode = 1;
    await evaluate(`(async () => {
      const { state } = await import('./state/app-state.js');
      state.records = [{fileId: 'quit-test', metadata: {}, artwork: []}];
      state.activeId = 'quit-test';
      state.drafts.set('quit-test', { title: 'Unsaved test' });
    })()`);
    if (process.platform === 'darwin') {
      // Target only the isolated smoke process, even when another Tagify instance is open.
      execFileSync('osascript', ['-l', 'JavaScript', '-e',
        `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${child.pid}).terminate`]);
    }
    await evaluate(`(async () => {
      const { state } = await import('./state/app-state.js');
      if (${process.platform !== 'darwin'}) await window.musicApp.app.quitAfterSave();
      const dialog = document.getElementById('confirmDialog');
      for (let i = 0; !dialog.open && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
      if (!dialog.open) throw new Error('Missing quit confirmation');
      await window.musicApp.app.quitAfterSave();
      dialog.close('cancel');
      await new Promise(resolve => setTimeout(resolve, 80));
      if (!state.drafts.size || dialog.open) throw new Error('Quit cancellation lost drafts');
      state.drafts.clear();
    })()`);
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    child.stdin.end(JSON.stringify({ action: 'close' }) + '\n');
    const timer = setTimeout(() => child.kill(), 9000);
    try {
      assert.deepEqual(await exit, [0, null]);
      const bounds = JSON.parse(fs.readFileSync(path.join(data, 'window.json')));
      assert.ok(bounds.width >= 900 && bounds.height >= 650);
    }
    finally {
      clearTimeout(timer);
      fs.rmSync(data, { recursive: true, force: true });
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
