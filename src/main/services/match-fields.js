'use strict';

const PLACEHOLDER = /^(?:unknown|n\s*\/?\s*a|\(?empty\)?|none|null|undefined|not available|[-–—]+)$/iu;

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

function comparable(value) {
  return String(value || '').toLocaleLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
}

function textMatches(left, right) {
  const a = comparable(presentText(left));
  const b = comparable(presentText(right));
  if (!a || !b) return false;
  if (a === b) return true;
  // Preserve distinctions between two accented spellings. Only fold when one side is unaccented.
  const fold = (value) => value.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gu, 'd');
  const plainA = fold(a);
  const plainB = fold(b);
  return (a === plainA || b === plainB) && plainA === plainB;
}

function yearOf(metadata) {
  const date = String(metadata?.date || metadata?.releaseDate || metadata?.year || '').trim();
  const normalized = date.replace(/[-/](\d{1,2})(?=[-/T]|$)/gu, (_, part) => '-' + part.padStart(2, '0'));
  return releaseDate(normalized)?.value.slice(0, 4);
}

function hasCompleteMetadata(metadata) {
  return Boolean(comparable(presentText(metadata?.title)) && presentList(metadata?.artist).some(comparable) &&
    comparable(presentText(metadata?.album)) && yearOf(metadata));
}

function filenameMetadata(original, query) {
  const metadata = { ...original, ...query };
  if (presentList(original?.artist).length) metadata.artist = original.artist;
  if (presentText(original?.album)) metadata.album = original.album;
  return metadata;
}

function trackNumber(value) {
  const number = String(value ?? '').trim().match(/^(\d+)(?:\/\d+)?$/u);
  return number ? Number(number[1]) : 0;
}

function matchesTwoFields(local, candidate) {
  const equal = (left, right) => Boolean(left && left === right);
  const artist = (value) => presentList(value).join(' ');
  const genres = presentList(candidate.genres ?? candidate.genre);
  const matches = [
    textMatches(local.title, candidate.title),
    textMatches(artist(local.artist), artist(candidate.artist)),
    textMatches(local.album, candidate.album),
    equal(yearOf(local), yearOf(candidate)),
    presentList(local.genre).some((genre) => genres.some((other) => textMatches(genre, other))),
    equal(trackNumber(local.trackNumber), trackNumber(candidate.trackNumber))
  ];
  return matches.filter(Boolean).length >= 2;
}

module.exports = { comparable, textMatches, presentText, presentList, releaseDate, hasCompleteMetadata, filenameMetadata, matchesTwoFields };
