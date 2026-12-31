'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { buildBatchPatch, changesForPatch } = require('../../src/main/services/batch-metadata.service');

async function fixture() {
  const editor = await import('../../src/renderer/state/app-state.js');
  const { state } = editor;
  state.records = ['A', 'B', 'C'].map((fileId) => ({ fileId, metadata: { title: 'Old', album: 'Original' } }));
  state.selectedIds = new Set(['A', 'B']);
  state.drafts = new Map([['A', { title: ' New  title ' }]]);
  state.artworkOperations = new Map();
  state.isSaving = false;
  state.currentPreview = null;
  const responses = [];
  const requests = [];
  const issues = [];
  const status = { busy: false, writing: false };
  const app = {
    canClose: async () => status,
    respondToClose: async (value) => responses.push(value),
    quitAfterSave: async () => responses.push('quit')
  };
  const preview = async (request) => {
    requests.push(request);
    const entries = (request.items || [request]).map((item, index) => {
      const record = editor.getRecord(item.fileId);
      const patch = buildBatchPatch(record, item.patch, request.operations, {
        ...request, trackNumber: Number(request.startTrack || 1) + index
      });
      const changes = changesForPatch(record, patch);
      if (item.artworkOperation) changes.push({ field: 'artwork' });
      return { ...item, patch, changes };
    });
    return { entries };
  };
  const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/components/app.js'), 'utf8');
  const between = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
  const ui = vm.createContext({
    ...editor, window: { musicApp: { app, metadata: { preview }, batch: { preview } } },
    document: { querySelector: () => null }, unwrap: (value) => value,
    $: (id) => ({
      value: ({ '#batchAlbumMode': 'REPLACE', '#batchAlbumValue': 'Stale', '#findText': 'New',
        '#replaceText': 'Other', '#startTrack': '8' })[id] || 'KEEP',
      checked: true, closest: () => ({ getAttribute: () => null })
    }),
    confirmAction: async () => 'save', requireOutputFolder: () => true,
    validateLrc: () => ({ valid: true }), showPreview: (result) => { state.currentPreview = result; },
    guarded: async (action) => {
      try { return await action(); } catch (error) { issues.push(error.code); return null; }
    },
    toast() {}, renderSummary() {}, activeJobs: new Map(), jobStarts: new Set(), lyricsRequests: new Map(),
    controlsLocked: false, importPending: false, artworkPending: false, outputPickerPending: false,
    matchStarting: false, matchApplying: false, previewPending: false, MAX_BATCH_SAVE_TRACKS: 50,
    previewItemStatuses: new Map()
  });
  vm.runInContext(between('function operations()', 'function syncPreviewSaveJob')
    + between('function hasUnsavedChanges()', 'async function confirmAction')
    + between('let exitAfterSave', 'function requestSessionClear'), ui);
  return { ui, state, status, requests, responses, issues };
}

test('Quit previews only dirty tracks and their own artwork, even with stale batch controls', async () => {
  const { ui, state, requests, responses } = await fixture();
  state.artworkOperations.set('C', { mode: 'replace', token: 'cover', imageHash: 'hash' });
  await ui.requestClose();
  await ui.requestClose();
  assert.equal(requests.length, 1);
  assert.deepEqual(Object.keys(requests[0]), ['items']);
  assert.deepEqual(Array.from(state.currentPreview.entries, (item) => item.fileId), ['A', 'C']);
  assert.deepEqual(state.currentPreview.entries[0].patch, { title: ' New  title ' });
  assert.equal(state.currentPreview.entries[1].artworkOperation.token, 'cover');
  assert.deepEqual(responses, [false, false]);
  state.drafts.clear();
  await ui.finishExitSave(false);
  assert.equal(state.artworkOperations.size, 1);
  assert.deepEqual(responses, [false, false]);
  await ui.previewBatch(['A', 'B']);
  assert.equal(state.currentPreview.entries[1].patch.album, 'Stale');
  assert.equal(state.currentPreview.entries[1].patch.trackNumber, '9');
});

test('Quit handles clean, Cancel, Discard, active job, active write and single Save', async () => {
  const { ui, state, status, requests, responses } = await fixture();
  ui.confirmAction = async () => 'cancel';
  await ui.requestClose();
  assert.equal(state.drafts.size, 1);
  ui.confirmAction = async () => 'confirm';
  await ui.requestClose();
  status.writing = true;
  await ui.requestClose();
  status.writing = false;
  status.busy = true;
  ui.confirmAction = async () => 'save';
  await ui.requestClose();
  status.busy = false;
  state.isSaving = true;
  await ui.requestClose();
  state.isSaving = false;
  assert.equal(requests.length, 0);
  await ui.requestClose();
  assert.equal(requests[0].fileId, 'A');
  state.drafts.clear();
  ui.previewItemStatuses.set('A', 'saved');
  await ui.finishExitSave(true);
  await ui.finishExitSave(true);
  await ui.requestClose();
  assert.deepEqual(responses, [false, true, false, false, false, false, 'quit', true]);
});

test('Quit rejects an unexpected preview patch and retains the draft', async () => {
  const { ui, state, issues } = await fixture();
  const preview = ui.window.musicApp.metadata.preview;
  ui.window.musicApp.metadata.preview = async (item) => {
    const result = await preview(item);
    result.entries[0].patch.album = 'Unexpected';
    return result;
  };
  await ui.requestClose();
  assert.equal(state.currentPreview, null);
  assert.deepEqual(issues, ['DRAFT_CHANGED']);
  assert.equal(state.drafts.size, 1);
});
