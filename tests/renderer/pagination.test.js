'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const stateModule = import(pathToFileURL(path.resolve(__dirname, '../../src/renderer/state/app-state.js')));

test('pagination defaults to 50 and clamps pages without discarding records or selection', async () => {
  const { DEFAULT_PAGE_SIZE, state, pagedRecords } = await stateModule;
  state.records = Array.from({ length: 500 }, (_, index) => ({
    fileId: `track-${index}`, absolutePath: `/music/${index}.flac`, durationSeconds: 180,
    metadata: { title: `Track ${String(index).padStart(3, '0')}` }, status: {}
  }));
  state.sort = { column: 'title', direction: 'asc' };
  state.search = ''; state.listFilter = ''; state.statusFilter = 'all';
  state.pageSize = DEFAULT_PAGE_SIZE; state.currentPage = 2;
  state.selectedIds = new Set(['track-0', 'track-499']);

  let page = pagedRecords();
  assert.equal(page.records.length, 50);
  assert.equal(page.page.startIndex, 50);
  assert.equal(page.page.totalPages, 10);
  assert.deepEqual([...state.selectedIds], ['track-0', 'track-499']);

  const secondPage = page.records.map((record) => record.fileId);
  state.sort = { column: 'title', direction: 'desc' };
  page = pagedRecords();
  assert.equal(page.page.currentPage, 2);
  assert.deepEqual(page.records.map((record) => record.fileId), secondPage.reverse());

  state.pageSize = 200; state.currentPage = 99;
  page = pagedRecords();
  assert.equal(page.page.currentPage, 3);
  assert.equal(page.records.length, 100);
  assert.equal(state.records.length, 500);

  state.records = []; state.selectedIds.clear(); state.currentPage = 1; state.pageSize = DEFAULT_PAGE_SIZE;
});

test('library search and list filter both match across metadata fields', async () => {
  const { state, pagedRecords } = await stateModule;
  const records = [
    { fileId: 'one', metadata: { title: 'Mùa thu', artist: ['Hà Nội'], album: null } },
    { fileId: 'two', metadata: { title: 'Mùa thu', artist: ['Huế'] } },
    { fileId: 'three', metadata: { title: 'Mùa hè', artist: ['Hà Nội'] } }
  ];
  try {
    state.records = records;
    state.search = 'MÙA THU';
    state.listFilter = ' hà nội ';
    assert.deepEqual(pagedRecords().records.map((record) => record.fileId), ['one']);
  } finally {
    state.records = [];
    state.search = '';
    state.listFilter = '';
  }
});
