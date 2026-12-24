'use strict';

const { WRITABLE_FIELDS } = require('../../shared/constants');
const { metadataPatch } = require('../../shared/schemas');
const { parseFilename, VERSION_PATTERN } = require('./filename-query');
const { comparable, DURATION_MATCH_WINDOW } = require('./metadata-match.service');

const ARRAY_FIELDS = new Set(['artist', 'albumArtist', 'genre', 'composer']);
const NUMBER_FIELDS = new Set(['trackNumber', 'trackTotal', 'discNumber', 'discTotal']);
const ID_FIELDS = new Set(['musicBrainzRecordingId', 'musicBrainzReleaseId', 'musicBrainzArtistId']);
const PLACEHOLDER = /^(?:unknown|n\s*\/?\s*a|\(?empty\)?|none|null|undefined|not available|[-–—]+)$/iu;
const MUSICBRAINZ_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const OTHER_EDITION = /\b(?:version|edition|re-record(?:ed|ing)|sped up|slowed|mono|stereo|deluxe)\b/iu;

function presentText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && !PLACEHOLDER.test(text) && !text.includes('\0') ? text : '';
}

function presentList(value) {
  return [...new Set((Array.isArray(value) ? value : [value]).map(presentText).filter(Boolean))];
}

function releaseDate(value) {
  // Keep the release's calendar date, including its precision. Missing month/day
  // compare as January/the first rather than as an inferred end of the period.
  const match = presentText(value).match(/^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?)?)?$/u);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = match;
  const [y, m, d] = [Number(year), Number(month ?? 1), Number(day ?? 1)];
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!y || m < 1 || m > 12 || d < 1 || d > monthDays[m - 1] || Number(hour) > 23 ||
      Number(minute) > 59 || Number(second) > 59 || Number(offsetHour) > 23 || Number(offsetMinute) > 59) return null;
  return { value: [year, month, day].filter(Boolean).join('-'), order: y * 10000 + m * 100 + d };
}

function candidatePatch(candidate, date) {
  const input = {
    ...candidate,
    date: date?.value,
    genre: candidate.genres ?? candidate.genre,
    musicBrainzReleaseId: candidate.musicBrainzReleaseId ??
      (MUSICBRAINZ_ID.test(candidate.musicBrainzRecordingId || '') ? candidate.releaseId : null)
  };
  const patch = {};
  for (const field of WRITABLE_FIELDS) {
    if (field === 'lyrics' || field === 'syncedLyrics') continue;
    let value = input[field];
    if (ARRAY_FIELDS.has(field)) value = presentList(value).filter((text) => text.length <= 1000);
    else if (NUMBER_FIELDS.has(field)) {
      const text = typeof value === 'number' ? String(value) : presentText(value);
      value = /^\d+$/u.test(text) && Number(text) > 0 && Number(text) <= 65535 ? String(Number(text)) : '';
    } else value = presentText(value);
    if (!value.length || (ID_FIELDS.has(field) && !MUSICBRAINZ_ID.test(value))) continue;
    try {
      Object.assign(patch, metadataPatch({ [field]: value }));
    } catch (error) {
      if (error.code !== 'INVALID_REQUEST') throw error;
    }
  }
  return patch;
}

function editionMarkers(title, album, filenameVersion) {
  const markers = [];
  for (const text of [title, album].map(presentText)) {
    const subtitles = [...text.matchAll(/\(([^)]+)\)|\[([^\]]+)\]/gu)].map((match) => match[1] ?? match[2]);
    const [, ...suffixes] = text.split(/\s+[-–—:]\s+/u);
    const suffix = text.match(/\b((?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|(?:acoustic|live|instrumental|demo|karaoke|deluxe)\s+(?:version|edition)|radio edit|extended mix)$/iu);
    markers.push(...[...subtitles, ...suffixes].filter((part) => VERSION_PATTERN.test(part) || OTHER_EDITION.test(part)));
    if (suffix) markers.push(suffix[1]);
  }
  const liveAlbum = presentText(album).match(/^live\b(?:$|\s+(?:at|in|on|from)\s+.+)/iu);
  if (liveAlbum) markers.push(liveAlbum[0]);
  if (filenameVersion) markers.push(filenameVersion);
  const normalized = [...new Set(markers.map((marker) => comparable(marker).replace(/\s+(?:version|edition)$/u, '')))];
  // A detailed qualifier already contains its generic form (Live / Live at Wembley).
  return normalized.filter((marker) => !normalized.some((other) => other !== marker && other.startsWith(marker + ' '))).sort().join('|');
}

function sameRecording(record, result, candidate, patch, filenameVersion) {
  if (result.fileId !== record.fileId || candidate.trackId !== record.fileId || !patch.title || !patch.artist) return false;
  const remote = Number(candidate.duration);
  const local = Number(record.durationSeconds);
  if (remote > 0 && local > 0 && Math.abs(remote - local) >= DURATION_MATCH_WINDOW) return false;
  const trackEdition = editionMarkers(record.metadata?.title, record.metadata?.album, filenameVersion);
  const candidateEdition = editionMarkers(patch.title, patch.album);
  if (trackEdition !== candidateEdition) return false;
  const queries = result.matchBasis === 'filename' ? result.filenameFallback?.queries || [] : [record.metadata || {}];
  return queries.some((query) => {
    const title = comparable(presentText(query.title));
    if (!title || title !== comparable(patch.title)) return false;
    const artist = comparable(presentList(query.artist).join(' '));
    if (artist) return artist === comparable(patch.artist.join(' '));
    const album = comparable(presentText(query.album));
    return Boolean(album && album === comparable(patch.album));
  });
}

function sortRanked(left, right) {
  return right.fieldCount - left.fieldCount || right.dateOrder - left.dateOrder ||
    right.matchScore - left.matchScore || (left.stableKey < right.stableKey ? -1 : Number(left.stableKey > right.stableKey));
}

function selectionReason(winner, runnerUp) {
  if (!runnerUp) return 'Only eligible candidate';
  if (winner.fieldCount !== runnerUp.fieldCount) return 'Highest valid field count';
  if (runnerUp.artworkUrl) return 'Ranked first on field count, release date, Match Score and stable candidate order';
  if (winner.dateOrder !== runnerUp.dateOrder) return 'Tied field count, latest release date';
  if (winner.matchScore !== runnerUp.matchScore) return 'Tied field count and release date, highest Match Score';
  return 'Tied field count, release date and Match Score, stable candidate order';
}

async function selectBestMatch(record, result, { coverUrl, stageArtwork, signal } = {}) {
  const ranked = [];
  const seen = new Set();
  const filenameVersion = parseFilename(record.absolutePath).version;
  for (const candidate of result.candidates) {
    const date = releaseDate(candidate.releaseDate ?? candidate.date);
    const patch = candidatePatch(candidate, date);
    if (!sameRecording(record, result, candidate, patch, filenameVersion)) continue;
    const url = candidate.releaseId && coverUrl?.(candidate.releaseId);
    const artworkUrl = stageArtwork && url && url === candidate.artworkUrl ? url : null;
    const fieldCount = Object.keys(patch).filter((field) => !ID_FIELDS.has(field)).length + Number(Boolean(artworkUrl));
    const matchScore = Number.isFinite(candidate.matchScore) ? candidate.matchScore : 0;
    const stableKey = JSON.stringify([candidate.sourceId, candidate.source, patch, artworkUrl, matchScore]);
    if (seen.has(stableKey)) continue;
    seen.add(stableKey);
    ranked.push({ candidate, patch, fieldCount, releaseDate: date?.value ?? null, dateOrder: date?.order ?? 0, matchScore, artworkUrl, stableKey });
  }
  const artworkErrors = [];
  ranked.sort(sortRanked);
  while (ranked.length) {
    signal?.throwIfAborted();
    const winner = ranked[0];
    let artwork = null;
    if (winner.artworkUrl) {
      try {
        artwork = await stageArtwork(winner.artworkUrl, signal);
      } catch (error) {
        signal?.throwIfAborted();
        artworkErrors.push({ source: winner.candidate.source, code: error.code || 'ARTWORK_STAGE_FAILED', message: error.message });
      }
      if (!artwork) {
        const failedUrl = winner.artworkUrl;
        for (const entry of ranked.filter((item) => item.artworkUrl === failedUrl)) {
          entry.artworkUrl = null;
          entry.fieldCount -= 1;
        }
        ranked.sort(sortRanked);
        continue;
      }
    }
    return {
      patch: winner.patch,
      artwork,
      artworkErrors,
      selection: {
        provider: winner.candidate.source,
        candidateId: winner.candidate.sourceId,
        title: winner.patch.title,
        artist: winner.patch.artist,
        album: winner.patch.album || null,
        fieldCount: winner.fieldCount,
        releaseDate: winner.releaseDate,
        matchScore: winner.matchScore,
        reason: selectionReason(winner, ranked[1])
      }
    };
  }
  return null;
}

module.exports = { selectBestMatch, releaseDate };
