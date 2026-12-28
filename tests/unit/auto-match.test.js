'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { selectBestMatch, releaseDate } = require('../../src/main/services/auto-match.service');
const { ITunesProvider, MetadataMatchService, normalizeCandidate } = require('../../src/main/services/metadata-match.service');
const { autoMatchFileIds } = require('../../src/shared/schemas');
const { MAX_AUTO_APPLY_TRACKS } = require('../../src/shared/constants');

const record = { fileId: 'track', absolutePath: '/music/song.flac', durationSeconds: 180, metadata: { title: 'Song Title', artist: ['The Artist'] } };

function make(sourceId, fields = {}, source = 'Fixture', trackId = 'track') {
  const candidate = normalizeCandidate({
    sourceId, title: 'Song Title', artist: 'The Artist', duration: 180, ...fields
  }, trackId, { displayName: source });
  return { ...candidate, matchScore: fields.matchScore ?? 70 };
}

function best(candidates, options, local = record, basis = {}) {
  return selectBestMatch(local, { fileId: local.fileId, candidates, ...basis }, options);
}

test('selects the only eligible candidate and counts each canonical field once', async () => {
  const [recording, release, artist] = ['1', '2', '3'].map((number) => number.repeat(8) + '-abcd-abcd-abcd-0123456789ab');
  const result = await best([make('one', {
    album: '  ', albumArtist: ['Main', 'Another', 'Main', 'N/A', 'unknown', ' '],
    releaseDate: '2024-02-29T00:00:00Z', genre: ['Rock', 'Folk', 'N/A'], trackNumber: '003', trackTotal: 9,
    discNumber: 0, discTotal: 3.5, composer: ['Composer', ' '], comment: '(empty)',
    lyrics: 'not supplied by match providers', isrc: 'US-XYZ-26-12345', label: 'label', mime: 'text',
    musicBrainzRecordingId: recording, releaseId: release, musicBrainzArtistId: artist
  })]);
  assert.deepEqual(result.patch, {
    title: 'Song Title', artist: ['The Artist'], albumArtist: ['Main', 'Another'], genre: ['Rock', 'Folk'],
    date: '2024-02-29', trackNumber: '3', trackTotal: '9', composer: ['Composer'],
    musicBrainzRecordingId: recording, musicBrainzReleaseId: release, musicBrainzArtistId: artist
  });
  assert.equal(result.selection.fieldCount, 8);
  assert.equal(result.selection.reason, 'Only eligible candidate');
});

test('ranks by completeness before date, date before score, and score before candidate identity', async () => {
  const a = make('a', { album: 'A', releaseDate: '2021-05-10' }, 'MusicBrainz');
  const b = make('b', { album: 'B', trackNumber: 1, releaseDate: '2023-08-15', matchScore: 100 }, 'iTunes');
  const c = make('c', { album: 'C', trackNumber: 1, releaseDate: '2024-06-20', matchScore: 61 }, 'Deezer');
  const d = make('d', { releaseDate: '2025-01-12' }, 'Discogs');
  const e = make('e', { album: 'E', trackNumber: 1, releaseDate: '2024-06-20', matchScore: 61 }, 'Other');
  assert.equal((await best([b, c])).selection.candidateId, 'c');
  assert.equal((await best([d, a, b, e, c])).selection.candidateId, 'c');
  assert.equal((await best([c, e, b, a, d])).selection.candidateId, 'c');
  assert.equal((await best([c, { ...e, matchScore: 62 }])).selection.candidateId, 'e');
  assert.equal((await best([a, d])).selection.reason, 'Highest valid field count');
});

test('preserves release precision, validates calendar dates, and puts invalid dates last', async () => {
  assert.deepEqual(releaseDate('2024'), { value: '2024', order: 20240101 });
  assert.equal(releaseDate('2024').order, releaseDate('2024-01-01').order);
  assert.deepEqual(releaseDate('2024-03'), { value: '2024-03', order: 20240301 });
  assert.deepEqual(releaseDate('2024-03-01T23:00:00-08:00'), { value: '2024-03-01', order: 20240301 });
  for (const value of ['2025-02-29', '1900-02-29', '2024-13', '2024-04-31', '2024-05-03T25:00Z', '9/12/2024', '', null]) {
    assert.equal(releaseDate(value), null, String(value));
  }
  const complete = make('valid', { releaseDate: '2000-02-29' });
  const invalid = make('invalid', { releaseDate: '2025-02-29', album: 'Album' });
  const missing = make('missing');
  assert.equal((await best([invalid, missing, complete])).selection.candidateId, 'valid');
  assert.equal((await best([invalid])).patch.date, undefined);
});

test('rejects a different song, artist, edition, duration or local track ID even with more fields', async () => {
  const eligible = make('eligible');
  const wrong = [
    { title: 'Title Song' }, { artist: 'Another Artist' }, { artist: 'Unknown' }, { title: null },
    { album: 'Live at Wembley' }, { album: 'Album (2011 Remastered)' }, { album: 'Album (Taylor’s Version)' },
    { title: 'Song Title (Acoustic)' }, { title: 'Song Title - Remix' }, { title: 'Song Title (Instrumental)' },
    { duration: 240 }
  ].map((fields, index) => make('wrong-' + index, { album: 'Album', genre: 'Pop', trackTotal: 20, ...fields }));
  wrong.push(make('mismatched-id', {}, 'Fixture', 'other-track'));
  assert.equal((await best([...wrong, eligible])).selection.candidateId, 'eligible');
  assert.equal(await best(wrong), null);
  const local = { ...record, absolutePath: '/music/The Artist - Song Title (Live).flac', metadata: {} };
  const queries = [{ title: 'Song Title (Live)', artist: ['The Artist'] }];
  const live = make('live', { title: 'Song Title (Live)' });
  assert.equal((await best([live, eligible], {}, local, { matchBasis: 'filename', filenameFallback: { queries } })).selection.candidateId, 'live');
});

test('matches Vietnamese spellings without accents while preserving distinct titles and versions', async () => {
  const local = { ...record, metadata: { title: 'Đường Về', artist: ['Vũ.'] } };
  const plain = make('plain', { title: 'Duong Ve', artist: 'Vu' });
  const wrong = make('wrong', { title: 'Đường Vẽ', artist: 'Vũ.' });
  const remix = make('remix', { title: 'Duong Ve (Remix)', artist: 'Vu' });
  assert.equal((await best([plain], {}, local)).selection.candidateId, 'plain');
  assert.equal(await best([wrong, remix], {}, local), null);
});

test('counts only stageable artwork and reranks when staging rejects it', async () => {
  const url = 'https://coverartarchive.org/release/release/front-500';
  const coverUrl = () => url;
  const a = make('older', { releaseDate: '2020', album: 'Album', artworkUrl: url, releaseId: 'release' });
  const b = make('newer', { releaseDate: '2025', album: 'Album', artworkUrl: 'https://another.example/cover' });
  const staged = { token: 'token', imageHash: 'image' };
  const verified = await best([a, b], { coverUrl, stageArtwork: async () => staged });
  assert.equal(verified.selection.candidateId, 'older');
  assert.equal(verified.selection.fieldCount, 5);
  assert.deepEqual(verified.artwork, staged);
  const fallback = await best([a, b], {
    coverUrl,
    async stageArtwork() { throw Object.assign(new Error('Bad image'), { code: 'BAD_ART' }); }
  });
  assert.equal(fallback.selection.candidateId, 'newer');
  assert.equal(fallback.selection.fieldCount, 4);
  assert.equal(fallback.artworkErrors[0].code, 'BAD_ART');
});

test('preserves raw provider variants for auto ranking, coalesces concurrent lookups and retains manual review', async () => {
  let requests = 0;
  const providers = ['one', 'two'].map((id) => ({
    providerId: id, displayName: id, isAvailable: () => ({ available: true }),
    normalizeResult(input, trackId) { return normalizeCandidate(input, trackId, this); },
    async searchTrack() {
      requests += 1;
      await delay(10);
      return [{ sourceId: id, title: 'Song Title', artist: 'The Artist', album: 'Same album', genre: id === 'two' ? 'Folk' : null }];
    }
  }));
  providers.push({
    providerId: 'disabled', isAvailable: () => ({ available: false }),
    searchTrack() { assert.fail('Unavailable provider ran'); }
  });
  const service = new MetadataMatchService({ providers });
  const other = { ...record, fileId: 'other' };
  const [first, second] = await Promise.all([record, other].map((source) => service.searchTrack(source, { keepProviderCandidates: true })));
  assert.equal(requests, 2);
  assert.equal(first.candidates.length, 2);
  assert.ok(second.candidates.every((candidate) => candidate.trackId === other.fileId));
  assert.equal((await selectBestMatch(record, first)).selection.provider, 'two');
  const manual = await service.searchTrack(record);
  assert.equal(manual.candidates.length, 1);
  assert.deepEqual(manual.candidates[0].sources, ['one', 'two']);
  assert.equal(requests, 2);
  assert.equal(autoMatchFileIds(Array.from({ length: 500 }, (_, i) => 'track-' + i), MAX_AUTO_APPLY_TRACKS).length, 500);
});

test('provider retries rate limits, applies timeouts, and aborts its queued requests', async () => {
  const calls = [];
  const provider = new ITunesProvider({
    minInterval: 30, timeout: 10, retries: 1,
    async fetchImpl(_url, { signal }) {
      calls.push(Date.now());
      if (calls.length === 1) return new Response(null, { status: 429 });
      if (calls.length === 2) return Response.json({ results: [] });
      try { await delay(100, undefined, { signal }); }
      catch { throw signal.reason; }
    }
  });
  await provider.searchTrack(record);
  assert.equal(calls.length, 2);
  assert.ok(calls[1] - calls[0] >= 30);
  const controller = new AbortController();
  const timeout = provider.searchTrack(record);
  const cancelled = provider.searchTrack(record, { signal: controller.signal });
  controller.abort();
  await Promise.all([
    assert.rejects(timeout, { code: 'PROVIDER_TIMEOUT' }),
    assert.rejects(cancelled, { name: 'AbortError' })
  ]);
  assert.equal(calls.length, 4);
});
