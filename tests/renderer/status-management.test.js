'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const stateModule = import(pathToFileURL(path.join(root, 'src/renderer/state/app-state.js')));
const statusModule = import(pathToFileURL(path.join(root, 'src/renderer/state/record-status.mjs')));

function record(fileId, status = {}, metadata = {}) {
  return { fileId, absolutePath: `/music/${fileId}.flac`, metadata: { title: fileId, ...metadata }, artwork: [], status };
}

async function resetState() {
  const { DEFAULT_PAGE_SIZE, DEFAULT_SORT, state } = await stateModule;
  state.records = [];
  state.selectedIds = new Set();
  state.drafts = new Map();
  state.artworkOperations = new Map();
  state.search = '';
  state.listFilter = '';
  state.statusFilter = 'all';
  state.allTracksMode = 'incomplete';
  state.activeId = null;
  state.isSaving = false;
  state.sort = { ...DEFAULT_SORT };
  state.currentPage = 1;
  state.pageSize = DEFAULT_PAGE_SIZE;
}

test('changing the status filter clears checked and active selection without touching drafts', async () => {
  await resetState();
  const { saveSelection, setDraftField, setStatusFilter, state } = await stateModule;
  state.records = [record('one', {}, { title: 'Original' }), record('two')];
  setDraftField('one', 'title', 'Reviewed');
  state.selectedIds.add('one');
  state.activeId = 'two';
  state.currentPage = 3;

  assert.equal(setStatusFilter('dirty'), true);
  assert.deepEqual([...state.selectedIds], []);
  assert.equal(state.activeId, null);
  assert.equal(state.currentPage, 1);
  assert.deepEqual(state.drafts.get('one'), { title: 'Reviewed' });
  assert.deepEqual(saveSelection(), { mode: 'none', fileIds: [], hasChanges: false });

  state.selectedIds.add('one');
  state.activeId = 'one';
  assert.equal(setStatusFilter('dirty'), false, 'clicking the current filter is not a filter change');
  assert.deepEqual([...state.selectedIds], ['one']);
  assert.equal(state.activeId, 'one');
  await resetState();
});

test('checked rows take priority over active row and enable single-item batch preview', async () => {
  await resetState();
  const { saveSelection, setDraftField, state } = await stateModule;
  state.records = [record('active', {}, { title: 'A' }), record('checked', {}, { title: 'B' })];
  setDraftField('active', 'title', 'Active edit');
  setDraftField('checked', 'title', 'Checked edit');
  state.activeId = 'active';

  assert.deepEqual(saveSelection(), { mode: 'single', fileIds: ['active'], hasChanges: true });
  state.selectedIds.add('checked');
  assert.deepEqual(saveSelection(), { mode: 'batch', fileIds: ['checked'], hasChanges: true });
  state.drafts.delete('checked');
  assert.deepEqual(saveSelection(), { mode: 'batch', fileIds: ['checked'], hasChanges: false });
  await resetState();
});

test('status aliases normalize consistently and errors take priority over conflicts', async () => {
  const { recordMatchesStatusFilter, recordStatus } = await statusModule;
  assert.equal(recordStatus(record('error-string', 'Errors')).error, true);
  assert.equal(recordMatchesStatusFilter(record('conflict-string', 'Conflicts'), 'conflict'), true);
  assert.equal(recordMatchesStatusFilter(record('failed-flag', { failed: true }), 'Errors'), true);
  assert.equal(recordMatchesStatusFilter(record('no-match', { matchStatus: 'no-match' }), 'error'), false);

  const overlapping = record('overlap', { matchError: { code: 'NETWORK_ERROR' }, conflict: true });
  assert.equal(recordMatchesStatusFilter(overlapping, 'errors'), true);
  assert.equal(recordMatchesStatusFilter(overlapping, 'conflicts'), false);
});

test('grid and filters agree on a single primary status even with existing drafts and provider warnings', async () => {
  const { recordMatchesStatusFilter } = await statusModule;
  const { gridStatus } = await import('../../src/renderer/state/sort-records.mjs');
  const warning = { code: 'MATCH_PROVIDER_PARTIAL_FAILURE' };
  const cases = [
    [{ matchStatus: 'matched', matchError: warning }, true, 'dirty', 'Modified'],
    [{ matchStatus: 'no-match', matchError: warning }, false, 'no-match', 'No Match Found'],
    [{ matchStatus: 'no-match' }, true, 'dirty', 'Modified'],
    [{ matchStatus: 'no-match', readError: { code: 'READ_FAILED' } }, true, 'error', 'Error'],
    [{ matchStatus: 'failed' }, true, 'error', 'Error'],
    [{ conflict: true }, true, 'conflict', 'Conflict'],
    [{ matchStatus: 'skip' }, true, 'dirty', 'Modified'],
    [{ matchStatus: 'skip' }, false, 'skip', 'Skip'],
    [{ matchStatus: 'matched' }, false, 'ready', 'Ready'],
    [{ matchStatus: 'matched', reviewStatus: 'reviewed', saved: true, done: true, outputVerified: true,
      readError: { code: 'READ_FAILED' } }, true, 'done', 'Completed']
  ];
  const filters = ['done', 'error', 'conflict', 'dirty', 'skip', 'no-match', 'ready'];
  for (const [status, dirty, expected, label] of cases) {
    const track = record('track', status);
    assert.equal(gridStatus(track, dirty).label, label);
    assert.deepEqual(filters.filter(filter => recordMatchesStatusFilter(track, filter, dirty)), [expected]);
    assert.equal(recordMatchesStatusFilter(track, 'all', dirty, 'no-match'), expected === 'no-match');
  }
});

test('All excludes completed records while Done contains only verified workflow completions', async () => {
  await resetState();
  const { filteredRecords, state } = await stateModule;
  state.records = [
    record('ready', { processingStatus: 'ready' }),
    record('done', { processingStatus: 'done', matchStatus: 'matched', reviewStatus: 'reviewed', saved: true, done: true, outputVerified: true }),
    record('failed', { processingStatus: 'error', saveError: { code: 'WRITE_FAILED' }, done: false })
  ];

  state.statusFilter = 'all';
  assert.deepEqual(filteredRecords().map((item) => item.fileId).sort(), ['failed', 'ready']);
  state.statusFilter = 'done';
  assert.deepEqual(filteredRecords().map((item) => item.fileId), ['done']);
  state.statusFilter = 'dirty';
  state.drafts.set('done', { title: 'Another edit' });
  assert.deepEqual(filteredRecords(), [], 'completed rows never leak into Dirty');
  await resetState();
});

test('All tracks after matching shows only unmatched tracks or every import when expanded', async () => {
  await resetState();
  const { filteredRecords, state, replaceRecord } = await stateModule;
  const { gridStatus } = await import('../../src/renderer/state/sort-records.mjs');
  state.records = [
    record('ready'), record('matched', { matchStatus: 'matched' }), record('skip', { matchStatus: 'skip' }),
    record('failed', { matchStatus: 'failed' }), record('unmatched', { matchStatus: 'no-match' }),
    record('done', { matchStatus: 'matched', reviewStatus: 'reviewed', saved: true, done: true, outputVerified: true })
  ];
  state.allTracksMode = 'no-match';
  assert.deepEqual(filteredRecords().map(item => item.fileId), ['unmatched']);
  assert.equal(gridStatus(filteredRecords()[0], false).label, 'No Match Found');
  state.allTracksMode = 'imported';
  assert.equal(filteredRecords().length, 6);
  state.search = 'done';
  assert.deepEqual(filteredRecords().map(item => item.fileId), ['done']);
  state.search = '';
  state.statusFilter = 'skip';
  assert.deepEqual(filteredRecords().map(item => item.fileId), ['skip']);
  state.statusFilter = 'all';
  state.allTracksMode = 'no-match';
  replaceRecord(record('unmatched', { matchStatus: 'matched' }), false);
  assert.deepEqual(filteredRecords(), []);
  await resetState();
});

test('Dirty reflects actual unsaved metadata or artwork changes, not Match or Review state', async () => {
  await resetState();
  const { filteredRecords, isDirty, setDraftField, state } = await stateModule;
  state.records = [
    record('matched', { matchStatus: 'matched' }, { title: 'Same' }),
    record('reviewed', { reviewStatus: 'reviewed' }, { title: 'Original' }),
    { ...record('artwork', {}), artwork: [{ imageHash: 'same-hash' }] }
  ];

  assert.equal(isDirty('matched'), false);
  assert.equal(isDirty('reviewed'), false);
  setDraftField('reviewed', 'title', 'Original');
  assert.equal(isDirty('reviewed'), false);
  setDraftField('reviewed', 'title', 'Edited');
  assert.equal(isDirty('reviewed'), true);

  state.artworkOperations.set('artwork', { mode: 'replace', imageHash: 'same-hash' });
  assert.equal(isDirty('artwork'), false);
  state.artworkOperations.set('artwork', { mode: 'replace', imageHash: 'different-hash' });
  assert.equal(isDirty('artwork'), true);

  state.statusFilter = 'dirty';
  assert.deepEqual(filteredRecords().map((item) => item.fileId).sort(), ['artwork', 'reviewed']);
  await resetState();
});

test('skipped tracks are unchecked, unavailable for selection and retain existing drafts', async () => {
  await resetState();
  const { state, replaceRecord, setDraftField, metadataFor, filteredRecords, setStatusFilter } = await stateModule;
  const { canSelectTrack } = await statusModule;
  const { gridStatus } = await import('../../src/renderer/state/sort-records.mjs');
  state.records = [record('one'), record('two')];
  state.selectedIds = new Set(['one', 'two']);
  setDraftField('one', 'comment', 'Keep');
  const skipped = record('one', { matchStatus: 'skip', processingStatus: 'skip' });
  replaceRecord(skipped, false);
  assert.deepEqual([...state.selectedIds], ['two']);
  assert.equal(canSelectTrack(skipped), false);
  assert.equal(gridStatus(skipped, true).label, 'Modified');
  assert.equal(metadataFor('one').comment, 'Keep');
  replaceRecord(record('two', { matchStatus: 'no-match' }), false);
  setStatusFilter('skip');
  assert.deepEqual(filteredRecords(), []);
  setStatusFilter('dirty');
  assert.deepEqual(filteredRecords(), [skipped]);
  setStatusFilter('skip');
  replaceRecord(record('one', { matchStatus: 'matched' }), false);
  assert.deepEqual(filteredRecords(), []);
  await resetState();
});

test('status-only updates preserve drafts, successful saves clear them, and retry clears stale match errors', async () => {
  await resetState();
  const { filteredRecords, isDirty, replaceRecord, setDraftField, state } = await stateModule;
  state.records = [record('track', { processingStatus: 'error', matchStatus: 'failed', matchError: { code: 'NETWORK_ERROR' } }, { title: 'Original' })];
  setDraftField('track', 'title', 'Edited');

  replaceRecord(record('track', { processingStatus: 'matching', matchStatus: 'searching', matchError: { code: 'NETWORK_ERROR' } }, { title: 'Original' }), false);
  assert.equal(isDirty('track'), true);

  state.records[0].status = { ...state.records[0].status, processingStatus: 'matched', matchStatus: 'matched', matchError: null };
  state.statusFilter = 'error';
  assert.deepEqual(filteredRecords(), []);
  state.statusFilter = 'dirty';
  assert.deepEqual(filteredRecords().map((item) => item.fileId), ['track']);

  replaceRecord(record('track', { processingStatus: 'saved', saved: true }, { title: 'Original' }), true);
  assert.equal(isDirty('track'), false);
  await resetState();
});

test('filtering happens before sorting and pagination clamps without losing selection', async () => {
  await resetState();
  const { pagedRecords, state } = await stateModule;
  state.records = Array.from({ length: 60 }, (_, index) => record(
    `track-${String(index).padStart(2, '0')}`,
    index < 51 ? { matchError: { code: 'API_ERROR' }, matchStatus: 'failed' } : { matchStatus: 'matched' }
  ));
  state.selectedIds = new Set(['track-00', 'track-59']);
  state.statusFilter = 'Errors';
  state.sort = { column: 'title', direction: 'desc' };
  state.pageSize = 50;
  state.currentPage = 2;

  let page = pagedRecords();
  assert.equal(page.page.itemCount, 51);
  assert.equal(page.page.currentPage, 2);
  assert.equal(page.records.length, 1);

  state.records[50].status = { matchStatus: 'matched', matchError: null };
  page = pagedRecords();
  assert.equal(page.page.itemCount, 50);
  assert.equal(page.page.currentPage, 1);
  assert.deepEqual([...state.selectedIds], ['track-00', 'track-59']);
  await resetState();
});

