'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBatchPatch, changesForPatch } = require('../../src/main/services/batch-metadata.service');

function record(fileId, metadata = {}) {
  return { fileId, metadata: { title: `Original ${fileId}`, artist: [`Artist ${fileId}`], album: '', comment: '', ...metadata } };
}

test('reviewed metadata snapshots remain independent for every file in batches of 1, 10, and 50', () => {
  for (const size of [1, 10, 50]) {
    const entries = Array.from({ length: size }, (_, index) => {
      const item = record(`track-${index}`);
      const patch = buildBatchPatch(item, { title: `Reviewed ${index}`, artist: [`Reviewed artist ${index}`] }, {}, {});
      return { fileId: item.fileId, patch, changes: changesForPatch(item, patch) };
    });

    assert.equal(entries.length, size);
    for (let index = 0; index < size; index += 1) {
      assert.deepEqual(entries[index].patch, { title: `Reviewed ${index}`, artist: [`Reviewed artist ${index}`] });
      assert.equal(entries[index].changes[0].after, `Reviewed ${index}`);
    }
    if (size > 1) assert.notStrictEqual(entries[0].patch.artist, entries[1].patch.artist);
  }
});

test('batch operations are applied on top of each reviewed draft without mutating another file', () => {
  const first = record('first', { album: 'Old', comment: '  one   two  ' });
  const second = record('second', { album: 'Old', comment: '  three   four  ' });
  const operations = {
    artist: { operation: 'KEEP', value: null },
    album: { operation: 'REPLACE', value: 'Shared album' }
  };

  const firstPatch = buildBatchPatch(first, { title: 'Reviewed first' }, operations, { cleanup: true });
  const secondPatch = buildBatchPatch(second, { title: 'Reviewed second' }, operations, { cleanup: true });

  assert.deepEqual(firstPatch, { title: 'Reviewed first', album: 'Shared album', comment: 'one two' });
  assert.deepEqual(secondPatch, { title: 'Reviewed second', album: 'Shared album', comment: 'three four' });
  firstPatch.title = 'mutated';
  assert.equal(secondPatch.title, 'Reviewed second');
});

test('unchanged draft fields are removed and sequential numbering is deterministic', () => {
  const item = record('same', { title: 'Same title', trackNumber: '4' });
  const patch = buildBatchPatch(item, { title: 'Same title' }, {}, { sequential: true, trackNumber: 12 });
  assert.deepEqual(patch, { trackNumber: '12' });
  assert.deepEqual(changesForPatch(item, patch), [{ field: 'trackNumber', before: '4', after: '12' }]);
});
