import { sortRecords } from './sort-records.mjs';
import { canSelectTrack, recordMatchesStatusFilter } from './record-status.mjs';

export const DEFAULT_SORT = Object.freeze({ column: 'default', direction: 'asc' });
export const DEFAULT_PAGE_SIZE = 50;
export const PAGE_SIZE_OPTIONS = Object.freeze([50, 100, 200]);
const draftRevisions = new Map();

export const state = {
  records: [],
  selectedIds: new Set(),
  activeId: null,
  drafts: new Map(),
  artworkOperations: new Map(),
  lyricsById: new Map(),
  batchArtworkOperation: null,
  search: '',
  listFilter: '',
  statusFilter: 'all',
  allTracksMode: 'incomplete',
  sort: { ...DEFAULT_SORT },
  currentPage: 1,
  pageSize: DEFAULT_PAGE_SIZE,
  settings: {
    theme: 'dark', recursiveImport: true, confirmImport: true, fpcalcPath: '', enableLyricsLookup: true,
    preferSyncedLyrics: true, preserveExistingLyrics: true, exportLrcSidecar: false, requireLyricsReview: true
  },
  outputFolder: '',
  currentJob: null,
  issues: [],
  currentPreview: null,
  isSaving: false,
  selectedCandidate: null,
  matchReview: null,
  hiddenRecordIds: new Set()
};

const recordIndexes = new WeakMap();

export function getRecord(fileId) {
  const { records } = state;
  let positions = recordIndexes.get(records);
  if (!positions || positions.size !== records.length) {
    positions = new Map(records.map((record, index) => [record.fileId, index]));
    recordIndexes.set(records, positions);
  }
  const record = records[positions.get(fileId)];
  if (record?.fileId === fileId) return record;
  // The library can also be edited in place.
  const index = records.findIndex((item) => item.fileId === fileId);
  if (index < 0) return undefined;
  positions.set(fileId, index);
  return records[index];
}

export function metadataFor(fileId, record = getRecord(fileId)) {
  return { ...(record?.metadata || {}), ...(state.drafts.get(fileId) || {}) };
}

export function isDirty(fileId, record) {
  if (state.drafts.get(fileId) && Object.keys(state.drafts.get(fileId)).length) return true;
  return hasArtworkChange(fileId, record);
}

export function hasArtworkChange(fileId, record) {
  const artworkOperation = state.artworkOperations.get(fileId);
  if (!artworkOperation) return false;
  const artwork = (record ?? getRecord(fileId))?.artwork || [];
  if (artworkOperation.mode === 'remove') return artwork.length > 0;
  if (artworkOperation.mode === 'replace' && artworkOperation.imageHash) {
    const covers = artwork.filter((item) => item.type === 3 || (artwork.length === 1 && item.type == null));
    return covers.length !== 1 || covers[0].imageHash !== artworkOperation.imageHash;
  }
  return true;
}

export function setStatusFilter(filter) {
  if (state.statusFilter === filter) return false;
  state.statusFilter = filter;
  state.selectedIds.clear();
  state.activeId = null;
  state.currentPage = 1;
  return true;
}

export function saveSelection() {
  const checkedIds = [...state.selectedIds].filter((fileId) => Boolean(getRecord(fileId)));
  if (checkedIds.length) {
    return { mode: 'batch', fileIds: checkedIds, hasChanges: checkedIds.some((fileId) => isDirty(fileId)) };
  }
  if (state.activeId && getRecord(state.activeId)) {
    return { mode: 'single', fileIds: [state.activeId], hasChanges: isDirty(state.activeId) };
  }
  return { mode: 'none', fileIds: [], hasChanges: false };
}

export function setDraftField(fileId, field, value) {
  const record = getRecord(fileId);
  if (!record) return;
  const draft = { ...(state.drafts.get(fileId) || {}) };
  const originalMetadata = record.metadata && typeof record.metadata === 'object' ? record.metadata : {};
  const original = originalMetadata[field];
  const current = Object.hasOwn(draft, field) ? draft[field] : original;
  const serialized = JSON.stringify(value);
  if (JSON.stringify(current) === serialized) return false;
  if (JSON.stringify(original) === serialized) delete draft[field];
  else draft[field] = value;
  if (Object.keys(draft).length) state.drafts.set(fileId, draft);
  else state.drafts.delete(fileId);
  touchDraft(fileId);
  return true;
}

function touchDraft(fileId) {
  draftRevisions.set(fileId, (draftRevisions.get(fileId) || 0) + 1);
}

export function setDraftArtwork(fileId, operation) {
  state.artworkOperations.set(fileId, operation);
  touchDraft(fileId);
}

export function applyDraftPatch(fileId, patch) {
  return Object.entries(patch).filter(([field, value]) => setDraftField(fileId, field, value)).map(([field]) => field);
}

export function matchDraftSnapshot(fileId) {
  const record = getRecord(fileId);
  if (!record) return null;
  return {
    revision: draftRevisions.get(fileId) || 0,
    absolutePath: record.absolutePath,
    fileSize: record.fileSize,
    modifiedTimeNs: record.modifiedTimeNs
  };
}

export function applyMatchDraft(proposal, snapshot, { cancelled, saving } = {}) {
  const current = matchDraftSnapshot(proposal.fileId);
  if (cancelled) return { reason: 'CANCELLED', appliedFields: [] };
  if (!current || !snapshot) return { reason: 'TRACK_REMOVED', appliedFields: [] };
  if (saving) return { reason: 'SAVE_IN_PROGRESS', appliedFields: [] };
  if (['absolutePath', 'fileSize', 'modifiedTimeNs'].some((field) =>
    current[field] !== snapshot[field] || current[field] !== proposal[field])) {
    return { reason: 'SOURCE_CHANGED', appliedFields: [] };
  }
  if (current.revision !== snapshot.revision) return { reason: 'DRAFT_CHANGED', appliedFields: [] };
  const appliedFields = applyDraftPatch(proposal.fileId, proposal.patch);
  const { artwork } = proposal;
  if (artwork) {
    const record = getRecord(proposal.fileId);
    const currentOperation = state.artworkOperations.get(proposal.fileId);
    const sameArtwork = currentOperation?.mode === 'replace'
      ? artwork.imageHash === currentOperation.imageHash
      : currentOperation?.mode !== 'remove' && record.artwork?.length === 1 && artwork.imageHash === record.artwork[0].imageHash;
    if (!sameArtwork) {
      setDraftArtwork(proposal.fileId, { mode: 'replace', ...artwork });
      appliedFields.push('artwork');
    }
  }
  return { appliedFields };
}

export function matchesCurrentStatus(record) {
  return recordMatchesStatusFilter(record, state.statusFilter, isDirty(record.fileId, record), state.allTracksMode);
}

let orderKeys = [];
let defaultOrder = [];

function recordsInDefaultOrder() {
  const { records } = state;
  // Compare only the inputs to compareDefault. Status updates can replace a
  // record without changing its position. Always return the current objects.
  if (records.length !== orderKeys.length || !records.every((record, index) => {
    const key = orderKeys[index];
    return key.metadata.title === record.metadata?.title && key.durationSeconds === record.durationSeconds
      && key.absolutePath === record.absolutePath;
  })) {
    orderKeys = records.map((record, index) => ({
      index, metadata: { title: record.metadata?.title },
      durationSeconds: record.durationSeconds, absolutePath: record.absolutePath
    }));
    defaultOrder = sortRecords(orderKeys, DEFAULT_SORT, (key) => key.metadata);
  }
  return defaultOrder.map(({ index }) => records[index]);
}

export function filteredRecords() {
  const queries = [state.search, state.listFilter].map((value) => value.trim().toLocaleLowerCase()).filter(Boolean);
  // Draft titles must not move checked tracks between pages during Auto Apply.
  return recordsInDefaultOrder().filter((record) => {
    if (!matchesCurrentStatus(record)) return false;
    if (!queries.length) return true;
    const metadata = metadataFor(record.fileId, record);
    const values = [metadata.title, metadata.artist, metadata.album, metadata.genre, record.absolutePath].flat()
      .map((value) => String(value ?? '').toLocaleLowerCase());
    return queries.every((query) => values.some((value) => value.includes(query)));
  });
}

export function paginationFor(records = filteredRecords()) {
  const itemCount = records.length;
  const pageSize = PAGE_SIZE_OPTIONS.includes(Number(state.pageSize)) ? Number(state.pageSize) : DEFAULT_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(itemCount / pageSize));
  const currentPage = Math.min(totalPages, Math.max(1, Number.parseInt(state.currentPage, 10) || 1));
  state.pageSize = pageSize;
  state.currentPage = currentPage;
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = Math.min(itemCount, startIndex + pageSize);
  return { itemCount, pageSize, totalPages, currentPage, startIndex, endIndex };
}

export function pagedRecords(records = filteredRecords()) {
  const page = paginationFor(records);
  const rows = records.slice(page.startIndex, page.endIndex);
  if (state.sort.column === 'default') return { records: rows, page };
  return {
    records: sortRecords(rows, state.sort, (record) => metadataFor(record.fileId, record), (record) => isDirty(record.fileId, record)),
    page
  };
}

export function replaceRecord(record, clearDraft = true, reveal = true) {
  if (reveal) state.hiddenRecordIds.delete(record.fileId);
  if (state.hiddenRecordIds.has(record.fileId)) return;
  if (!canSelectTrack(record)) state.selectedIds.delete(record.fileId);
  const index = state.records.findIndex((item) => item.fileId === record.fileId);
  if (index >= 0) state.records.splice(index, 1, record);
  else state.records.push(record);
  if (clearDraft) {
    touchDraft(record.fileId);
    state.drafts.delete(record.fileId);
    state.artworkOperations.delete(record.fileId);
    state.lyricsById.delete(record.fileId);
  }
}
