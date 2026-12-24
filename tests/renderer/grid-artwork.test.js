'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: flush } = require('node:timers/promises');
const { GridArtwork } = require('../../src/renderer/components/grid-artwork.mjs');

function track(index) {
  return { fileId: String(index), metadata: { title: 'Same title' }, artwork: [{ imageHash: 'hash-' + index }] };
}

test('only the current page loads, with visible rows first and a bounded cache', async () => {
  const { state, pagedRecords } = await import('../../src/renderer/state/app-state.js');
  state.records = Array.from({ length: 2500 }, (_, i) => track(i));
  const reads = [];
  const grid = new GridArtwork(async (id, hash) => {
    reads.push(id);
    return hash;
  }, () => {});
  const showPage = async () => {
    const { records } = pagedRecords();
    grid.update(records, 10, 15, state.artworkOperations);
    await flush();
    for (const record of records) assert.equal(grid.url(record), record.artwork[0].imageHash);
  };
  for (const size of [50, 100, 200]) {
    state.pageSize = size;
    state.currentPage = 1;
    reads.length = 0;
    await showPage();
    assert.equal(reads.length, size === 50 ? 50 : size / 2);
    assert.ok(reads.every(id => Number(id) < size));
    if (size === 50) assert.deepEqual(reads.slice(0, 5), ['10', '11', '12', '13', '14']);
  }
  state.currentPage = 2;
  await showPage();
  reads.length = 0;
  state.currentPage = 1;
  await showPage();
  assert.deepEqual(reads, []);
  state.currentPage = 3;
  await showPage();
  assert.equal(grid.cache.size, 400);
  grid.update([], 0, 0, state.artworkOperations);
  assert.equal(grid.cache.size, 0);
});

test('rapid navigation, scrolling and artwork edits discard stale responses', async () => {
  const reads = [];
  const ready = [];
  const drafts = new Map();
  let release;
  const grid = new GridArtwork((id, hash) => {
    reads.push(id);
    if (id === '1') return new Promise(resolve => { release = resolve; });
    if (id === '4') throw new Error('invalid image');
    return hash;
  }, (id, url) => ready.push([id, url]));
  grid.update([track(1), track(2)], 0, 1, drafts);
  grid.update([track(3)], 0, 1, drafts);
  const page = [track(4), track(5), track(6), { fileId: '7', artwork: [] }];
  grid.update(page, 0, 1, drafts);
  grid.update(page, 2, 3, drafts);
  release('old');
  await flush();
  assert.deepEqual(reads, ['1', '6', '4', '5']);
  assert.deepEqual(ready, [['6', 'hash-6'], ['5', 'hash-5']]);
  assert.equal(grid.url(page[0]), null);
  assert.equal(grid.url(page[3]), null);
  const replacement = { mode: 'replace', thumbnailDataUrl: 'new', previewDataUrl: 'full-size' };
  assert.equal(grid.url(page[1], replacement), 'new');
  assert.equal(grid.url(page[1], { mode: 'remove' }), null);
  page[1].artwork[0].imageHash = 'changed';
  grid.update(page, 0, 3, drafts);
  await flush();
  assert.deepEqual(reads, ['1', '6', '4', '5', '5']);
  assert.equal(grid.url(page[1]), 'changed');
});
