'use strict';

const { providerRequest } = require('./provider-http');
const { AppError, publicError } = require('../../shared/schemas');

const { userAgent: appUserAgent } = require('../application');

const { setTimeout: delay } = require('node:timers/promises');
const { similarity } = require('./musicbrainz.service');
const { parseFilename } = require('./filename-query');
const { comparable, presentText, hasCompleteMetadata, filenameMetadata, matchesTwoFields } = require('./match-fields');

const DURATION_MATCH_WINDOW = 30;

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function cleanNumber(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function artists(value) {
  if (Array.isArray(value)) return value.map(cleanString).filter(Boolean);
  const single = cleanString(value);
  return single ? [single] : [];
}

function candidateIndex(value) {
  return typeof value === 'string' && !/^\d+$/u.test(value.trim()) ? null : cleanNumber(value);
}

function normalizeCandidate(input, trackId, provider) {
  const sourceId = cleanString(input?.sourceId ?? input?.id);
  return {
    trackId,
    source: provider.displayName,
    sources: [provider.displayName],
    sourceId,
    title: cleanString(input?.title),
    artist: artists(input?.artist),
    album: cleanString(input?.album),
    albumArtist: artists(input?.albumArtist),
    duration: cleanNumber(input?.duration ?? input?.durationSeconds),
    releaseDate: cleanString(input?.releaseDate ?? input?.date) ?? (Number.isInteger(input?.year) ? String(input.year) : cleanString(input?.year)),
    trackNumber: candidateIndex(input?.trackNumber),
    trackTotal: candidateIndex(input?.trackTotal),
    discNumber: candidateIndex(input?.discNumber),
    discTotal: candidateIndex(input?.discTotal),
    genre: cleanString(input?.genre),
    genres: artists(input?.genre),
    composer: artists(input?.composer),
    comment: cleanString(input?.comment),
    artworkUrl: cleanString(input?.artworkUrl),
    releaseId: cleanString(input?.releaseId),
    musicBrainzReleaseId: cleanString(input?.musicBrainzReleaseId),
    musicBrainzRecordingId: cleanString(input?.musicBrainzRecordingId),
    musicBrainzArtistId: cleanString(input?.musicBrainzArtistId),
    providerConfidence: cleanNumber(input?.providerConfidence),
    matchScore: null,
    provenance: [{ source: provider.displayName, sourceId }]
  };
}

function calculateMatchScore(record, candidate, options = {}) {
  const metadata = record?.metadata && typeof record.metadata === 'object' ? record.metadata : {};
  const parts = [];
  const addSimilarity = (local, remote, weight) => {
    if (comparable(local) && comparable(remote)) parts.push([similarity(local, remote), weight]);
  };
  addSimilarity(metadata.title, candidate?.title, 40);
  addSimilarity(artists(metadata.artist).join(' '), artists(candidate?.artist).join(' '), 25);
  addSimilarity(metadata.album, candidate?.album, 15);
  const localDuration = cleanNumber(record?.durationSeconds);
  const remoteDuration = cleanNumber(candidate?.duration);
  if (localDuration !== null && remoteDuration !== null && localDuration > 0 && remoteDuration > 0) {
    const difference = Math.abs(localDuration - remoteDuration);
    parts.push([Math.max(0, 1 - difference / DURATION_MATCH_WINDOW), 15]);
  }
  const localTrack = cleanNumber(metadata.trackNumber);
  const remoteTrack = cleanNumber(candidate?.trackNumber);
  if (localTrack !== null && remoteTrack !== null) parts.push([localTrack === remoteTrack ? 1 : 0, 5]);
  if (!parts.length) return 0;
  let score = parts.reduce((total, [value, weight]) => total + value * weight, 0);
  if (Number.isFinite(options.fingerprintConfidence)) {
    score = score * 0.8 + Math.max(0, Math.min(1, options.fingerprintConfidence)) * 20;
  }
  return Math.round(Math.max(0, Math.min(100, score)));
}

function duplicateKey(candidate) {
  const title = comparable(candidate.title);
  const artist = comparable(artists(candidate.artist).join(' '));
  const album = comparable(candidate.album);
  if (!title || !artist) return `${candidate.source}:${candidate.sourceId || title}:${album}`;
  return `${title}|${artist}|${album}`;
}

function mergeCandidates(candidates) {
  const merged = new Map();
  for (const candidate of candidates) {
    const key = duplicateKey(candidate);
    const current = merged.get(key);
    if (!current) {
      merged.set(key, { ...candidate, sources: [...candidate.sources], provenance: [...candidate.provenance] });
      continue;
    }
    const primary = candidate.matchScore > current.matchScore ? candidate : current;
    const sources = [...new Set([...current.sources, ...candidate.sources])];
    const provenance = [...current.provenance];
    for (const item of candidate.provenance) {
      if (!provenance.some((existing) => existing.source === item.source && existing.sourceId === item.sourceId)) provenance.push(item);
    }
    merged.set(key, { ...primary, source: sources.join(', '), sources, provenance });
  }
  return [...merged.values()].sort((left, right) => right.matchScore - left.matchScore || left.source.localeCompare(right.source)).slice(0, 24);
}

class HttpMetadataProvider {
  constructor({ providerId, displayName, minInterval = 250, timeout = 12000, retries = 2, fetchImpl }) {
    this.providerId = providerId;
    this.displayName = displayName;
    this.minInterval = minInterval;
    this.timeout = timeout;
    this.retries = retries;
    this.fetchImpl = fetchImpl;
    this.lastRequest = 0;
    this.queue = Promise.resolve();
  }

  isAvailable() { return { available: true }; }
  lookupTrack() { return Promise.resolve(null); }
  normalizeResult(input, trackId) { return normalizeCandidate(input, trackId, this); }

  requestJson(url, { signal, headers = {} } = {}) {
    const task = this.queue.then(async () => {
      let lastError;
      for (let attempt = 0; attempt <= this.retries; attempt += 1) {
        const backoff = attempt ? 500 * (2 ** (attempt - 1)) : 0;
        const wait = Math.max(backoff, this.minInterval - (Date.now() - this.lastRequest));
        if (wait) await delay(wait, undefined, { signal });
        signal?.throwIfAborted();
        try {
          this.lastRequest = Date.now();
          const timeout = AbortSignal.timeout(this.timeout);
          const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
          const response = await providerRequest(this.providerId, url, { signal: combined, headers: { Accept: 'application/json', ...headers }, fetchImpl: this.fetchImpl });
          if (response.ok) return await response.json();
          const code = response.status === 429 ? 'RATE_LIMIT' : response.status >= 500 ? 'PROVIDER_UNAVAILABLE' : 'NETWORK_ERROR';
          const error = new AppError(code, `${this.displayName} returned HTTP ${response.status}.`);
          if (response.status !== 429 && response.status < 500) throw error;
          lastError = error;
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error;
          if (error instanceof AppError) throw error;
        }
      }
      if (lastError instanceof AppError) throw lastError;
      const timedOut = lastError?.name === 'TimeoutError';
      throw new AppError(timedOut ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
        timedOut ? `${this.displayName} request timed out.` : `${this.displayName} request failed.`);
    });
    this.queue = task.catch(() => {});
    return task;
  }
}

class MusicBrainzProvider {
  constructor(service) { this.service = service; this.providerId = 'musicbrainz'; this.displayName = 'MusicBrainz'; }
  isAvailable() { return { available: true }; }
  lookupTrack() { return Promise.resolve(null); }
  normalizeResult(input, trackId) { return normalizeCandidate(input, trackId, this); }
  async searchTrack(record, context) {
    const metadata = record?.metadata || {};
    if (![metadata.title, ...(metadata.artist || []), metadata.album].some(Boolean)) return [];
    const values = await this.service.search(record, {}, context);
    return values.map((item) => ({
      sourceId: item.id, title: item.title, artist: item.artist, album: item.album,
      duration: item.durationSeconds, releaseDate: item.date, releaseId: item.releaseId,
      musicBrainzRecordingId: item.id,
      artworkUrl: item.releaseId ? this.service.coverArtUrl(item.releaseId) : null
    }));
  }
}

class ITunesProvider extends HttpMetadataProvider {
  constructor(options = {}) { super({ providerId: 'itunes', displayName: 'iTunes', minInterval: 3000, ...options }); }
  async searchTrack(record, context = {}) {
    const metadata = record?.metadata || {};
    const query = [metadata.title, ...artists(metadata.artist), metadata.album].filter(Boolean).join(' ');
    if (!query) return [];
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=8`;
    const data = await this.requestJson(url, context);
    return (Array.isArray(data?.results) ? data.results : []).map((item) => ({
      sourceId: String(item.trackId || ''), title: item.trackName, artist: item.artistName,
      album: item.collectionName, duration: Number(item.trackTimeMillis) / 1000,
      releaseDate: item.releaseDate, trackNumber: item.trackNumber, trackTotal: item.trackCount,
      discNumber: item.discNumber, discTotal: item.discCount,
      genre: item.primaryGenreName, artworkUrl: item.artworkUrl100
    }));
  }
}

class DeezerProvider extends HttpMetadataProvider {
  constructor(options = {}) { super({ providerId: 'deezer', displayName: 'Deezer', minInterval: 350, ...options }); }
  async searchTrack(record, context = {}) {
    const metadata = record?.metadata || {};
    const query = [metadata.title, ...artists(metadata.artist), metadata.album].filter(Boolean).join(' ');
    if (!query) return [];
    const data = await this.requestJson(`https://api.deezer.com/search/track?q=${encodeURIComponent(query)}&limit=8`, context);
    return (Array.isArray(data?.data) ? data.data : []).map((item) => ({
      sourceId: String(item.id || ''), title: item.title, artist: item.artist?.name,
      album: item.album?.title, duration: item.duration, trackNumber: item.track_position,
      artworkUrl: item.album?.cover_xl || item.album?.cover_big
    }));
  }
}

class DiscogsProvider extends HttpMetadataProvider {
  constructor(getCredential, options = {}) {
    super({ providerId: 'discogs', displayName: 'Discogs', minInterval: 1100, ...options });
    this.getCredential = getCredential;
  }
  isAvailable(credentials) {
    return credentialAvailability(credentials, 'discogsToken', 'Discogs token is not configured.');
  }
  async searchTrack(record, context = {}) {
    const metadata = record?.metadata || {};
    const parameters = new URLSearchParams({ type: 'release', per_page: '8' });
    if (metadata.title) parameters.set('track', metadata.title);
    if (artists(metadata.artist).length) parameters.set('artist', artists(metadata.artist).join(' '));
    if (metadata.album) parameters.set('release_title', metadata.album);
    if (![...parameters.keys()].some((key) => !['type', 'per_page'].includes(key))) return [];
    context.signal?.throwIfAborted();
    const token = await this.getCredential('discogsToken');
    if (!token) return [];
    context.signal?.throwIfAborted();
    const data = await this.requestJson(`https://api.discogs.com/database/search?${parameters}`, {
      ...context, headers: { Authorization: `Discogs token=${token}`, 'User-Agent': appUserAgent }
    });
    return (Array.isArray(data?.results) ? data.results : []).map((item) => {
      const text = cleanString(item.title) || '';
      const separator = text.indexOf(' - ');
      return {
        sourceId: String(item.id || ''),
        title: null,
        artist: separator > 0 ? text.slice(0, separator) : (item.artist || null),
        album: separator > 0 ? text.slice(separator + 3) : text,
        releaseDate: item.year ? String(item.year) : null,
        genre: Array.isArray(item.genre) ? item.genre[0] : null,
        artworkUrl: item.cover_image
      };
    });
  }
}

function skippedMatch(record) {
  if (!hasCompleteMetadata(record?.metadata)) return null;
  return {
    fileId: String(record.fileId || ''), status: 'skip', reason: 'COMPLETE_METADATA',
    candidates: [], providerErrors: [], providerCount: 0, matchBasis: 'metadata', filenameFallback: null
  };
}

function credentialAvailability(credentials, key, missing) {
  if (credentials[key]) return { available: true };
  return { available: false, reason: credentials[key] === null
    ? credentials.credentialError?.message || 'The system credential store is unavailable.'
    : missing };
}

class MetadataMatchService {
  constructor({ musicBrainz, checkCredentials = () => ({}), getCredential = () => null, providers } = {}) {
    this.checkCredentials = checkCredentials;
    this.providers = providers || [
      new MusicBrainzProvider(musicBrainz),
      new ITunesProvider(),
      new DeezerProvider(),
      new DiscogsProvider(getCredential)
    ];
    this.searchCache = new Map();
    this.pendingSearches = new Map();
    this.failedSearches = new WeakMap();
  }

  async providerStatuses() {
    const credentials = await this.checkCredentials();
    const statuses = this.providers.map((provider) => ({
      providerId: provider.providerId, displayName: provider.displayName, ...provider.isAvailable(credentials)
    }));
    statuses.push({
      providerId: 'acoustid', displayName: 'AcoustID', mode: 'fingerprint',
      ...credentialAvailability(credentials, 'acoustIdApiKey', 'AcoustID API key is not configured.')
    });
    return statuses;
  }

  async searchProvider(provider, plan, signal) {
    const { title, artist, album } = plan.metadata;
    const key = JSON.stringify([provider.providerId, title || '', artists(artist).join(' '), album || '']);
    signal?.throwIfAborted();
    const cached = this.searchCache.get(key);
    if (cached && Date.now() - cached.time < 10 * 60 * 1000) return cached.value;
    const failures = signal && (this.failedSearches.get(signal) || new Map());
    if (failures) {
      this.failedSearches.set(signal, failures);
      const recent = failures.get(key);
      if (recent && Date.now() - recent.time < 10000) throw recent.error;
    }
    const pending = this.pendingSearches.get(key);
    if (pending && pending.signal === signal) return pending.request;
    const request = provider.searchTrack(plan.record, { signal });
    this.pendingSearches.set(key, { signal, request });
    try {
      const values = await request;
      signal?.throwIfAborted();
      this.searchCache.set(key, { time: Date.now(), value: values });
      if (this.searchCache.size > 300) this.searchCache.delete(this.searchCache.keys().next().value);
      return values;
    } catch (error) {
      if (failures && !signal.aborted) {
        failures.set(key, { time: Date.now(), error });
        if (failures.size > 300) failures.delete(failures.keys().next().value);
      }
      throw error;
    } finally {
      if (this.pendingSearches.get(key)?.request === request) this.pendingSearches.delete(key);
    }
  }

  async searchTrack(record, { signal, keepProviderCandidates = false } = {}) {
    const trackId = String(record?.fileId || '');
    const original = record?.metadata || {};
    signal?.throwIfAborted();
    const skipped = skippedMatch(record);
    if (skipped) return skipped;
    const metadataTitle = presentText(original.title);
    const filenameFallback = metadataTitle ? null : parseFilename(record?.absolutePath);
    const plans = metadataTitle
      ? [{ record, metadata: original }]
      : filenameFallback.queries.map((query) => {
        const metadata = filenameMetadata(original, query);
        return { record: { ...record, metadata }, metadata };
      });
    const credentials = await this.checkCredentials();
    signal?.throwIfAborted();
    const available = this.providers.filter((provider) => provider.isAvailable(credentials).available);
    const settled = await Promise.allSettled(available.map(async (provider) => {
      const raw = [];
      let successfulQuery = false;
      let lastError;
      for (const plan of plans) {
        try {
          const values = await this.searchProvider(provider, plan, signal);
          successfulQuery = true;
          raw.push(...values);
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error;
        }
      }
      if (!successfulQuery && lastError) throw lastError;
      return raw.flatMap((item) => {
        const candidate = provider.normalizeResult(item, trackId);
        if (!plans.some((plan) => matchesTwoFields(plan.metadata, candidate))) return [];
        candidate.matchScore = plans.reduce((best, plan) => Math.max(best, calculateMatchScore(plan.record, candidate)), 0);
        return [candidate];
      });
    }));
    if (signal?.aborted) throw Object.assign(new Error('Metadata matching was cancelled.'), { name: 'AbortError', code: 'ABORT_ERR' });
    const candidates = [];
    const providerErrors = [];
    settled.forEach((result, index) => {
      if (result.status === 'fulfilled') candidates.push(...result.value);
      else providerErrors.push({
        providerId: available[index].providerId,
        source: available[index].displayName,
        ...publicError(result.reason, 'PROVIDER_ERROR')
      });
    });
    return {
      fileId: trackId,
      candidates: keepProviderCandidates ? candidates : mergeCandidates(candidates),
      providerErrors,
      providerCount: available.length,
      matchBasis: filenameFallback ? 'filename' : 'metadata',
      filenameFallback: filenameFallback ? {
        filename: filenameFallback.filename,
        album: filenameFallback.album,
        composer: filenameFallback.composer,
        featuring: filenameFallback.featuring,
        version: filenameFallback.version,
        queries: filenameFallback.queries
      } : null
    };
  }
}

function classifyMatchResult(result) {
  if (result?.status === 'skip') return { jobStatus: 'skipped', matchStatus: 'skip', matchError: null };
  const candidates = Array.isArray(result?.candidates) ? result.candidates : [];
  const providerErrors = Array.isArray(result?.providerErrors) ? result.providerErrors : [];
  const providerCount = Math.max(0, Number(result?.providerCount) || 0);
  const allProvidersFailed = providerCount > 0 && providerErrors.length >= providerCount;
  const matchStatus = candidates.length ? 'matched' : allProvidersFailed ? 'failed' : 'no-match';
  const matchError = matchStatus === 'failed' ? {
    code: 'MATCH_PROVIDERS_FAILED',
    message: 'Every available metadata provider failed for this track.',
    details: providerErrors
  } : null;
  return {
    jobStatus: matchStatus === 'no-match' ? 'noMatch' : matchStatus,
    matchStatus,
    matchError
  };
}

module.exports = {
  MetadataMatchService, MusicBrainzProvider, ITunesProvider, DeezerProvider, DiscogsProvider,
  normalizeCandidate, calculateMatchScore, mergeCandidates, skippedMatch, classifyMatchResult, comparable, DURATION_MATCH_WINDOW
};
