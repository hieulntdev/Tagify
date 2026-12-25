'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const sortingModule = import(pathToFileURL(path.resolve(__dirname, '../../src/renderer/state/sort-records.mjs')));

function record(id, metadata = {}, extra = {}) {
  return { fileId: id, metadata, ...extra };
}

async function ids(records, sort) {
  const { sortRecords } = await sortingModule;
  return sortRecords(records, sort, (item) => item.metadata).map((item) => item.fileId);
}

test('text sorting is case-insensitive, natural, reversible, and non-mutating', async () => {
  const records = [record('ten', { title: 'Track 10' }), record('two', { title: 'track 2' }), record('one', { title: 'TRACK 1' })];
  assert.deepEqual(await ids(records, { column: 'title', direction: 'asc' }), ['one', 'two', 'ten']);
  assert.deepEqual(await ids(records, { column: 'title', direction: 'desc' }), ['ten', 'two', 'one']);
  assert.deepEqual(records.map((item) => item.fileId), ['ten', 'two', 'one']);
});

test('numeric, date, duration, file-size, and status columns use typed comparisons', async () => {
  const records = [
    record('large', { trackNumber: '10', date: '2024-02-03' }, { durationSeconds: 120, fileSize: 1024, status: { conflict: true } }),
    record('small', { trackNumber: '2', date: '2023' }, { durationSeconds: 9, fileSize: 80, status: {} }),
    record('error', { trackNumber: '3', date: '2025-01-01' }, { durationSeconds: 60, fileSize: 512, status: { readError: true } })
  ];
  assert.deepEqual(await ids(records, { column: 'trackNumber', direction: 'asc' }), ['small', 'error', 'large']);
  assert.deepEqual(await ids(records, { column: 'date', direction: 'asc' }), ['small', 'large', 'error']);
  assert.deepEqual(await ids(records, { column: 'durationSeconds', direction: 'desc' }), ['large', 'error', 'small']);
  assert.deepEqual(await ids(records, { column: 'fileSize', direction: 'asc' }), ['small', 'error', 'large']);
  assert.deepEqual(await ids(records, { column: 'status', direction: 'asc' }), ['large', 'error', 'small']);
});

test('sorting uses the displayed title, track total, rounded duration and status label', async () => {
  const records = [
    record('first', { title: 'Song', trackNumber: '2', trackTotal: '12' }, { durationSeconds: 60.4, status: { saved: true } }),
    record('second', { title: '', trackNumber: '2', trackTotal: '9' }, { durationSeconds: 60.1 }),
    record('third', { title: 'A', trackNumber: '10' }, { durationSeconds: 61, status: { conflict: true } })
  ];
  assert.deepEqual(await ids(records, { column: 'title', direction: 'asc' }), ['second', 'third', 'first']);
  assert.deepEqual(await ids(records, { column: 'trackNumber', direction: 'asc' }), ['second', 'first', 'third']);
  assert.deepEqual(await ids(records, { column: 'durationSeconds', direction: 'asc' }), ['first', 'second', 'third']);
  assert.deepEqual(await ids(records, { column: 'status', direction: 'asc' }), ['third', 'first', 'second']);
});

test('blank cells sort first ascending and last descending with stable ties', async () => {
  for (const column of ['album', 'artist', 'genre', 'date', 'trackNumber', 'durationSeconds']) {
    const rows = [null, '2', undefined, '10', '', [], '  ', '2'].map((value, id) =>
      column === 'durationSeconds' ? record(id, {}, { durationSeconds: Number(value) || null }) : record(id, { [column]: value }));
    assert.deepEqual(await ids(rows, { column, direction: 'asc' }), [0, 2, 4, 5, 6, 1, 7, 3], column);
    assert.deepEqual(await ids(rows, { column, direction: 'desc' }), [3, 1, 7, 0, 2, 4, 5, 6], column);
  }
});

test('default sorting puts untitled tracks first by duration, then sorts titled tracks by title and filename', async () => {
  const records = [
    record('beta', { title: 'Beta' }, { absolutePath: '/music/z.flac', durationSeconds: 1 }),
    record('untitled-unknown', { title: '   ' }, { absolutePath: '/music/c.flac', durationSeconds: null }),
    record('untitled-long', {}, { absolutePath: '/music/b.flac', durationSeconds: 20 }),
    record('alpha-z', { title: 'Alpha' }, { absolutePath: '/music/z.flac', durationSeconds: 500 }),
    record('untitled-short', { title: null }, { absolutePath: '/music/a.flac', durationSeconds: 10 }),
    record('alpha-a', { title: 'alpha' }, { absolutePath: '/music/a.flac', durationSeconds: 400 })
  ];
  assert.deepEqual(await ids(records, { column: 'default', direction: 'asc' }), [
    'untitled-short', 'untitled-long', 'untitled-unknown', 'alpha-a', 'alpha-z', 'beta'
  ]);
});

test('filename sorting uses the real basename including its extension', async () => {
  const records = [
    record('ten', {}, { absolutePath: '/one/Track 10.flac' }),
    record('two', {}, { absolutePath: 'C:\\two\\Track 2.mp3' })
  ];
  assert.deepEqual(await ids(records, { column: 'filename', direction: 'asc' }), ['two', 'ten']);
});
