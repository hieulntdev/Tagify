'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');

test('renderer contains the mockup-driven structural regions', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  for (const id of ['importFilesButton', 'clearButton', 'outputFolderButton', 'outputFolderPath', 'filterChips', 'tableViewport', 'editorPanel', 'batchPanel', 'activityPanel', 'previewDialog']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
});

test('Lyrics is the fifth metadata tab and exposes in-panel Plain/Synced editing', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/renderer/styles/components.css'), 'utf8');
  const tabs = [...html.matchAll(/<button class="tab(?: selected)?" data-tab="([^"]+)"/gu)].map((match) => match[1]);
  assert.deepEqual(tabs, ['basic', 'album', 'extended', 'artwork', 'lyrics', 'technical']);
  assert.match(html, /data-page="lyrics"/u);
  assert.match(html, /name="lyrics"[^>]*id="plainLyrics"/u);
  assert.match(html, /name="syncedLyrics"[^>]*id="syncedLyrics"/u);
  assert.match(main, /lyricsById/u);
  assert.match(main, /window\.musicApp\.lyrics\.startBatch/u);
  assert.match(css, /\.lyrics-editor textarea[^}]*overflow: auto/u);
});

test('output folder is session state and is never restored from persistent settings', () => {
  const main = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  const settings = fs.readFileSync(path.join(root, 'src/main/services/settings.js'), 'utf8');
  const state = fs.readFileSync(path.join(root, 'src/renderer/state/app-state.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  assert.match(main, /const outputFolderSession = new OutputFolderSession\(\)/);
  assert.match(main, /outputFolder:\s*outputFolderSession\.current/);
  assert.match(settings, /const \{ outputFolder,[^}]+\.\.\.ordinary \} = parsed/);
  assert.doesNotMatch(main, /settingsStore\.update\(\{ outputFolder/);
  assert.match(state, /outputFolder:\s*''/);
  assert.match(app, /state\.outputFolder = status\.outputFolder \|\| ''/);
  assert.doesNotMatch(app, /state\.settings\.outputFolder/);
});

test('all visible metadata columns expose real sorting controls and indicators', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  for (const column of ['filename', 'title', 'artist', 'album', 'date', 'genre', 'trackNumber', 'durationSeconds']) {
    assert.match(html, new RegExp(`class="cell [^"]*sort-header[^"]*" data-sort="${column}"`));
  }
  assert.match(html, /class="sort-indicator"/);
  assert.match(app, /direction:\s*state\.sort\.column === column/);
  assert.match(app, /renderSortHeaders\(\)/);
});

test('main grid exposes Track Desk columns in order and preserves pagination', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const table = fs.readFileSync(path.join(root, 'src/renderer/components/music-table.js'), 'utf8');
  assert.match(html, /id="selectAll"[\s\S]*>ID<\/div>[\s\S]*data-sort="title"[\s\S]*data-sort="status"[\s\S]*data-sort="filename"[\s\S]*data-sort="completed"/);
  for (const id of ['paginationSummary', 'firstPage', 'previousPage', 'paginationPage', 'nextPage', 'lastPage', 'pageSize']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(table, /this\.recordOffset \+ index \+ 1/);
  assert.match(table, /filenameFor\(record\)/);
});

test('grid overflow, expanded activity, theme glyphs, and session clear have regression coverage', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const layout = fs.readFileSync(path.join(root, 'src/renderer/styles/layout.css'), 'utf8');
  const components = fs.readFileSync(path.join(root, 'src/renderer/styles/components.css'), 'utf8');
  const table = fs.readFileSync(path.join(root, 'src/renderer/components/music-table.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  assert.match(layout, /\.activity-panel\s*\{[^}]*height:\s*var\(--activity-height\)/);
  assert.match(app, /function setActivityExpanded[\s\S]*activityPanel.*\.hidden = !expanded/);
  assert.match(components, /min-width:\s*var\(--table-content-width/);
  assert.match(table, /updateContentWidth\(\)/);
  assert.match(html, /class="theme-icon moon-icon"/);
  assert.match(html, /class="theme-icon sun-icon"/);
  assert.match(components, /data-theme="dark"[^}]*\.sun-icon/);
  assert.match(app, /function clearSessionDisplay\(forImport = false\)/);
  assert.match(app, /async function clearCurrentLibrary[\s\S]*window\.musicApp\.library\.clear\(\)[\s\S]*if \(result\?\.cleared\)[\s\S]*clearSessionDisplay\(\)/);
  const backend = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  assert.match(backend, /handle\('library:clear', \(\) => resetLibrary\(false\)\)/);
});

test('removed controls and the spacer column are absent', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const table = fs.readFileSync(path.join(root, 'src/renderer/components/music-table.js'), 'utf8');
  for (const id of ['librarySummary', 'standardDensity', 'compactDensity', 'sortSelect']) {
    assert.doesNotMatch(html, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(html, /class="brand-group"/);
  assert.doesNotMatch(html, /class="sort-control"/);
  assert.doesNotMatch(table, /spacer-cell/);
});

test('metadata columns expose persistent resize handles', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const table = fs.readFileSync(path.join(root, 'src/renderer/components/music-table.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/renderer/styles/components.css'), 'utf8');
  for (const column of ['filename', 'title', 'artist', 'album', 'status', 'year', 'genre', 'track', 'duration', 'completed']) {
    assert.match(html, new RegExp(`class="column-resizer" data-column="${column}"`));
    assert.match(table, new RegExp(`key:\\s*'${column}'[^}]*minWidth:\\s*\\d+[^}]*resizable:\\s*true`));
    assert.match(css, new RegExp(`--column-${column}`));
  }
  assert.match(table, /setPointerCapture/);
  assert.match(table, /localStorage\.setItem\(COLUMN_WIDTHS_KEY/);
});

test('Done filter, Completed column, and scalable per-file save preview are present', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/renderer/styles/components.css'), 'utf8');
  assert.match(html, /data-filter="done"[\s\S]*id="doneCount"/);
  assert.match(html, /data-sort="completed"[\s\S]*data-column="completed"/);
  assert.match(html, /class="modal preview-modal"/);
  assert.match(app, /preview\.entries[\s\S]*preview-file[\s\S]*dataset\.previewStatus/);
  assert.match(app, /MAX_BATCH_SAVE_TRACKS\s*=\s*50/);
  assert.match(css, /\.preview-list\s*\{[^}]*min-height:\s*0[^}]*overflow:\s*auto/s);
  assert.match(css, /\.preview-modal\s*\{[^}]*100vh/s);
});

test('compact tokens and editor scroll ownership are explicit', () => {
  const tokens = fs.readFileSync(path.join(root, 'src/renderer/styles/tokens.css'), 'utf8');
  const layout = fs.readFileSync(path.join(root, 'src/renderer/styles/layout.css'), 'utf8');
  assert.match(tokens, /--height-control:\s*32px/);
  assert.match(tokens, /--height-table-row:\s*32px/);
  assert.match(tokens, /--height-track-row:\s*34px/);
  assert.match(layout, /\.editor-scroll\s*\{[^}]*flex:\s*1 1 0[^}]*min-height:\s*0[^}]*overflow:\s*auto/s);
  assert.match(layout, /#metadataForm\s*\{[^}]*flex:\s*0 0 auto[^}]*min-height:\s*min-content/s);
  assert.match(layout, /\.result-counters\s*\{[^}]*repeat\(4,\s*minmax\(60px,\s*1fr\)\)/s);
});

test('responsive stylesheet defines minimum and narrow desktop behavior', () => {
  const css = fs.readFileSync(path.join(root, 'src/renderer/styles/layout.css'), 'utf8');
  const { app: { windows: [window] } } = require('../../src-tauri/tauri.conf.json');
  assert.equal(window.minWidth, 900);
  assert.equal(window.minHeight, 650);
  assert.match(css, /\.app-body\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/);
  assert.match(css, /@media \(max-width: 960px\)/);
  assert.match(css, /@media \(max-height: 700px\)/);
});

test('shell icons are local and Batch Edit is mounted in a native dialog', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const icons = fs.readFileSync(path.join(root, 'src/renderer/components/icons.js'), 'utf8');
  assert.match(html, /<dialog id="batchPanel"[^>]*>[\s\S]*id="previewBatch"/);
  assert.match(html, /class="library-tools"[\s\S]*id="filterChips"[\s\S]*id="tableViewport"[\s\S]*id="editorPanel"/);
  assert.doesNotMatch(html, /(?:href|src)="https?:\/\/|<svg\b/);
  assert.match(icons, /MIT License/);
  for (const [, name] of html.matchAll(/data-icon="(\w+)"/g)) {
    assert.match(icons, new RegExp(`^  ${name}: '<`, 'm'));
  }
});

test('fingerprint matching exposes configuration and prevents duplicate requests', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  assert.match(html, /id="fpcalcPath"/);
  assert.match(html, /brew install chromaprint/);
  assert.match(app, /button\.disabled = true/);
  assert.match(app, /button\.disabled = false/);
  assert.match(app, /No fingerprint match found/);
});

test('batch metadata review names providers and places Source immediately after Score', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  assert.match(html, /<h2[^>]*>Metadata Match Review<\/h2>/);
  assert.doesNotMatch(html, /<h2>MusicBrainz Match Review<\/h2>/);
  assert.match(html, /data-match-sort="matchScore"[\s\S]*data-match-sort="source"/);
  assert.match(html, /id="matchTrackList"/);
  assert.match(html, /id="applyReviewedMatches"/);
  assert.match(app, /MAX_AUTO_MATCH_TRACKS\s*=\s*50/);
  assert.match(app, /Processed \$\{job\?\.processed \|\| 0\} \/ \$\{job\?\.total \|\| review\.fileIds\.length\}/);
});

test('Auto Match status is synchronized into library records without clearing unsaved drafts', () => {
  const main = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  assert.match(main, /classifyMatchResult\(result\)[\s\S]*updateRecordStatus\(record\.fileId,[\s\S]*matchStatus/);
  assert.match(main, /send\('library:record-updated', \{ record: publicRecord\(record, false\), clearDraft \}\)/);
  assert.match(app, /replaceRecord\(record, update\?\.record \? update\.clearDraft === true : true, false\)/);
});

test('checked rows stay independent from the active row and drive per-file batch snapshots', () => {
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  const table = fs.readFileSync(path.join(root, 'src/renderer/components/music-table.js'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  assert.doesNotMatch(table, /state\.selectedIds\.clear\(\); state\.selectedIds\.add\(record\.fileId\)/);
  assert.doesNotMatch(table, /if \(selected\) state\.activeId = fileId/);
  assert.match(app, /items: batchSnapshot\(fileIds\)/);
  assert.match(app, /targets\.mode === 'batch'/);
  assert.match(main, /buildBatchPatch\(record, snapshot\.patch/);
  assert.match(main, /jobs\.hasActiveType\('batch-save'\)/);
});

test('metadata candidate selection has a dedicated bounded grid column', () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/renderer/styles/components.css'), 'utf8');
  assert.match(html, /class="candidate-select-header"[^>]*aria-label="Select candidate"/);
  assert.match(app, /selectionCell\.className = 'candidate-select'/);
  assert.match(app, /selectionCell\.append\(radio\)/);
  assert.match(css, /\.candidate-header, \.candidate\s*\{[^}]*grid-template-columns:\s*40px/s);
  assert.match(css, /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\[type="search"\]\)/);
  assert.match(css, /input\[type="checkbox"\], input\[type="radio"\]\s*\{[^}]*width:\s*var\(--size-checkbox\)[^}]*height:\s*var\(--size-checkbox\)/s);
  assert.doesNotMatch(css, /\.candidate\s*>\s*input\s*\{[^}]*position:\s*absolute/s);
});

test('Tauri close uses centralized graceful shutdown before quitting', () => {
  const host = fs.readFileSync(path.join(root, 'src-tauri/src/main.rs'), 'utf8');
  const transport = fs.readFileSync(path.join(root, 'src-tauri/src/backend.rs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  const bridge = fs.readFileSync(path.join(root, 'src/main/workers/python-bridge.js'), 'utf8');
  assert.match(host, /WindowEvent::CloseRequested[\s\S]*api.prevent_close\(\)[\s\S]*request_close\(/);
  assert.match(host, /RunEvent::ExitRequested[\s\S]*api.prevent_exit\(\)[\s\S]*request_close\(/);
  assert.match(host, /state\.deciding\.load\(Ordering::Acquire\) && payload == true/);
  assert.match(transport, /app:close-requested/);
  assert.match(transport, /pub fn shutdown[\s\S]*self.transport.close\(\)[\s\S]*child.try_wait\(\)/);
  assert.match(main, /lines.once\('close', \(\) => requestShutdown\(\)\)/);
  assert.match(main, /jobs\.cancelAll\(\)/);
  assert.match(main, /worker\.stop\(\{ gracefulTimeout:/);
  assert.doesNotMatch(main, /process\.exit\(/);
  assert.match(bridge, /signalProcessTree\(child, 'SIGTERM'\)/);
  assert.match(bridge, /signalProcessTree\(child, 'SIGKILL'\)/);
});


test('audio summary clipboard export excludes the private path displayed in the inspector', async () => {
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  assert.match(app, /\['File path', record\.absolutePath\]/);
  const start = app.indexOf("$('#copyTechnical').addEventListener");
  const end = app.indexOf("$('#clearLogs').addEventListener", start);
  let listener;
  let captured;
  const nodes = {
    '#copyTechnical': { addEventListener(_event, callback) { listener = callback; } },
    '#technicalList': { children: ['Codec', 'FLAC', 'File path', '/private/PRIVATE_PATH_MARKER', 'Channels', '2']
      .map((textContent) => ({ textContent })) }
  };
  vm.runInNewContext(app.slice(start, end), {
    $: (key) => nodes[key], toast() {},
    window: { musicApp: { system: { async copyText(text) { captured = text; } } } }
  });
  await listener();
  assert.equal(captured, 'Codec: FLAC\nChannels: 2');
});

test('Diagnostics clipboard payload excludes the user profile path displayed in the dialog', async () => {
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  const summary = app.slice(app.indexOf("let diagnosticSummary ="), app.indexOf('function showInfo('));
  const exportHandler = app.slice(app.indexOf("$('#copyDiagnostics').addEventListener"),
    app.indexOf("$('#whatsNew').addEventListener"));
  let listener;
  let displayedPath;
  let copied;
  const profilePath = '/private/PROFILE_PATH_MARKER';
  const nodes = {
    '#copyDiagnostics': { addEventListener(_event, callback) { listener = callback; } },
    '#infoContent': { append(element) { displayedPath = element.textContent; } }
  };
  await vm.runInNewContext(summary + exportHandler + 'showDiagnostics()', {
    $: (key) => nodes[key], toast() {}, showInfo() {},
    document: { createElement: () => ({}) },
    guarded: (callback) => callback(), unwrap: (result) => result,
    application: { name: 'Tagify', version: '1.4.0', identifier: 'com.tagify.tauri', runtime: 'fixture' },
    state: { issues: [] },
    window: { musicApp: {
      app: { async diagnostics() { return { worker: { ready: true }, dataDir: profilePath, discogs: true }; } },
      system: { async copyText(text) { copied = text; } }
    } }
  });
  await listener();
  assert.ok(displayedPath.includes(profilePath));
  assert.match(copied, /Discogs · Configured/u);
  assert.doesNotMatch(copied, /PROFILE_PATH_MARKER/u);
});

test('About loads bundled license notices as text with an offline failure state', async () => {
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/components/app.js'), 'utf8');
  const start = app.indexOf('function showThirdPartyLicenses(');
  const end = app.indexOf('function populateSettings(', start);
  const noticeText = 'Copyright © Example\n  Permission ** <license>\n';
  assert.match(html, /id="aboutDialog"[\s\S]*?id="thirdPartyLicenses">Third-party Licenses<\/button>/u);
  assert.match(app, /\$\('#thirdPartyLicenses'\)\.addEventListener\('click', showThirdPartyLicenses\)/u);
  assert.match(html, /id="appLicense">View GPL<\/button>/u);
  assert.match(app, /\$\('#appLicense'\)\.addEventListener\('click', \(\) => showLicense\('GNU General Public License', '\.\/license\.txt'\)\)/u);
  for (const [title, resource, action] of [
    ['Third-party Licenses', './third-party-licenses.txt', 'showThirdPartyLicenses()'],
    ['GNU General Public License', './license.txt', 'showLicense("GNU General Public License", "./license.txt")']
  ]) {
    for (const available of [true, false]) {
      let displayed;
      await vm.runInNewContext(app.slice(start, end) + action, {
        showInfo(actualTitle, text) {
          assert.equal(actualTitle, title);
          assert.equal(text, '');
        },
        document: { createElement: name => ({ name, setAttribute() {} }) },
        $: () => ({ append(node) { displayed = node; } }),
        async fetch(url) {
          assert.equal(url, resource);
          return { ok: available, async text() { return noticeText; } };
        }
      });
      assert.equal(displayed.name, 'pre');
      assert.equal(displayed.tabIndex, 0);
      assert.equal(displayed.textContent, available ? noticeText : 'The bundled license text could not be opened.');
    }
  }
});
