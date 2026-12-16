'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LrclibService, normalizeRecord, scoreCandidate, validateLrc } = require('../../src/main/services/lrclib.service');

function response(status, data, headers = { 'content-type': 'application/json' }) {
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => data
  };
}

function record(metadata = {}, path = '/music/Artist - Song.flac') {
  return { fileId: 'file-1', absolutePath: path, durationSeconds: 210, metadata };
}

const exact = {
  id: 12, trackName: 'Bài Hát', artistName: 'Nghệ Sĩ', albumName: 'Album', duration: 210,
  instrumental: false, plainLyrics: 'Một\nhai', syncedLyrics: '[00:01.00] Một\n[00:02.00] Hai'
};

test('normalizes nullable LRCLIB fields without inventing lyrics', () => {
  assert.deepEqual(normalizeRecord({ id: 4, trackName: 'Song', artistName: 'Artist', instrumental: true }), {
    id: 4, trackName: 'Song', artistName: 'Artist', albumName: null, duration: null,
    instrumental: true, plainLyrics: null, syncedLyrics: null
  });
  assert.equal(normalizeRecord({ id: 'invalid' }), null);
});

test('scores Unicode accent-insensitively and blocks a mismatched version', () => {
  const matching = scoreCandidate({ title: 'Bài Hát', artist: ['Nghệ Sĩ'], album: 'Album' }, 210, normalizeRecord(exact));
  assert.equal(matching.confidence, 'high');
  assert.ok(matching.score >= 90);
  const live = scoreCandidate({ title: 'Song', artist: ['Artist'] }, 210, normalizeRecord({ ...exact, id: 13, trackName: 'Song (Live)', artistName: 'Artist' }));
  assert.equal(live.confidence, 'low');
  assert.equal(live.versionMismatch, true);
  assert.ok(live.matchReason.includes('version'));
});

test('validates LRC timestamps without rewriting input', () => {
  assert.deepEqual(validateLrc(' [ar:Artist]\n[00:01.2] One\n[00:02.005] Two'), { valid: true, errors: [] });
  const invalid = validateLrc('[00:03.00] Late\nplain line\n[00:02.00] Earlier');
  assert.equal(invalid.valid, false);
  assert.deepEqual(invalid.errors.map((item) => item.line), [2, 3]);
  assert.equal(validateLrc('[ar:Artist]\n[offset:20]').valid, false);
});

test('uses a precise lookup first and avoids unnecessary fallback requests for a high-confidence result', async () => {
  const calls = [];
  const service = new LrclibService({ minInterval: 0, retries: 0, fetchImpl: async (url) => {
    calls.push(String(url));
    return response(200, exact);
  } });
  const result = await service.lookup(record({ title: 'Bai Hat', artist: ['Nghe Si'], album: 'Album' }));
  assert.equal(result.status, 'found');
  assert.equal(result.candidate.id, 12);
  assert.match(calls[0], /\/api\/get\?/u);
  assert.match(calls[0], /duration=210/u);
  assert.equal(calls.length, 1);
});

test('falls back from exact 404 to structured search', async () => {
  const calls = [];
  const service = new LrclibService({ minInterval: 0, retries: 0, fetchImpl: async (url) => {
    calls.push(String(url)); return String(url).includes('/api/get?') ? response(404, {}) : response(200, [exact]);
  } });
  const result = await service.lookup(record({ title: 'Bài Hát', artist: ['Nghệ Sĩ'], album: 'Album' }));
  assert.equal(result.status, 'found'); assert.equal(calls.length, 2); assert.match(calls[1], /\/api\/search\?/u);
});

test('filename fallback remains review-required even for a strong candidate', async () => {
  const service = new LrclibService({ minInterval: 0, retries: 0, fetchImpl: async (url) => String(url).includes('/api/get?') ? response(404, {}) : response(200, [exact]) });
  const result = await service.lookup(record({}, '/music/Nghệ Sĩ - Bài Hát.flac'));
  assert.equal(result.matchBasis, 'filename');
  assert.equal(result.status, 'reviewRequired');
});

test('distinguishes instrumental records from records found without lyrics', async () => {
  const instrumentalRecord = { ...exact, instrumental: true, plainLyrics: null, syncedLyrics: null };
  const instrumental = new LrclibService({ minInterval: 0, retries: 0, fetchImpl: async () => response(200, instrumentalRecord) });
  const instrumentalResult = await instrumental.lookup(record({ title: 'Bài Hát', artist: ['Nghệ Sĩ'], album: 'Album' }));
  assert.equal(instrumentalResult.status, 'instrumental'); assert.equal(instrumentalResult.outcome, 'instrumental');

  const emptyRecord = { ...exact, plainLyrics: null, syncedLyrics: null };
  const empty = new LrclibService({ minInterval: 0, retries: 0, fetchImpl: async (url) => String(url).includes('/api/get?') ? response(200, emptyRecord) : response(200, [emptyRecord]) });
  const emptyResult = await empty.lookup(record({ title: 'Bài Hát', artist: ['Nghệ Sĩ'], album: 'Album' }));
  assert.equal(emptyResult.status, 'notFound'); assert.equal(emptyResult.outcome, 'foundWithoutLyrics');
});

test('distinguishes not found, instrumental, malformed JSON, retry and cancellation', async () => {
  const missing = new LrclibService({ minInterval: 0, retries: 0, fetchImpl: async () => response(404, {}) });
  assert.equal((await missing.lookup(record({ title: 'Song', artist: ['Artist'] }))).status, 'notFound');

  let count = 0;
  const retrying = new LrclibService({ minInterval: 0, retries: 1, random: () => 0, fetchImpl: async () => {
    count += 1;
    return count === 1 ? response(429, {}, { 'content-type': 'text/plain', 'retry-after': '0' }) : response(200, exact);
  } });
  const retried = await retrying.request('/api/get', { track_name: 'x', artist_name: 'y' });
  assert.equal(retried.data.id, 12); assert.equal(count, 2);

  const malformed = new LrclibService({ minInterval: 0, retries: 0, fetchImpl: async () => ({
    ...response(200, {}), json: async () => { throw new SyntaxError('bad'); }
  }) });
  await assert.rejects(malformed.request('/api/search', { q: 'x' }), { code: 'LRCLIB_INVALID_RESPONSE' });

  const controller = new AbortController(); controller.abort();
  await assert.rejects(missing.request('/api/search', { q: 'x' }, { signal: controller.signal }), { code: 'ABORT_ERR' });
});

test('retries transient 500/503 responses and distinguishes connect/read timeouts', async () => {
  for (const status of [500, 503]) {
    let calls = 0;
    const service = new LrclibService({ minInterval: 0, retries: 1, random: () => 0, fetchImpl: async () => {
      calls += 1; return calls === 1 ? response(status, {}, { 'content-type': 'application/json', 'retry-after': '0' }) : response(200, []);
    } });
    assert.deepEqual((await service.request('/api/search', { q: 'song' })).data, []);
    assert.equal(calls, 2);
  }

  const connect = new LrclibService({ minInterval: 0, retries: 0, timeout: 2, fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  }) });
  await assert.rejects(connect.request('/api/search', { q: 'song' }), { code: 'LRCLIB_CONNECT_TIMEOUT' });

  const read = new LrclibService({ minInterval: 0, retries: 0, timeout: 2, fetchImpl: async (_url, options) => ({
    ...response(200, null), json: async () => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    })
  }) });
  await assert.rejects(read.request('/api/search', { q: 'song' }), { code: 'LRCLIB_READ_TIMEOUT' });
});
