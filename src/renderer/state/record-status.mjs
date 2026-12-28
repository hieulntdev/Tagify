const ERROR_TOKENS = new Set(['error', 'failed', 'failure']);
const CONFLICT_TOKENS = new Set(['conflict']);

export function normalizeStatusToken(value) {
  if (typeof value !== 'string') return '';
  const token = value.trim().toLocaleLowerCase().replace(/[\s_]+/g, '-');
  if (token === 'errors') return 'error';
  if (token === 'conflicts') return 'conflict';
  if (token === 'nomatch') return 'no-match';
  return token;
}

function statusObject(record) {
  return record?.status && typeof record.status === 'object' && !Array.isArray(record.status)
    ? record.status
    : {};
}

function hasValue(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return value !== null && value !== undefined && value !== false && value !== '';
}

export function recordStatus(record, dirty = false) {
  const status = statusObject(record);
  const processingStatus = normalizeStatusToken(
    typeof record?.status === 'string'
      ? record.status
      : status.processingStatus ?? status.processing ?? status.state ?? status.value ?? status.status
  );
  const matchStatus = normalizeStatusToken(record?.matchStatus ?? status.matchStatus ?? status.match?.status);
  const reviewStatus = normalizeStatusToken(record?.reviewStatus ?? status.reviewStatus ?? status.review?.status);
  const matchError = status.matchError?.code === 'MATCH_PROVIDER_PARTIAL_FAILURE' ? null : status.matchError;
  const error = [status.readError, status.saveError, matchError, status.error, status.errors, status.failed, record?.error]
    .some(hasValue)
    || ERROR_TOKENS.has(processingStatus)
    || ERROR_TOKENS.has(matchStatus);
  const conflict = Boolean(status.conflict || status.conflicts || record?.conflict)
    || CONFLICT_TOKENS.has(processingStatus)
    || CONFLICT_TOKENS.has(matchStatus);
  const done = (Boolean(status.done || record?.done) || processingStatus === 'done')
    && status.saved === true
    && status.outputVerified === true
    && matchStatus === 'matched'
    && reviewStatus === 'reviewed';

  let primary = 'ready';
  if (done) primary = 'done';
  else if (error) primary = 'error';
  else if (conflict) primary = 'conflict';
  else if (dirty) primary = 'dirty';
  else if (matchStatus === 'skip') primary = 'skip';
  else if (matchStatus === 'no-match') primary = 'no-match';

  return {
    primary,
    processingStatus,
    matchStatus,
    skipped: matchStatus === 'skip',
    reviewStatus,
    dirty: Boolean(dirty),
    error,
    conflict,
    done
  };
}

export function canSelectTrack(record) {
  return !recordStatus(record).skipped;
}

export function matchesAllTracks(status, mode) {
  if (mode === 'imported') return true;
  if (mode === 'no-match') return status.primary === 'no-match';
  return !status.done;
}

export function recordMatchesStatusFilter(record, filter, dirty = false, allTracksMode) {
  const normalizedFilter = normalizeStatusToken(filter);
  const status = recordStatus(record, dirty);
  if (!normalizedFilter || normalizedFilter === 'all') return matchesAllTracks(status, allTracksMode);
  if (['done', 'dirty', 'skip', 'error', 'conflict', 'no-match', 'ready'].includes(normalizedFilter)) {
    return status.primary === normalizedFilter;
  }
  return normalizedFilter === status.processingStatus
    || normalizedFilter === status.matchStatus
    || normalizedFilter === status.reviewStatus;
}

