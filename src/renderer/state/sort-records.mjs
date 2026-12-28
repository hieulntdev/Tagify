import { recordStatus } from './record-status.mjs';

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base'
});

function isEmpty(value) {
  return value == null || (typeof value === 'string' && !value.trim())
    || (Array.isArray(value) && value.every(isEmpty));
}

function textValue(value) {
  return Array.isArray(value) ? value.join('; ') : String(value);
}

export function filenameFor(record) {
  const parts = String(record?.absolutePath || '').split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function numberValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function dateValue(value) {
  const text = String(value).trim();
  if (/^\d{4}$/.test(text)) return Date.UTC(Number(text), 0, 1);
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? timestamp : null;
}

const GRID_STATUSES = {
  done: { tone: 'done', glyph: 'check', label: 'Completed' },
  error: { tone: 'error', glyph: 'issue', label: 'Error' },
  conflict: { tone: 'conflict', glyph: 'conflict', label: 'Conflict' },
  dirty: { tone: 'dirty', glyph: 'edit', label: 'Modified' },
  skip: { tone: 'ready', glyph: 'check', label: 'Skip' },
  'no-match': { tone: 'ready', glyph: 'pending', label: 'No Match Found' },
  ready: { tone: 'ready', glyph: 'pending', label: 'Ready' }
};

export function gridStatus(record, dirty) {
  return GRID_STATUSES[recordStatus(record, dirty).primary];
}

export function gridTitle(metadata) {
  return String(metadata.title ?? '').trim() || '(Untitled)';
}

export function gridTrackNumber(metadata) {
  if (!metadata.trackNumber || isEmpty(metadata.trackNumber)) return '';
  return metadata.trackTotal ? `${metadata.trackNumber}/${metadata.trackTotal}` : String(metadata.trackNumber);
}

function valueFor(record, metadata, column, dirty) {
  switch (column) {
    case 'filename': return filenameFor(record);
    case 'title': return gridTitle(metadata);
    case 'artist': return metadata.artist;
    case 'album': return metadata.album;
    case 'date': return metadata.date;
    case 'genre': return metadata.genre;
    case 'trackNumber': return gridTrackNumber(metadata);
    case 'durationSeconds': return record.durationSeconds ? Math.round(record.durationSeconds) : null;
    case 'completed': return recordStatus(record, dirty).done ? 1 : 0;
    case 'fileSize': return record.fileSize;
    case 'modifiedTime': return record.modifiedTimeNs ?? record.modifiedTime;
    case 'status': return gridStatus(record, dirty).label;
    case 'path': return record.absolutePath;
    default: return metadata[column] ?? record[column];
  }
}

function compareDefault(left, right) {
  const leftTitle = String(left.metadata.title || '').trim();
  const rightTitle = String(right.metadata.title || '').trim();
  const leftUntitled = !leftTitle;
  const rightUntitled = !rightTitle;
  if (leftUntitled !== rightUntitled) return leftUntitled ? -1 : 1;

  if (leftUntitled) {
    const leftDuration = Number(left.record.durationSeconds);
    const rightDuration = Number(right.record.durationSeconds);
    const leftValid = Number.isFinite(leftDuration) && leftDuration > 0;
    const rightValid = Number.isFinite(rightDuration) && rightDuration > 0;
    if (leftValid !== rightValid) return leftValid ? -1 : 1;
    if (leftValid && leftDuration !== rightDuration) return leftDuration - rightDuration;
  } else {
    const titleComparison = naturalCollator.compare(leftTitle, rightTitle);
    if (titleComparison) return titleComparison;
  }

  const filenameComparison = naturalCollator.compare(filenameFor(left.record), filenameFor(right.record));
  return filenameComparison || left.index - right.index;
}

function comparePresentValues(left, right, column) {
  if (['durationSeconds', 'fileSize', 'modifiedTime'].includes(column)) {
    const leftNumber = numberValue(left);
    const rightNumber = numberValue(right);
    if (leftNumber !== null && rightNumber !== null) return leftNumber - rightNumber;
  }
  if (column === 'date') {
    const leftDate = dateValue(left);
    const rightDate = dateValue(right);
    if (leftDate !== null && rightDate !== null) return leftDate - rightDate;
  }
  return naturalCollator.compare(textValue(left), textValue(right));
}

export function sortRecords(records, sort, getMetadata, getDirty = () => false) {
  if (!sort?.column || !['asc', 'desc'].includes(sort.direction)) return records.slice();
  const direction = sort.direction === 'desc' ? -1 : 1;
  return records
    .map((record, index) => {
      const metadata = getMetadata(record) || {};
      if (sort.column === 'default') return { record, index, metadata };
      const dirty = sort.column === 'status' && getDirty(record);
      return { record, index, value: valueFor(record, metadata, sort.column, dirty) };
    })
    .sort((left, right) => {
      if (sort.column === 'default') return compareDefault(left, right);
      const leftValue = left.value;
      const rightValue = right.value;
      const leftEmpty = isEmpty(leftValue);
      const rightEmpty = isEmpty(rightValue);
      if (leftEmpty || rightEmpty) {
        if (leftEmpty && rightEmpty) return left.index - right.index;
        return (leftEmpty ? -1 : 1) * direction;
      }
      const comparison = comparePresentValues(leftValue, rightValue, sort.column);
      return comparison === 0 ? left.index - right.index : comparison * direction;
    })
    .map(({ record }) => record);
}
