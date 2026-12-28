'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MetadataMatchService, MusicBrainzProvider, ITunesProvider, DeezerProvider,
  normalizeCandidate, calculateMatchScore, mergeCandidates, classifyMatchResult
} = require('../../src/main/services/metadata-match.service');
const { parseFilename } = require('../../src/main/services/filename-query');
const { matchesTwoFields } = require('../../src/main/services/match-fields');

const provider = { displayName: 'Fixture' };

test('counts distinct matching fields, including calendar year and track number', () => {
  const pairs = [
    [{ title: 'Lạc Trôi' }, { title: 'LẠC TRÔI'.normalize('NFD') }],
    [{ artist: ['Artist'] }, { artist: 'artist' }],
    [{ album: 'Album' }, { album: 'ALBUM' }],
    [{ date: '2015/10/2' }, { releaseDate: '2015-01-01' }],
    [{ genre: ['Rock', 'Pop'] }, { genres: ['pop', 'Rock'] }],
    [{ trackNumber: '03/12' }, { trackNumber: 3 }]
  ];
  for (const [index, [local, remote]] of pairs.entries()) {
    assert.equal(matchesTwoFields(local, remote), false);
    for (const [other, otherRemote] of pairs.slice(index + 1)) {
      assert.equal(matchesTwoFields({ ...local, ...other }, { ...remote, ...otherRemote }), true);
    }
  }
  assert.equal(matchesTwoFields({ title: 'Unknown', artist: [], trackNumber: '0' },
    { title: 'Unknown', artist: [], trackNumber: 0 }), false);
  assert.equal(matchesTwoFields({ title: 'Bước Qua Nhau', artist: ['Vũ.'] },
    { title: 'Buoc Qua Nhau', artist: ['Vu'] }), true);
  assert.equal(matchesTwoFields({ title: 'Bước Qua Nhau', artist: ['Vũ.'] },
    { title: 'Buoc Qua Nhau', artist: ['Other'] }), false);
});

test('filters candidates before merging or ranking and skips complete originals before provider calls', async () => {
  let calls = 0;
  const service = new MetadataMatchService({ providers: [{
    ...provider, providerId: 'fixture', isAvailable: () => ({ available: true }),
    normalizeResult(input, id) { return normalizeCandidate(input, id, this); },
    async searchTrack() {
      calls++;
      return [
        { sourceId: 'wrong', title: 'Song', artist: 'Other', duration: 180, releaseDate: '2024' },
        { sourceId: 'right', title: 'Song', artist: 'Artist' }
      ];
    }
  }] });
  const record = { fileId: 'track', durationSeconds: 180, metadata: { title: 'Song', artist: ['Artist'] } };
  for (const keepProviderCandidates of [false, true]) {
    const result = await service.searchTrack(record, { keepProviderCandidates });
    assert.deepEqual(result.candidates.map((item) => item.sourceId), ['right']);
  }
  const skipped = await service.searchTrack({ ...record, metadata: { ...record.metadata, album: 'Album', date: '2024' } });
  assert.equal(skipped.status, 'skip');
  assert.equal(calls, 1);
});

test('normalization preserves missing provider fields as null and supports Unicode metadata', () => {
  const candidate = normalizeCandidate({
    sourceId: '一', title: 'Trời hôm nay nhiều mây cực!', artist: ['宇多田ヒカル'], duration: null
  }, 'local-1', provider);
  assert.equal(candidate.duration, null);
  assert.equal(candidate.album, null);
  assert.equal(candidate.trackNumber, null);
  assert.equal(candidate.title, 'Trời hôm nay nhiều mây cực!');
  assert.deepEqual(candidate.artist, ['宇多田ヒカル']);
});

test('match score is normalized to 0-100 and incomplete evidence cannot look certain', () => {
  const record = { metadata: { title: 'Song', artist: ['Artist'], album: 'Album', trackNumber: '2' }, durationSeconds: 180 };
  const exact = normalizeCandidate({ title: 'Song', artist: 'Artist', album: 'Album', trackNumber: 2, duration: 180 }, 'track', provider);
  const durationOnly = normalizeCandidate({ duration: 180 }, 'track', provider);
  assert.equal(calculateMatchScore(record, exact), 100);
  assert.equal(calculateMatchScore(record, durationOnly), 15);
});

test('duplicate candidates merge sources while retaining complete provenance', () => {
  const first = { ...normalizeCandidate({ sourceId: 'mb-1', title: 'Song', artist: 'Artist', album: 'Album' }, 'track', { displayName: 'MusicBrainz' }), matchScore: 90 };
  const second = { ...normalizeCandidate({ sourceId: 'dz-1', title: 'song', artist: 'artist', album: 'album' }, 'track', { displayName: 'Deezer' }), matchScore: 92 };
  const merged = mergeCandidates([first, second]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].source, 'MusicBrainz, Deezer');
  assert.deepEqual(merged[0].sources, ['MusicBrainz', 'Deezer']);
  assert.deepEqual(merged[0].provenance, [
    { source: 'MusicBrainz', sourceId: 'mb-1' },
    { source: 'Deezer', sourceId: 'dz-1' }
  ]);
});

test('one provider failure does not discard successful provider candidates', async () => {
  const successful = {
    providerId: 'good', displayName: 'Good', isAvailable: () => ({ available: true }),
    normalizeResult(input, trackId) { return normalizeCandidate(input, trackId, this); },
    async searchTrack() { return [{ sourceId: '1', title: 'Song', artist: 'Artist' }]; }
  };
  const failing = {
    providerId: 'bad', displayName: 'Bad', isAvailable: () => ({ available: true }),
    normalizeResult(input, trackId) { return normalizeCandidate(input, trackId, this); },
    async searchTrack() { throw Object.assign(new Error('timed out'), { code: 'PROVIDER_TIMEOUT' }); }
  };
  const service = new MetadataMatchService({ providers: [failing, successful] });
  const result = await service.searchTrack({ fileId: 'track', metadata: { title: 'Song', artist: ['Artist'] } });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.providerCount, 2);
  assert.equal(result.candidates[0].source, 'Good');
  assert.deepEqual(result.providerErrors.map((item) => item.code), ['PROVIDER_TIMEOUT']);
});

test('iTunes provider maps real API fields without inventing absent values', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ results: [{
    trackId: 42, trackName: 'Track', artistName: 'Artist', collectionName: 'Release',
    trackTimeMillis: 201000, releaseDate: '2025-01-01T00:00:00Z', trackNumber: 3,
    primaryGenreName: 'Pop', artworkUrl100: 'https://example.invalid/art.jpg'
  }] }) });
  const service = new ITunesProvider({ fetchImpl, minInterval: 0, retries: 0 });
  const [result] = await service.searchTrack({ metadata: { title: 'Track', artist: ['Artist'] } });
  assert.equal(result.sourceId, '42');
  assert.equal(result.duration, 201);
  assert.equal(result.discNumber, undefined);
});

test('a duration-only track safely returns no metadata query instead of throwing', async () => {
  let requests = 0;
  const musicBrainz = new MusicBrainzProvider({
    async search() { requests += 1; return []; },
    coverArtUrl() { return null; }
  });
  const fetchImpl = async () => { requests += 1; return { ok: true, json: async () => ({}) }; };
  const service = new MetadataMatchService({ providers: [
    musicBrainz,
    new ITunesProvider({ fetchImpl, minInterval: 0, retries: 0 }),
    new DeezerProvider({ fetchImpl, minInterval: 0, retries: 0 })
  ] });
  const result = await service.searchTrack({ fileId: 'duration-only', durationSeconds: 123, metadata: {} });
  assert.equal(requests, 0);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.providerErrors, []);
});

test('all-provider failure is observable separately from an empty search result', async () => {
  const failing = (providerId) => ({
    providerId, displayName: providerId, isAvailable: () => ({ available: true }),
    normalizeResult(input, trackId) { return normalizeCandidate(input, trackId, this); },
    async searchTrack() { throw Object.assign(new Error('offline'), { code: 'PROVIDER_UNAVAILABLE' }); }
  });
  const service = new MetadataMatchService({ providers: [failing('one'), failing('two')] });
  const result = await service.searchTrack({ fileId: 'track', metadata: { title: 'Song' } });
  assert.equal(result.providerCount, 2);
  assert.equal(result.providerErrors.length, 2);
  assert.deepEqual(result.candidates, []);
});

test('match result classification keeps match outcome separate from technical provider errors', () => {
  assert.deepEqual(classifyMatchResult({ candidates: [], providerErrors: [], providerCount: 2 }), {
    jobStatus: 'noMatch', matchStatus: 'no-match', matchError: null
  });

  const partial = classifyMatchResult({
    candidates: [{ sourceId: 'usable' }],
    providerErrors: [{ code: 'RATE_LIMIT', message: 'limited' }],
    providerCount: 2
  });
  assert.equal(partial.jobStatus, 'matched');
  assert.equal(partial.matchStatus, 'matched');
  assert.equal(partial.matchError, null);
  assert.deepEqual(classifyMatchResult({
    candidates: [], providerErrors: [{ code: 'RATE_LIMIT' }], providerCount: 2
  }), { jobStatus: 'noMatch', matchStatus: 'no-match', matchError: null });

  const failed = classifyMatchResult({
    candidates: [],
    providerErrors: [{ code: 'NETWORK_ERROR' }, { code: 'PROVIDER_TIMEOUT' }],
    providerCount: 2
  });
  assert.equal(failed.jobStatus, 'failed');
  assert.equal(failed.matchStatus, 'failed');
  assert.equal(failed.matchError.code, 'MATCH_PROVIDERS_FAILED');
});

test('filename parser creates Unicode-safe ambiguous queries and preserves useful version information', () => {
  const ambiguous = parseFilename('/music/Lạc Trôi - Sơn Tùng M-TP.flac');
  assert.ok(ambiguous.queries.some((query) => query.title === 'Lạc Trôi' && query.artist.includes('Sơn Tùng M-TP')));
  assert.ok(ambiguous.queries.some((query) => query.title === 'Sơn Tùng M-TP' && query.artist.includes('Lạc Trôi')));

  const version = parseFilename('/music/Lạc Trôi - Live Version.wav');
  assert.equal(version.version, 'Live Version');
  assert.equal(version.queries[0].title, 'Lạc Trôi (Live Version)');

  const featured = parseFilename('/music/Artist - Song Title (feat. Singer).flac');
  assert.ok(featured.queries.some((query) => query.title === 'Song Title' && query.artist.includes('Singer')));

  const underscore = parseFilename('/music/Artist_Song Title.mp3');
  assert.ok(underscore.queries.some((query) => query.title === 'Song Title' && query.artist.includes('Artist')));
});

test('blank titles use filename queries without mutating metadata, while populated titles keep the existing single-query flow', async () => {
  const seen = [];
  const fixture = {
    providerId: 'fixture', displayName: 'Fixture', isAvailable: () => ({ available: true }),
    normalizeResult(input, trackId) { return normalizeCandidate(input, trackId, this); },
    async searchTrack(record) {
      seen.push(structuredClone(record.metadata));
      return [{ sourceId: String(seen.length), title: 'Lạc Trôi', artist: 'Sơn Tùng M-TP', duration: 240 }];
    }
  };
  const service = new MetadataMatchService({ providers: [fixture] });
  const blank = { fileId: 'blank', absolutePath: '/music/Sơn Tùng M-TP - Lạc Trôi (Official Audio).flac', durationSeconds: 240, metadata: { title: '   ' } };
  const fallback = await service.searchTrack(blank);
  assert.equal(fallback.matchBasis, 'filename');
  assert.ok(seen.some((metadata) => metadata.title === 'Lạc Trôi' && metadata.artist.includes('Sơn Tùng M-TP')));
  assert.equal(blank.metadata.title, '   ');
  assert.ok(fallback.candidates.length > 0);

  seen.length = 0;
  const populated = { fileId: 'tagged', absolutePath: '/music/ignored.flac', durationSeconds: 240, metadata: { title: 'Tagged title', artist: ['Tagged artist'] } };
  const tagged = await service.searchTrack(populated);
  assert.equal(tagged.matchBasis, 'metadata');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].title, 'Tagged title');
});
