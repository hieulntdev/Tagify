import { DEFAULT_PAGE_SIZE, DEFAULT_SORT, applyDraftPatch, applyMatchDraft, state, getRecord, hasArtworkChange, isDirty, matchDraftSnapshot, matchesCurrentStatus, metadataFor, pagedRecords, paginationFor, replaceRecord, saveSelection, setDraftArtwork, setDraftField, setStatusFilter } from '../state/app-state.js';
import { canSelectTrack, matchesAllTracks, recordStatus } from '../state/record-status.mjs';
import { MusicTable, trackStatusBadge } from './music-table.js';
import { icon } from './icons.js';
import { filenameFor } from '../state/sort-records.mjs';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
for (const placeholder of $$('[data-icon]')) placeholder.append(icon(placeholder.dataset.icon));
await window.musicApp.ready;
const table = new MusicTable($('#tableViewport'), $('#tableBody'), selectionChanged, activateTrack, revealTrack);
let application;
let settingsError;
let selectedMatch = null;
let currentRenamePreview = null;
let renamePreviewVersion = 0;
let artworkPending = false;
let outputPickerPending = false;
const metadataReads = new WeakSet();
let inspectedArtwork;
let previewAction = null;
let logRows = 0;
let logScrollFrame = null;
let issuesRenderFrame = null;
const reportedJobErrors = new Set();
const reportedJobOutputs = new Set();
const reportedJobCompletions = new Set();
const reportedProviderErrors = new Set();
const reportedLyricsResults = new Set();
const queuedLyricsIds = new Set();
const lyricsRequests = new Map();
const jobStarts = new Set();
const activeJobs = new Map();
const cancellingJobs = new Set();
const MAX_AUTO_MATCH_TRACKS = 50;
const MAX_BATCH_SAVE_TRACKS = 50;
const MAX_LOG_ROWS = 1100;
const MAX_ISSUES = 500;
let matchSort = { column: 'matchScore', direction: 'desc' };
let previewPending = false;
let matchStarting = false;
let matchApplying = false;
let autoMatchBatch = null;
let controlsLocked = false;
let importPending = false;
let scanId = 0;
let previewJobId = null;
let previewItemStatuses = new Map();
let lyricsReviewMode = false;
let lyricsReviewActiveId = null;
const lyricsReviewSelections = new Map();

function unwrap(response) {
  if (response?.ok) return response.result;
  const error = new Error(response?.error?.message || 'The operation could not be completed.');
  error.code = response?.error?.code || 'INTERNAL_ERROR';
  error.details = response?.error?.details;
  throw error;
}

function toast(message, type = '') {
  const item = document.createElement('div'); item.className = `toast ${type}`;
  item.append(icon(type === 'success' ? 'check' : type === 'error' ? 'issue' : 'info'), message);
  const region = $('#toastRegion');
  const host = $$('dialog[open]').at(-1) || document.body;
  if (region.parentElement !== host) {
    host.append(region);
    if (host instanceof HTMLDialogElement) {
      host.addEventListener('close', () => {
        if (region.parentElement === host) document.body.append(region);
      }, { once: true });
    }
  }
  region.append(item); setTimeout(() => item.remove(), 4500);
}

function timestamp() { return new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date()); }

function log(message, type = '') {
  const viewport = $('#logViewport');
  if (logRows === 0) viewport.replaceChildren();
  const row = document.createElement('p');
  const time = document.createElement('span'); time.className = 'muted'; time.textContent = `[${timestamp()}] `;
  const text = document.createElement('span'); text.textContent = message; if (type === 'error') text.style.color = 'var(--status-danger)';
  row.append(time, text); viewport.append(row); logRows += 1;
  while (viewport.children.length > MAX_LOG_ROWS) viewport.firstChild.remove();
  if (logScrollFrame === null) logScrollFrame = requestAnimationFrame(() => {
    logScrollFrame = null;
    viewport.scrollTop = viewport.scrollHeight;
  });
}

function issue(message, code = 'ERROR', deferRender = false) {
  state.issues.push({ message, code }); if (state.issues.length > MAX_ISSUES) state.issues.shift();
  if (!deferRender) renderIssues();
  else if (issuesRenderFrame === null) issuesRenderFrame = requestAnimationFrame(() => {
    issuesRenderFrame = null;
    renderIssues();
  });
  log(`${code}: ${message}`, 'error');
}

function renderOutputFolder() {
  const selected = state.outputFolder || '';
  for (const pathLabel of $$('.folder-path')) {
    pathLabel.textContent = selected || 'Choose output folder';
    pathLabel.title = selected;
    pathLabel.classList.toggle('selected', Boolean(selected));
  }
  if (selected) $('#outputFolderError').hidden = true;
}

function requireOutputFolder() {
  if (state.outputFolder) return true;
  renderOutputFolder();
  $('#outputFolderError').hidden = false;
  const message = 'Choose an Output Folder before previewing or saving.';
  issue(message, 'OUTPUT_NOT_SELECTED');
  toast(message, 'error');
  return false;
}

async function chooseOutputFolder() {
  const button = $('#outputFolderButton');
  if (button.disabled) return;
  outputPickerPending = true;
  renderSummary();
  const result = await guarded(async () => unwrap(await window.musicApp.output.pickFolder()));
  outputPickerPending = false;
  renderSummary();
  if (!result || result.canceled) return;
  state.outputFolder = result.path;
  state.currentPreview = null; resetRenamePreview();
  if ($('#previewDialog').open) $('#previewDialog').close();
  renderOutputFolder();
  log('Output Folder selected.');
  if (!reportRecovery(result.recovery)) toast('Output Folder selected.', 'success');
}

function reportRecovery(recovery, startup = false) {
  if (!recovery) return false;
  const { pending, unavailable, partial, unresolved, completed, aborted, auditFailed, auditUnknown } = recovery;
  const messages = [];
  if (unavailable) messages.push('Output recovery is unavailable or busy. Select the folder again later.');
  if (pending) messages.push(`${pending} interrupted Output operation(s) need review. Select the original Output Folder to check the copies.`);
  if (partial) messages.push(`${partial} partially published operation(s). Existing copies were kept. Check Output before retrying.`);
  if (unresolved) messages.push(`${unresolved} operation(s) could not be verified. Check Output before retrying.`);
  if (auditFailed) messages.push(`${auditFailed} verified operation(s) had an audit log failure.`);
  if (auditUnknown) messages.push(`${auditUnknown} verified operation(s) have an unknown audit status.`);
  if (completed || aborted) log(`Output recovery verified ${completed} completed and ${aborted} unpublished operation(s).`);
  if (messages.length) {
    const message = messages.join(' ');
    issue(message, startup ? 'RECOVERY_PENDING' : 'RECOVERY_REVIEW');
    toast(message, 'error');
  } else if (completed || aborted) {
    toast('Output recovery completed.', 'success');
  }
  return messages.length > 0 || Boolean(completed || aborted);
}

function renderIssues() {
  $('#issueBadge').textContent = `(${state.issues.length})`;
  $('#activityLabel').textContent = state.issues.length ? `Activity · ${state.issues.length}` : 'Activity';
  const list = $('#issueList'); list.replaceChildren();
  if (!state.issues.length) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'No issues.'; list.append(p); return; }
  for (const entry of state.issues) { const p = document.createElement('p'); p.textContent = `${entry.code}: ${entry.message}`; list.append(p); }
}

async function guarded(action, pendingMessage) {
  try { if (pendingMessage) log(pendingMessage); return await action(); }
  catch (error) { issue(error.message, error.code); toast(error.message, 'error'); return null; }
}

function renderSummary(editedFileId) {
  const counts = { done: 0, dirty: 0, skip: 0, conflict: 0, error: 0, 'no-match': 0, ready: 0 };
  let allCount = 0;
  let draftCount = 0;
  for (const record of state.records) {
    const status = recordStatus(record, isDirty(record.fileId, record));
    counts[status.primary]++;
    if (status.dirty) draftCount++;
    if (matchesAllTracks(status, state.allTracksMode)) allCount++;
  }
  const emptyLibrary = state.records.length === 0;
  $('.library-panel').classList.toggle('empty-library', emptyLibrary);
  $('#libraryEmpty').classList.toggle('no-imports', emptyLibrary);
  const unmatchedOnly = state.statusFilter === 'all' && state.allTracksMode === 'no-match';
  $('#libraryEmptyTitle').textContent = controlsLocked ? 'Importing tracks…' : emptyLibrary ? 'No tracks imported' : 'No matching tracks';
  $('#libraryEmptyHint').textContent = controlsLocked ? 'Scan progress appears in Activity.' : emptyLibrary
    ? 'Import audio files or a folder to get started.' : unmatchedOnly
      ? 'Check Show all imported tracks to include other statuses.' : 'Try another search or reset the filters.';
  $('#emptyImportActions').hidden = !emptyLibrary || controlsLocked;
  $('#resetFilters').hidden = emptyLibrary || controlsLocked;
  $('#showImportedOption').hidden = state.statusFilter !== 'all' || state.allTracksMode === 'incomplete';
  $('#showImportedTracks').checked = state.allTracksMode === 'imported';
  $('#allCount').textContent = allCount.toLocaleString();
  $('#dirtyCount').textContent = counts.dirty.toLocaleString();
  $('#librarySkippedCount').textContent = counts.skip.toLocaleString();
  $('#conflictCount').textContent = counts.conflict.toLocaleString();
  $('#errorCount').textContent = counts.error.toLocaleString();
  $('#doneCount').textContent = counts.done.toLocaleString();
  $('#batchSelection').textContent = `${state.selectedIds.size} track${state.selectedIds.size === 1 ? '' : 's'} selected`;
  $('#librarySelection').textContent = `${state.selectedIds.size.toLocaleString()} checked`;
  $('#batchButton').disabled = state.selectedIds.size < 2; $('#matchButton').disabled = state.selectedIds.size < 1;
  const currentPage = pagedRecords();
  const active = currentPage.records.find((record) => record.fileId === state.activeId);
  if (!active) state.activeId = null;
  const saveTargets = saveSelection();
  const saveUnavailable = controlsLocked || previewPending || state.isSaving || artworkPending || outputPickerPending;
  const artworkUnavailable = artworkPending || previewPending || state.isSaving;
  $('#artworkButton').disabled = artworkUnavailable || (!state.activeId && state.selectedIds.size < 2);
  $('#replaceArtwork').disabled = artworkUnavailable;
  $('#batchArtworkReplace').disabled = artworkUnavailable;
  $('#batchArtworkRemove').disabled = artworkUnavailable;
  $('#removeArtwork').disabled = artworkUnavailable || !state.activeId
    || (!getRecord(state.activeId)?.artwork?.length && state.artworkOperations.get(state.activeId)?.mode !== 'replace');
  for (const picker of $$('#outputFolderButton, [data-output-picker]')) {
    picker.disabled = outputPickerPending || previewPending || state.isSaving;
  }
  $('#deselectButton').disabled = !state.selectedIds.size;
  $('#selectionArtworkLabel').textContent = state.selectedIds.size > 1 ? 'Batch artwork…' : 'Replace artwork…';
  $('#clearButton').disabled = controlsLocked || previewPending || state.isSaving;
  // A save completion clears the saved track's draft. Keep its inputs locked until then.
  $('#metadataForm').inert = state.isSaving || previewPending;
  $('#saveButton').disabled = saveUnavailable || !saveTargets.hasChanges;
  $('#previewBatch').disabled = saveUnavailable || state.selectedIds.size < 2; $('#renameButton').disabled = state.selectedIds.size < 1;
  const visiblePage = currentPage.records.filter(canSelectTrack);
  const selectedVisible = visiblePage.filter((record) => state.selectedIds.has(record.fileId)).length;
  $('#selectAll').checked = visiblePage.length > 0 && selectedVisible === visiblePage.length;
  $('#selectAll').indeterminate = selectedVisible > 0 && selectedVisible < visiblePage.length;
  $('#selectAll').ariaLabel = selectedVisible ? 'Deselect tracks on this page' : 'Select all tracks on this page';
  $('#selectAll').title = $('#selectAll').ariaLabel;
  $('#selectAll').disabled = !visiblePage.length;
  $('#trackCount').textContent = `${state.records.length.toLocaleString()} imported`;
  $('#draftCount').textContent = `${draftCount.toLocaleString()} ${draftCount === 1 ? 'draft' : 'drafts'}`;
  syncCommands();
  renderPagination(currentPage.page);
  renderInspector(active);
  table.render(currentPage, editedFileId);
}

function renderPagination(page) {
  const first = page.itemCount ? page.startIndex + 1 : 0;
  $('#paginationSummary').textContent = page.itemCount
    ? `${first.toLocaleString()}–${page.endIndex.toLocaleString()} of ${page.itemCount.toLocaleString()}`
    : '0 tracks';
  $('#paginationPage').textContent = `${page.currentPage} / ${page.totalPages}`;
  $('#pageSize').value = String(page.pageSize);
  $('#firstPage').disabled = page.currentPage <= 1;
  $('#previousPage').disabled = page.currentPage <= 1;
  $('#nextPage').disabled = page.currentPage >= page.totalPages;
  $('#lastPage').disabled = page.currentPage >= page.totalPages;
}

function goToPage(page) {
  state.currentPage = page;
  table.viewport.scrollTop = 0;
  renderSummary();
}

function setAllTracksMode(mode) {
  if (state.allTracksMode === mode) return;
  state.allTracksMode = mode;
  if (state.statusFilter !== 'all') {
    renderSummary();
    return;
  }
  if (mode === 'no-match') {
    for (const record of state.records) {
      if (!matchesCurrentStatus(record)) removeHiddenSelection(record.fileId);
    }
  }
  table.resetSelectionAnchor();
  goToPage(1);
}

function removeHiddenSelection(fileId) {
  state.selectedIds.delete(fileId);
  if (state.activeId === fileId) state.activeId = null;
}

function selectionChanged() { renderSummary(); }

function revealTrack(fileId) {
  if (fileId) return guarded(async () => unwrap(await window.musicApp.system.openPath(fileId)));
}

function arrayValue(value) { return Array.isArray(value) ? value.join('; ') : String(value || ''); }
function fromField(field, value) { return ['artist', 'albumArtist', 'genre', 'composer'].includes(field) ? value.split(';').map((item) => item.trim()).filter(Boolean) : value; }

function artworkMarkup(target, artwork, staged) {
  target.replaceChildren();
  const url = staged?.mode === 'remove' ? '' : staged?.previewDataUrl || artwork?.previewDataUrl;
  if (url) { const img = document.createElement('img'); img.src = url; img.alt = 'Embedded album artwork'; target.append(img); }
  else {
    target.append(icon('artwork'));
    if (target.id === 'largeArtwork') target.append(staged?.mode === 'remove' ? 'Artwork removal staged' : 'No artwork');
  }
}

function releasePreviews(artwork) {
  for (const item of artwork || []) delete item.previewDataUrl;
}

function renderInspector(record) {
  $('.inspector-bar').hidden = !record;
  if (!record) {
    releasePreviews(inspectedArtwork);
    inspectedArtwork = null;
    $('#artworkPreview').replaceChildren();
    $('#largeArtwork').replaceChildren();
    setInspectorExpanded(false);
    return;
  }
  const filename = $('#inspectorFilename');
  filename.textContent = filenameFor(record);
  filename.title = filename.textContent;
  const metadata = metadataFor(record.fileId);
  const title = $('#inspectorTitle');
  title.textContent = metadata.title || filenameFor(record) || 'Untitled track';
  title.title = title.textContent;
  const details = $('#inspectorArtistAlbum');
  details.textContent = [arrayValue(metadata.artist), metadata.album].filter(Boolean).join(' · ');
  details.title = details.textContent;
  details.hidden = !details.textContent;
  $('#inspectorStatus').replaceChildren(trackStatusBadge(record));
}

function fillEditor(record) {
  if (inspectedArtwork !== record.artwork) {
    releasePreviews(inspectedArtwork);
    inspectedArtwork = record.artwork;
  }
  const metadata = metadataFor(record.fileId);
  for (const input of $$('#metadataForm [name]')) {
    const field = input.dataset.mirror || input.name.replace(/_copy$/, '');
    const value = arrayValue(metadata[field]);
    if (input.value !== value) input.value = value;
  }
  const op = state.artworkOperations.get(record.fileId);
  artworkMarkup($('#artworkPreview'), record.artwork?.[0], op);
  artworkMarkup($('#largeArtwork'), record.artwork?.[0], op);
  const art = record.artwork?.[0];
  $('#artworkDetails').textContent = op?.mode === 'replace' ? `${op.mime}, ${formatBytes(op.bytesSize)} (pending)` : op?.mode === 'remove' ? 'Removal pending.' : art ? `${art.mime}, ${formatBytes(art.bytesSize)}${art.dimensions?.[0] ? `, ${art.dimensions[0]}×${art.dimensions[1]}` : ''}` : 'No embedded artwork.';
  const fields = [
    ['Format', record.format], ['Codec', record.codec], ['Sample rate', record.sampleRate ? `${record.sampleRate / 1000} kHz` : 'Unknown'],
    ['Bit depth', record.bitDepth ? `${record.bitDepth}-bit` : 'Unknown'], ['Bit rate', record.bitRate ? `${Math.round(record.bitRate / 1000)} kbps` : 'Unknown'],
    ['Channels', record.channels || 'Unknown'], ['Duration', duration(record.durationSeconds)], ['File size', formatBytes(record.fileSize)], ['File path', record.absolutePath],
    ['Write support', record.capabilities?.writeTags ? 'Writable' : record.capabilities?.readOnlyReason || 'Read only']
  ];
  const list = $('#technicalList'); list.replaceChildren();
  for (const [name, value] of fields) { const dt = document.createElement('dt'); dt.textContent = name; const dd = document.createElement('dd'); dd.textContent = String(value ?? 'Unknown'); list.append(dt, dd); }
  $('#technicalLine').textContent = [record.format, record.sampleRate && `${record.sampleRate / 1000} kHz`, duration(record.durationSeconds)].filter(Boolean).join(' · ');
  $('#fileLine').textContent = filenameFor(record);
  $('#fileLine').title = record.absolutePath;
  $('#readOnlyNotice').hidden = record.capabilities?.writeTags !== false;
  $('#readOnlyNotice').textContent = record.capabilities?.readOnlyReason || 'This format supports inspection only.';
  renderLyrics(record);
  renderSummary();
}

async function activateTrack(fileId) {
  const existing = getRecord(fileId);
  if (!existing) return;
  const changed = state.activeId !== fileId;
  state.activeId = fileId;
  setInspectorExpanded(true);
  fillEditor(existing);
  const currentLyrics = metadataFor(fileId);
  if (changed) selectLyricsKind(state.settings.preferSyncedLyrics && currentLyrics.syncedLyrics ? 'synced' : 'plain');
  if (!metadataReads.has(existing) && !existing.artwork?.some((item) => item.previewDataUrl)) {
    metadataReads.add(existing);
    const fresh = await guarded(async () => {
      const response = await window.musicApp.metadata.get(fileId);
      if (getRecord(fileId) === existing) return unwrap(response);
    }, 'Reading full metadata…');
    metadataReads.delete(existing);
    if (!fresh || getRecord(fileId) !== existing) return;
    if (state.activeId !== fileId) releasePreviews(fresh.artwork);
    replaceRecord(fresh, false, false);
    if (state.activeId === fileId) fillEditor(fresh);
    else renderSummary();
  }
}

function formatBytes(bytes) {
  if (!Number(bytes)) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB']; const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / (1024 ** power)).toFixed(power ? 1 : 0)} ${units[power]}`;
}

function duration(seconds) { const value = Math.round(Number(seconds) || 0); return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`; }

function validateLrc(value) {
  if (!value) return { valid: true, errors: [] };
  const errors = []; let previous = -1; let timedLines = 0;
  String(value).split(/\r?\n/u).forEach((line, index) => {
    if (!line.trim() || /^\[(?:ar|al|ti|au|by|length|offset|re):/iu.test(line.trim())) return;
    const stamps = [...line.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/gu)];
    if (!stamps.length) { errors.push(`Line ${index + 1}: missing or malformed timestamp`); return; }
    timedLines += 1;
    for (const match of stamps) {
      const seconds = Number(match[1]) * 60 + Number(match[2]) + Number(`0.${match[3] || 0}`);
      if (Number(match[2]) >= 60 || !Number.isFinite(seconds)) errors.push(`Line ${index + 1}: invalid timestamp`);
      else if (seconds < previous) errors.push(`Line ${index + 1}: timestamp is out of order`);
      previous = Math.max(previous, seconds);
    }
  });
  if (String(value).trim() && !timedLines && !errors.length) errors.push('No timestamped lyric line');
  return { valid: errors.length === 0, errors };
}

function lyricsInfo(fileId) {
  let info = state.lyricsById.get(fileId);
  if (!info) {
    const record = getRecord(fileId); const plain = record?.metadata?.lyrics || ''; const synced = record?.metadata?.syncedLyrics || '';
    info = {
      fileId, status: plain || synced ? 'found' : 'notSearched', source: plain || synced ? 'Embedded' : '—',
      confidence: null, reason: '', candidate: null, candidates: [], reviewed: false, searchedAt: null, lastError: null
    };
    state.lyricsById.set(fileId, info);
  }
  return info;
}

function lyricsType(metadata) {
  const plain = Boolean(metadata?.lyrics); const synced = Boolean(metadata?.syncedLyrics);
  return plain && synced ? 'Both' : synced ? 'Synced' : plain ? 'Plain' : 'None';
}

function renderLyrics(record) {
  if (!record) return;
  const info = lyricsInfo(record.fileId); const metadata = metadataFor(record.fileId);
  const labels = { notSearched: 'Not searched', searching: 'Searching…', found: 'Found', reviewRequired: 'Review Required', notFound: 'Not Found', instrumental: 'Instrumental', failed: 'Failed', cancelled: 'Cancelled', saved: 'Saved' };
  $('#lyricsStatus').textContent = labels[info.status] || info.status;
  $('#lyricsStatus').className = `lyrics-status ${info.status}`;
  $('#lyricsSource').textContent = info.source || '—';
  $('#lyricsConfidence').textContent = info.confidence ? `${info.confidence[0].toUpperCase()}${info.confidence.slice(1)}${info.candidate?.score !== undefined ? ` (${info.candidate.score})` : ''}` : '—';
  $('#lyricsType').textContent = info.status === 'instrumental' ? 'Instrumental' : lyricsType(metadata);
  $('#lyricsReason').textContent = info.lastError?.message || info.reason || '';
  $('#searchLyrics').disabled = lyricsRequests.has(record.fileId) || !state.settings.enableLyricsLookup;
  $('#searchLyrics').title = state.settings.enableLyricsLookup ? '' : 'Enable Lyrics Lookup in Settings first.';
  $('#searchLyrics .button-label').textContent = lyricsRequests.has(record.fileId) ? 'Searching…' : 'Search Lyrics';
  $('#reviewLyrics').disabled = !info.candidates?.length;
  $('#keepExistingLyrics').hidden = !(record.metadata?.lyrics || record.metadata?.syncedLyrics);
  $('#clearLyrics').disabled = !metadata.lyrics && !metadata.syncedLyrics;
  $('#reviewLyrics .button-label').textContent = 'Review Match';
  const lrc = validateLrc(metadata.syncedLyrics || '');
  $('#lrcValidation').textContent = lrc.valid ? 'Timestamps are valid; the original LRC text will be preserved.' : lrc.errors.slice(0, 2).join(' • ');
  $('#lrcValidation').classList.toggle('invalid', !lrc.valid);
  $('#syncedLyrics').setAttribute('aria-invalid', String(!lrc.valid));
}

function selectLyricsKind(kind) {
  for (const button of $$('.lyrics-kind')) {
    const selected = button.dataset.lyricsKind === kind;
    button.classList.toggle('selected', selected); button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  $$('.lyrics-editor').forEach((editor) => editor.classList.toggle('selected', editor.dataset.lyricsEditor === kind));
}

function lyricsCandidateType(candidate) {
  return candidate.plainLyrics && candidate.syncedLyrics ? 'Both' : candidate.syncedLyrics ? 'Synced' : candidate.plainLyrics ? 'Plain' : candidate.instrumental ? 'Instrumental' : 'No lyrics';
}

function setMatchDialogMode(mode) {
  lyricsReviewMode = mode === 'lyrics';
  $('#matchDialogTitle').textContent = lyricsReviewMode ? 'Lyrics Match Review' : 'Metadata Match Review';
  $('#matchDialogDescription').textContent = lyricsReviewMode
    ? 'Review LRCLIB candidates by track. Applying lyrics only updates the per-file draft.'
    : 'Review suggestions by track. Applying a match only updates the draft.';
  $('#matchToolbar').hidden = lyricsReviewMode;
  $('#candidateTable').classList.toggle('lyrics-review', lyricsReviewMode);
  $('#applyMatch .button-label').textContent = lyricsReviewMode ? 'Apply Current Lyrics' : 'Apply Current to Draft';
  $('#applyReviewedMatches .button-label').textContent = lyricsReviewMode ? 'Apply Reviewed Lyrics' : 'Apply Reviewed to Draft';
}

function lyricsReviewFileIds() {
  const ids = [...state.lyricsById.entries()]
    .filter(([fileId, info]) => getRecord(fileId) && info.candidates?.length && info.status === 'reviewRequired')
    .map(([fileId]) => fileId);
  if (state.activeId && lyricsInfo(state.activeId).candidates?.length && !ids.includes(state.activeId)) ids.unshift(state.activeId);
  return ids.slice(0, MAX_AUTO_MATCH_TRACKS);
}

function openLyricsReview() {
  const fileIds = lyricsReviewFileIds();
  if (!fileIds.length) return;
  setMatchDialogMode('lyrics');
  lyricsReviewActiveId = fileIds.includes(state.activeId) ? state.activeId : fileIds[0];
  renderLyricsMatchReview();
  if (!$('#matchDialog').open) $('#matchDialog').showModal();
}

function renderLyricsMatchReview() {
  if (!lyricsReviewMode) return;
  preserveMatchFocus(renderLyricsCandidates);
}

function renderLyricsCandidates() {
  const fileIds = lyricsReviewFileIds();
  $('#matchProgressText').textContent = `${fileIds.length} track(s) require lyrics review`;
  $('#matchReviewedText').textContent = `Selected ${[...lyricsReviewSelections.keys()].filter((id) => fileIds.includes(id)).length} / ${fileIds.length}`;
  $('#providerStatus').textContent = 'LRCLIB • read-only lyrics provider';
  const tracks = $('#matchTrackList'); tracks.replaceChildren();
  for (const fileId of fileIds) {
    const button = document.createElement('button'); button.type = 'button'; button.className = `match-track${lyricsReviewActiveId === fileId ? ' selected' : ''}`;
    button.dataset.focusKey = `track:${fileId}`;
    const name = document.createElement('span'); name.className = 'match-track-name'; name.textContent = metadataFor(fileId).title || getRecord(fileId).absolutePath.split(/[\\/]/).pop();
    const status = document.createElement('span'); status.className = 'match-track-status'; status.textContent = lyricsReviewSelections.has(fileId) ? 'Selected' : 'Review';
    button.append(name, status); button.addEventListener('click', () => { lyricsReviewActiveId = fileId; renderLyricsMatchReview(); }); tracks.append(button);
  }
  const info = lyricsInfo(lyricsReviewActiveId); const candidates = info.candidates || []; const chosen = lyricsReviewSelections.get(lyricsReviewActiveId);
  const list = $('#candidateList'); list.replaceChildren();
  for (const candidate of candidates) {
    const label = document.createElement('label'); const selected = chosen?.id === candidate.id;
    label.className = `candidate${selected ? ' selected' : ''}`; label.setAttribute('role', 'row');
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = `lyrics-candidate-${lyricsReviewActiveId}`; radio.checked = selected;
    radio.dataset.focusKey = `lyrics:${lyricsReviewActiveId}:${candidate.id}`;
    radio.setAttribute('aria-label', `Select lyrics for ${candidate.trackName || 'candidate'}`);
    const selectionCell = document.createElement('span'); selectionCell.className = 'candidate-select'; selectionCell.setAttribute('role', 'cell'); selectionCell.append(radio); label.append(selectionCell);
    const values = [candidate.trackName || '—', candidate.artistName || '—', candidate.albumName || '—', duration(candidate.duration), lyricsCandidateType(candidate), candidate.score ?? '—', 'LRCLIB'];
    for (const value of values) { const cell = document.createElement('span'); cell.setAttribute('role', 'cell'); cell.textContent = String(value); cell.title = String(value); label.append(cell); }
    label.addEventListener('change', () => { lyricsReviewSelections.set(lyricsReviewActiveId, candidate); renderLyricsMatchReview(); }); list.append(label);
  }
  const preview = $('#matchComparison'); preview.replaceChildren();
  if (chosen) {
    const content = document.createElement('pre'); content.className = 'lyrics-review-preview';
    content.textContent = chosen.instrumental ? 'Instrumental' : chosen.syncedLyrics || chosen.plainLyrics || 'This LRCLIB record contains no lyrics.'; preview.append(content);
  } else { const empty = document.createElement('p'); empty.className = 'empty-state'; empty.textContent = 'Select a candidate to preview Plain or Synced lyrics.'; preview.append(empty); }
  $('#applyMatch').disabled = !chosen;
  $('#applyReviewedMatches').disabled = !fileIds.some((id) => lyricsReviewSelections.has(id));
}

function applyLyricsCandidate(fileId, candidate, { reviewed = false } = {}) {
  if (!candidate) return;
  const info = lyricsInfo(fileId); const existing = metadataFor(fileId);
  if (candidate.instrumental) {
    info.status = 'instrumental'; info.reason = 'LRCLIB marks this recording as instrumental.';
  } else {
    setDraftField(fileId, 'lyrics', candidate.plainLyrics || '');
    setDraftField(fileId, 'syncedLyrics', candidate.syncedLyrics || '');
    info.status = 'found'; info.reason = candidate.matchReason || 'Reviewed LRCLIB match.';
  }
  info.source = 'LRCLIB'; info.candidate = candidate; info.confidence = candidate.confidence; info.reviewed = reviewed;
  info.reviewing = false; info.searchedAt = new Date().toISOString(); info.lastError = null;
  if (state.activeId === fileId) { fillEditor(getRecord(fileId)); renderLyrics(getRecord(fileId)); }
  renderSummary();
}

function applyLyricsLookupResult(fileId, result, { automatic = false, requestedMetadata } = {}) {
  const record = getRecord(fileId); if (!record) return;
  const info = lyricsInfo(fileId);
  lyricsReviewSelections.delete(fileId);
  info.status = result.status; info.candidate = result.candidate || null; info.candidates = result.candidates || [];
  info.confidence = result.candidate?.confidence || null; info.reason = result.reason || ''; info.source = result.candidate ? 'LRCLIB' : info.source;
  info.searchedAt = new Date().toISOString(); info.lastError = null;
  const currentLyrics = metadataFor(fileId);
  const hasExisting = Boolean(currentLyrics.lyrics || currentLyrics.syncedLyrics);
  const editedDuringSearch = requestedMetadata && ['lyrics', 'syncedLyrics'].some((field) => requestedMetadata[field] !== currentLyrics[field]);
  const acceptedStatus = result.status === 'found' || (!state.settings.requireLyricsReview && result.status === 'reviewRequired' && result.candidate?.confidence === 'medium' && !result.candidate?.versionMismatch);
  const canApply = result.candidate && !result.candidate.instrumental && acceptedStatus
    && !editedDuringSearch && !(state.settings.preserveExistingLyrics && hasExisting);
  if (canApply) applyLyricsCandidate(fileId, result.candidate, { reviewed: !automatic });
  else if (result.candidate && (editedDuringSearch || (hasExisting && state.settings.preserveExistingLyrics))) {
    info.status = 'reviewRequired'; info.reason = 'Existing or pending lyrics are preserved until you explicitly choose a replacement.';
  }
  if (state.activeId === fileId) renderLyrics(record);
}

async function searchLyrics(fileId = state.activeId) {
  if (!getRecord(fileId) || lyricsRequests.has(fileId)) return;
  if (!state.settings.enableLyricsLookup) { toast('Enable Lyrics Lookup in Settings first.', 'error'); return; }
  const info = lyricsInfo(fileId); info.status = 'searching'; info.lastError = null;
  const metadata = metadataFor(fileId);
  lyricsRequests.set(fileId, metadata);
  if (state.activeId === fileId) renderLyrics(getRecord(fileId));
  try {
    const result = unwrap(await window.musicApp.lyrics.search({ fileId, metadata }));
    if (lyricsRequests.get(fileId) !== metadata || !getRecord(fileId)) return;
    applyLyricsLookupResult(fileId, result, { requestedMetadata: metadata });
    log(`Lyrics lookup for ${getRecord(fileId)?.absolutePath?.split(/[\\/]/).pop()}: ${result.status}.`);
  } catch (error) {
    if (lyricsRequests.get(fileId) !== metadata) return;
    info.status = 'failed'; info.lastError = { code: error.code, message: error.message };
    issue(`${filenameFor(getRecord(fileId))}: ${error.message}`, error.code); toast(error.message, 'error');
  } finally {
    if (lyricsRequests.get(fileId) === metadata) lyricsRequests.delete(fileId);
    if (state.activeId === fileId) renderLyrics(getRecord(fileId));
  }
}

async function startLyricsBatch(fileIds) {
  fileIds = fileIds.filter((fileId) => getRecord(fileId) && !lyricsRequests.has(fileId));
  if (!state.settings.enableLyricsLookup || !fileIds.length) return;
  if (state.matchReview?.job && ['queued', 'running'].includes(state.matchReview.job.state)) {
    fileIds.forEach((fileId) => queuedLyricsIds.add(fileId));
    log(`Queued LRCLIB lookup for ${fileIds.length} reviewed track(s) until Auto Match finishes.`);
    return;
  }
  const items = fileIds.map((fileId) => ({ fileId, metadata: metadataFor(fileId) }));
  for (const { fileId, metadata } of items) {
    const info = lyricsInfo(fileId); info.status = 'searching'; info.lastError = null;
    lyricsRequests.set(fileId, metadata);
  }
  renderLyrics(getRecord(state.activeId));
  const start = await startJob(() => window.musicApp.lyrics.startBatch(items), `Starting LRCLIB lookup for ${fileIds.length} reviewed track(s)…`);
  if (start.job) {
    if (!start.progress) updateJob(start.job);
  } else {
    for (const { fileId, metadata } of items) {
      if (lyricsRequests.get(fileId) !== metadata) continue;
      lyricsRequests.delete(fileId);
      const info = lyricsInfo(fileId);
      if (info.status === 'searching') { info.status = 'failed'; info.reason = 'Could not start lyrics lookup. See Issues for details.'; }
    }
    renderLyrics(getRecord(state.activeId));
  }
}

function syncLyricsJob(job) {
  for (const [fileId, result] of Object.entries(job.results || {})) {
    const key = `${job.id}:${fileId}`;
    if (reportedLyricsResults.has(key)) continue;
    reportedLyricsResults.add(key);
    const requestedMetadata = lyricsRequests.get(fileId);
    lyricsRequests.delete(fileId);
    if (requestedMetadata) applyLyricsLookupResult(fileId, result, { automatic: true, requestedMetadata });
  }
  for (const [fileId, status] of Object.entries(job.itemStatuses || {})) {
    if (status !== 'cancelled' || !getRecord(fileId)) continue;
    const key = `${job.id}:${fileId}`;
    if (reportedLyricsResults.has(key)) continue;
    reportedLyricsResults.add(key);
    lyricsRequests.delete(fileId);
    const info = lyricsInfo(fileId); info.status = 'cancelled'; info.reason = 'Lyrics lookup was cancelled; no pending lyrics were changed.';
  }
  for (const error of job.errors || []) {
    const record = state.records.find((item) => item.absolutePath === error.path || item.fileId === error.path);
    if (!record) continue;
    const key = `${job.id}:${record.fileId}`;
    if (reportedLyricsResults.has(key)) continue;
    reportedLyricsResults.add(key);
    lyricsRequests.delete(record.fileId);
    const info = lyricsInfo(record.fileId); info.status = 'failed'; info.lastError = error;
  }
  if (state.activeId && getRecord(state.activeId)) renderLyrics(getRecord(state.activeId));
}

async function confirmImport() {
  const dialog = $('#importDialog');
  dialog.returnValue = '';
  $('#rememberImport').checked = false;
  const closed = new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
  dialog.showModal();
  await closed;
  return dialog.returnValue === 'import';
}

async function importSelection(type) {
  if (importPending) return;
  if (settingsError) {
    toast(settingsError.message, 'error');
    return;
  }
  importPending = true;
  const replace = controlsLocked || state.records.length > 0 || state.drafts.size > 0 || state.artworkOperations.size > 0
    || Boolean(state.batchArtworkOperation) || activeJobs.size > 0 || jobStarts.size > 0 || state.isSaving || lyricsRequests.size > 0;
  const ask = replace && state.settings.confirmImport !== false;
  let paths;
  try {
    if (ask && !await confirmImport()) return;
    if (replace && !ask && hasUnsavedChanges() &&
      await confirmAction('Replace library?', 'This discards unsaved metadata and artwork drafts.', 'Replace library') !== 'confirm') return;
    const result = await guarded(async () => {
      const library = window.musicApp.library;
      return unwrap(await (type === 'files' ? library.pickFiles() : library.pickFolder()));
    });
    if (!result || result.canceled || !result.paths?.length) return;
    paths = result.paths;
    if (replace) {
      $('#appShell').inert = true;
      $('#currentOperation').hidden = false;
      $('#currentOperation').textContent = 'Stopping current tasks…';
      const reset = await guarded(async () => unwrap(await window.musicApp.library.resetForImport(paths)));
      if (!reset?.cleared) {
        if (activeJobs.size) renderJob(state.currentJob);
        else $('#currentOperation').hidden = !controlsLocked;
        return;
      }
      scanId++;
      clearSessionDisplay(true);
      if (ask && $('#rememberImport').checked) {
        const settings = await guarded(async () => unwrap(await window.musicApp.settings.set({ confirmImport: false })));
        if (settings) state.settings.confirmImport = settings.confirmImport;
      }
    }
  } finally {
    $('#appShell').inert = false;
    importPending = false;
  }
  await scanLibrary(paths, scanId);
}

async function scanLibrary(paths, currentScan) {
  setLocked(true);
  showActivityJobs();
  if (!activeJobs.size) {
    $('#jobTitle').textContent = 'Scanning library…';
    $('#jobProgress').value = 0;
    $('#jobProgressText').textContent = 'Preparing scan…';
    $('#jobCurrent').textContent = '';
  }
  const scan = await guarded(async () => {
    const response = await window.musicApp.library.scan({ paths, recursive: state.settings.recursiveImport, scanId: currentScan });
    if (currentScan === scanId) return unwrap(response);
  }, `Scanning ${paths.length} selected location(s)…`);
  if (currentScan !== scanId) return;
  setLocked(false);
  if (!activeJobs.size) {
    $('#jobTitle').textContent = scan && (scan.records.length || !scan.errors.length) ? 'Scan complete' : 'Scan failed';
    $('#jobProgress').value = scan ? 100 : 0;
    $('#jobProgressText').textContent = scan ? `${scan.records.length} read / ${scan.errors.length} failed` : 'See Issues for details.';
    $('#jobCurrent').textContent = '';
  }
  if (!scan) return;
  for (const record of scan.records) replaceRecord(record, false);
  state.sort = { ...DEFAULT_SORT }; state.currentPage = 1;
  renderSortHeaders();
  for (const error of scan.errors) issue(`${error.path}: ${error.error.message}`, error.error.code);
  log(`Scan complete: ${scan.records.length} read, ${scan.errors.length} failed.`, scan.errors.length ? 'error' : '');
  const imported = `Imported ${scan.records.length} track${scan.records.length === 1 ? '' : 's'}.`;
  toast(scan.errors.length ? `${imported} ${scan.errors.length} failed. See Issues for details.` : imported, scan.errors.length ? 'error' : 'success');
  const active = getRecord(state.activeId);
  if (active) fillEditor(active);
  else renderSummary();
}

function setLocked(locked) {
  controlsLocked = locked;
  $('#tableViewport').setAttribute('aria-busy', String(locked));
  if (!activeJobs.size) {
    $('#currentOperation').hidden = !locked;
    $('#currentOperation').textContent = 'Importing tracks…';
  }
  renderSummary();
}

async function stageArtwork() {
  const fileId = state.activeId;
  if (!fileId || artworkPending) return;
  const result = await pickArtwork();
  if (!result || result.canceled || !getRecord(fileId)) return;
  if (state.artworkOperations.has(fileId) &&
    await confirmAction('Replace artwork draft?', 'The staged artwork change will be replaced.', 'Replace artwork') !== 'confirm') return;
  if (!getRecord(fileId)) return;
  setDraftArtwork(fileId, { mode: 'replace', ...result });
  if (state.activeId === fileId) fillEditor(getRecord(fileId));
  else renderSummary();
  toast('Artwork staged. Preview & Save to write it.');
}

async function pickArtwork() {
  artworkPending = true;
  renderSummary();
  try {
    return await guarded(async () => unwrap(await window.musicApp.artwork.pick()));
  } finally {
    artworkPending = false;
    renderSummary();
  }
}

async function stageBatchArtwork() {
  if (artworkPending) return;
  const ids = [...state.selectedIds];
  const result = await pickArtwork();
  if (!result || result.canceled || ids.length !== state.selectedIds.size || !ids.every((id) => state.selectedIds.has(id))) return;
  if (state.batchArtworkOperation &&
    await confirmAction('Replace batch artwork?', 'The staged batch artwork change will be replaced.', 'Replace artwork') !== 'confirm') return;
  state.batchArtworkOperation = { mode: 'replace', ...result };
  $('#batchArtworkStatus').textContent = `${result.mime}, ${formatBytes(result.bytesSize)} (REPLACE)`;
  openBatchDialog(); toast(`Artwork replacement staged for ${state.selectedIds.size} selected tracks.`);
}

async function removeBatchArtwork() {
  if (await confirmAction('Remove artwork?', 'This replaces the staged batch artwork and removes all embedded images from the selected Output copies.', 'Remove artwork') !== 'confirm') return;
  state.batchArtworkOperation = { mode: 'remove' }; $('#batchArtworkStatus').textContent = 'CLEAR (remove embedded artwork)';
}

async function removeArtwork() {
  const id = state.activeId;
  if (!id) return;
  if (await confirmAction('Remove artwork?', 'This replaces any staged artwork and removes all embedded images from the pending Output copy.', 'Remove artwork') !== 'confirm') return;
  if (state.activeId !== id) return;
  setDraftArtwork(id, { mode: 'remove' });
  fillEditor(getRecord(id));
  toast('Artwork removal staged.');
}

async function previewMetadata(fileId) {
  const preview = await guarded(async () => unwrap(await window.musicApp.metadata.preview({ fileId, patch: state.drafts.get(fileId) || {}, artworkOperation: hasArtworkChange(fileId) ? state.artworkOperations.get(fileId) : null })), 'Preparing save preview…');
  if (preview && getRecord(fileId)) showPreview(preview, 'metadata');
}

function displayValue(value) { if (Array.isArray(value)) return value.join('; ') || '(empty)'; return value === '' || value === null || value === undefined ? '(empty)' : String(value); }

function preserveMatchFocus(render) {
  const dialog = $('#matchDialog');
  const trackPanel = dialog.querySelector('.match-track-panel');
  const scrollTop = trackPanel.scrollTop;
  const focusKey = dialog.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  render();
  trackPanel.scrollTop = scrollTop;
  if (focusKey) dialog.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
}

const PREVIEW_STATUS_LABELS = Object.freeze({
  ready: 'Ready', pending: 'Pending', searching: 'Saving…', saving: 'Saving…', saved: 'Saved & verified',
  unchanged: 'No changes', blocked: 'Conflict', skipped: 'Skipped', failed: 'Failed', conflict: 'Conflict', cancelled: 'Cancelled'
});

function setPreviewItemStatus(fileId, status, detail = '') {
  const normalized = status === 'searching' ? 'saving' : status;
  previewItemStatuses.set(fileId, normalized);
  const element = document.querySelector(`[data-preview-status="${CSS.escape(fileId)}"]`);
  if (element) {
    element.className = `preview-file-status ${normalized}`;
    element.textContent = PREVIEW_STATUS_LABELS[normalized] || normalized;
    element.title = detail;
  }
}

function renderPreviewProgress(job = null) {
  const statuses = [...previewItemStatuses.values()];
  const count = (name) => statuses.filter((status) => status === name).length;
  const complete = count('saved') + count('skipped') + count('failed') + count('conflict') + count('cancelled');
  const total = state.currentPreview?.entries?.length || statuses.length;
  const prefix = job ? `Processed ${job.processed} / ${job.total}` : `${complete} / ${total} processed`;
  $('#previewProgress').textContent = `${prefix} • ${count('saved')} successful, ${count('failed')} failed, ${count('skipped')} skipped, ${count('conflict') + count('blocked')} conflict, ${count('cancelled')} cancelled`;
}

export function showPreview(preview, type) {
  state.currentPreview = preview; previewAction = type;
  previewJobId = null; previewItemStatuses = new Map();
  const list = $('#changeList'); list.replaceChildren();
  $('#previewOutput').textContent = state.outputFolder ? `Output Folder · ${state.outputFolder}` : '';
  const changes = preview.entries.flatMap((entry) => entry.changes.map((change) => ({ ...change, path: entry.path })));
  const warnings = preview.warnings || [];
  const affected = preview.affected ?? preview.entries.filter((entry) => entry.changes.length).length;
  $('#previewSummary').textContent = `${preview.entries.length} file(s) selected, ${affected} affected, ${changes.length} change(s)${preview.conflicts ? `, ${preview.conflicts} conflict(s)` : ''}${warnings.length ? ` • ${warnings.join(' ')}` : ''}.`;
  for (const entry of preview.entries) {
    const blocked = Boolean(entry.conflict || entry.outputConflict);
    const initialStatus = !entry.changes.length ? 'unchanged' : blocked ? 'blocked' : 'ready';
    previewItemStatuses.set(entry.fileId, initialStatus);
    const group = document.createElement('section'); group.className = 'preview-file';
    const header = document.createElement('div'); header.className = 'preview-file-header';
    const name = document.createElement('span'); name.className = 'preview-file-name';
    name.textContent = entry.path.split(/[\\/]/).pop() || entry.path; name.title = `${entry.path}${entry.outputPath ? ` → ${entry.outputPath}` : ''}`;
    const status = document.createElement('span'); status.dataset.previewStatus = entry.fileId;
    status.className = `preview-file-status ${initialStatus}`; status.textContent = PREVIEW_STATUS_LABELS[initialStatus];
    if (entry.outputError) status.title = entry.outputError.message;
    header.append(name, status); group.append(header);
    if (entry.changes.length) {
      const headings = document.createElement('div'); headings.className = 'preview-change-header';
      for (const label of ['Field', 'Before', 'After']) { const cell = document.createElement('span'); cell.textContent = label; headings.append(cell); }
      group.append(headings);
      for (const change of entry.changes) {
        const row = document.createElement('div'); row.className = 'preview-change-row';
        for (const [className, value] of [['', change.field], ['before', displayValue(change.before)], ['after', displayValue(change.after)]]) {
          const cell = document.createElement(className ? 'span' : 'strong'); cell.className = className; cell.textContent = value; cell.title = value; row.append(cell);
        }
        group.append(row);
      }
    } else {
      const empty = document.createElement('p'); empty.className = 'preview-file-empty'; empty.textContent = 'No metadata changes; this file will be skipped.'; group.append(empty);
    }
    list.append(group);
  }
  renderPreviewProgress();
  $('#confirmSave').disabled = !changes.length || (type === 'metadata' && (Boolean(preview.conflicts) || warnings.length > 0)); $('#previewDialog').showModal();
}

function reportPublicationWarnings(result) {
  const warnings = result.publication?.warnings || [];
  for (const warning of warnings) {
    issue(warning, result.audit?.state === 'failed' ? 'AUDIT_FAILED' : 'OUTPUT_WARNING');
  }
  if (warnings.length) {
    exitAfterSave = false;
    toast(warnings.join(' '), 'error');
  }
  return warnings.length > 0;
}

async function confirmPreview() {
  const preview = state.currentPreview; if (!preview || state.isSaving) return;
  state.isSaving = true;
  $('#confirmSave').disabled = true;
  renderSummary();
  let batchStarted = false;
  try {
    if (previewAction === 'metadata') {
      setPreviewItemStatus(preview.entries[0].fileId, 'saving'); renderPreviewProgress();
      const result = await guarded(async () => unwrap(await window.musicApp.metadata.save(preview.previewId)), 'Saving metadata…');
      if (result) {
        if (result.sourceRecord) replaceRecord(result.sourceRecord);
        setPreviewItemStatus(preview.entries[0].fileId, result.unchanged ? 'skipped' : 'saved');
        if (result.unchanged) toast('No changes to save.');
        else {
          log('Saved and verified Output copy.');
          if (!reportPublicationWarnings(result)) toast('Output copy saved and verified. Source unchanged.', 'success');
        }
        if (state.activeId) fillEditor(getRecord(state.activeId));
      } else setPreviewItemStatus(preview.entries[0].fileId, 'failed');
      renderPreviewProgress();
    } else {
      const { job, progress } = await startJob(() => window.musicApp.batch.save(preview.previewId), 'Starting batch save…');
      if (job) {
        batchStarted = true;
        previewJobId = job.id;
        state.batchArtworkOperation = null; $('#batchArtworkStatus').textContent = 'KEEP (no change)';
        if (progress) {
          syncPreviewSaveJob(progress);
          if (!['queued', 'running'].includes(progress.state)) finishExitSave(progress.state === 'completed' && progress.saved === progress.total);
        }
        else updateJob(job);
      } else for (const entry of preview.entries) if (previewItemStatuses.get(entry.fileId) === 'ready') setPreviewItemStatus(entry.fileId, 'failed');
    }
  } finally {
    if (!batchStarted) {
      state.isSaving = false;
      finishExitSave([...previewItemStatuses.values()].every((status) => status === 'saved'));
    }
    $('#confirmSave').disabled = true;
    renderSummary();
  }
}

function operations() {
  const result = {};
  for (const [field, prefix] of [['artist', 'Artist'], ['album', 'Album'], ['genre', 'Genre'], ['date', 'Date']]) {
    const mode = $(`#batch${prefix}Mode`).value; result[field] = { operation: mode, value: $(`#batch${prefix}Value`).value };
  }
  return result;
}

function cloneDraft(fileId) {
  return Object.fromEntries(Object.entries(state.drafts.get(fileId) || {}).map(([field, value]) => [field, Array.isArray(value) ? [...value] : value]));
}

function batchSnapshot(fileIds) {
  return fileIds.map((fileId) => ({
    fileId,
    patch: cloneDraft(fileId),
    artworkOperation: hasArtworkChange(fileId) ? { ...state.artworkOperations.get(fileId) } : null
  }));
}

async function previewBatch(fileIds = saveSelection().fileIds) {
  const preview = await guarded(async () => unwrap(await window.musicApp.batch.preview({
    items: batchSnapshot(fileIds), operations: operations(), cleanup: $('#cleanupStrings').checked,
    find: $('#findText').value, replace: $('#replaceText').value, sequential: $('#sequentialTracks').checked, startTrack: $('#startTrack').value,
    artworkOperation: state.batchArtworkOperation
  })), 'Preparing batch preview…');
  if (preview && fileIds.every((fileId) => getRecord(fileId))) showPreview(preview, 'batch');
}

async function previewExitDrafts(items) {
  const type = items.length === 1 ? 'metadata' : 'batch';
  const preview = await guarded(async () => {
    const result = unwrap(await window.musicApp[type].preview(type === 'metadata' ? items[0] : { items }));
    const matches = result.entries.length === items.length && result.entries.every((entry, index) => {
      const item = items[index];
      const patch = { ...entry.patch };
      if (entry.exportLrcSidecar && !Object.hasOwn(item.patch, 'syncedLyrics')
          && patch.syncedLyrics === getRecord(item.fileId)?.metadata?.syncedLyrics) {
        delete patch.syncedLyrics;
      }
      return entry.fileId === item.fileId && entry.changes.length > 0
        && JSON.stringify(patch) === JSON.stringify(item.patch)
        && (entry.artworkOperation?.mode || null) === (item.artworkOperation?.mode || null)
        && entry.artworkOperation?.imageHash === item.artworkOperation?.imageHash;
    });
    if (!matches || JSON.stringify(batchSnapshot(items.map((item) => item.fileId))) !== JSON.stringify(items)) {
      throw Object.assign(new Error('Drafts changed. Review the changes again before quitting.'), { code: 'DRAFT_CHANGED' });
    }
    return result;
  }, 'Preparing draft preview before quitting…');
  if (preview) {
    showPreview(preview, type);
    exitAfterSave = true;
  }
}

async function previewSave(forceBatch = false, exitItems = null) {
  if (controlsLocked || previewPending || state.isSaving || artworkPending || outputPickerPending) return;
  const targets = exitItems ? { fileIds: exitItems.map((item) => item.fileId), hasChanges: true } : saveSelection();
  if ((!targets.hasChanges && !forceBatch) || !requireOutputFolder()) return;
  if (targets.fileIds.length > MAX_BATCH_SAVE_TRACKS) {
    const message = `Preview & Save supports at most ${MAX_BATCH_SAVE_TRACKS} tracks at a time. ${targets.fileIds.length} are currently selected.`;
    issue(message, 'BATCH_SAVE_LIMIT'); toast(message, 'error'); return;
  }
  for (const fileId of targets.fileIds) {
    const check = validateLrc(metadataFor(fileId).syncedLyrics || '');
    if (!check.valid) {
      const message = `${getRecord(fileId)?.absolutePath?.split(/[\\/]/).pop() || fileId}: fix invalid LRC timestamps before Preview & Save.`;
      issue(message, 'LRC_INVALID'); toast(message, 'error'); return;
    }
  }
  previewPending = true;
  renderSummary();
  try {
    if (exitItems) await previewExitDrafts(exitItems);
    else if (forceBatch || targets.mode === 'batch') await previewBatch(targets.fileIds);
    else await previewMetadata(targets.fileIds[0]);
  } finally {
    previewPending = false;
    renderSummary();
  }
}

function syncPreviewSaveJob(job) {
  if (job.type !== 'batch-save' || job.id !== previewJobId || !state.currentPreview) return;
  for (const entry of state.currentPreview.entries) {
    const status = job.itemStatuses?.[entry.fileId];
    if (!status) continue;
    const error = (job.errors || []).find((item) => item.path === entry.path);
    const warnings = job.results?.[entry.fileId]?.publication?.warnings || [];
    setPreviewItemStatus(entry.fileId, status, error ? `${error.code}: ${error.message}` : warnings.join(' '));
  }
  renderPreviewProgress(job);
}

async function startJob(request, message) {
  const updates = new Map();
  jobStarts.add(updates);
  try {
    const job = await guarded(async () => unwrap(await request()), message);
    if (!jobStarts.has(updates)) return { job: null };
    return { job, progress: updates.get(job?.id) };
  } finally {
    jobStarts.delete(updates);
  }
}

function renderJob(job) {
  state.currentJob = job;
  const autoApply = job.type === 'metadata-auto-apply';
  const matching = job.type === 'metadata-match'; const lyricsLookup = job.type === 'lyrics-lookup'; const lookup = matching || lyricsLookup || autoApply;
  $('#savedLabel').textContent = autoApply ? 'Applied to Draft' : lookup ? 'Matched' : 'Saved';
  $('#noMatchLabel').textContent = autoApply ? 'No Match Found' : 'Not Found';
  $('#conflictLabel').textContent = lookup ? 'Cancelled' : 'Conflict';
  $('#noMatchCounter').hidden = !lookup;
  $('#noMatchCount').textContent = job.noMatch || 0;
  $('#skippedCounter').hidden = lyricsLookup;
  $('.result-counters').classList.toggle('auto-apply-counters', autoApply || matching);
  $('#jobTitle').textContent = job.state === 'running' || job.state === 'queued'
    ? autoApply ? 'Auto Apply Best Match' : matching ? 'Searching metadata…' : lyricsLookup ? 'Searching lyrics…' : job.type === 'batch-save' ? 'Saving metadata…' : 'Working…'
    : autoApply ? `Auto Apply ${job.state}` : job.state[0].toUpperCase() + job.state.slice(1);
  $('#jobBadge').textContent = `(${activeJobs.size})`;
  $('#jobProgress').value = job.percent || 0; $('#jobProgressText').textContent = `Processed ${job.processed} / ${job.total} (${job.percent || 0}%)`;
  $('#jobCurrent').textContent = job.currentFile ? `Current file: ${job.currentFile}` : job.state === 'completed' ? 'Operation finished.' : 'No active file.';
  const elapsed = Math.max(0, Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000)); $('#jobTiming').textContent = `Elapsed: ${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
  $('#savedCount').textContent = autoApply ? job.applied : lookup ? job.matched || 0 : job.saved;
  $('#skippedCount').textContent = job.skipped || 0;
  $('#failedCount').textContent = job.failed; $('#jobConflictCount').textContent = lookup ? job.cancelled || 0 : job.conflict;
  const running = ['queued', 'running'].includes(job.state);
  $('#cancelJob').disabled = !running || cancellingJobs.has(job.id);
  $('#currentOperation').hidden = !running;
  $('#currentOperation').textContent = `${$('#jobTitle').textContent} ${job.processed}/${job.total}`;
}

function updateJob(job) {
  for (const updates of jobStarts) updates.set(job.id, job);
  const wasSaving = state.isSaving;
  const running = ['queued', 'running'].includes(job.state);
  activeJobs.delete(job.id);
  if (running) activeJobs.set(job.id, job);
  else cancellingJobs.delete(job.id);
  if (job.type === 'batch-save') {
    state.isSaving = running;
  }
  const displayedJob = [...activeJobs.values()].find((item) => item.type === 'metadata-auto-apply') || [...activeJobs.values()].at(-1) || job;
  renderJob(displayedJob);
  const matching = job.type === 'metadata-match'; const lyricsLookup = job.type === 'lyrics-lookup'; const lookup = matching || lyricsLookup;
  const autoApply = job.type === 'metadata-auto-apply';
  if (autoApply) syncAutoApplyJob(job);
  else if (matching) syncMatchJob(job);
  else if (lyricsLookup) syncLyricsJob(job);
  else syncPreviewSaveJob(job);
  if (!running && !reportedJobCompletions.has(job.id)) {
    reportedJobCompletions.add(job.id);
    if ((autoApply || matching) && job.state === 'completed' && state.records.length) {
      setAllTracksMode('no-match');
    }
    if (autoApply) {
      const message = `Auto Apply ${job.state}. Processed ${job.processed}/${job.total}, ${job.applied} applied to draft, ${job.noMatch} no match, ${job.skipped} skipped, ${job.failed} failed, ${job.cancelled} cancelled.`;
      log(message);
      toast(message, job.applied ? 'success' : '');
    } else if (lookup) {
      const skipped = matching ? `${job.skipped || 0} skipped, ` : '';
      log(`${matching ? 'Auto Match' : 'Lyrics lookup'} ${job.state}: ${job.matched || 0} matched, ${job.noMatch || 0} without a match, ${skipped}${job.failed || 0} failed, ${job.cancelled || 0} cancelled.`);
    } else {
      log(`Batch ${job.state}: ${job.saved} saved, ${job.failed} failed, ${job.conflict} conflict.`);
      const incomplete = job.skipped > 0 || job.failed > 0 || job.conflict > 0 || job.state === 'canceled'
        || Object.values(job.results || {}).some((result) => result.publication?.warnings?.length);
      const message = `Batch ${job.state}: ${job.saved} saved, ${job.skipped} skipped, ${job.failed} failed, ${job.conflict} conflict.`;
      toast(message, incomplete ? 'error' : 'success');
    }
  }
  if (matching && ['completed', 'canceled'].includes(job.state) && queuedLyricsIds.size && !$('#appShell').inert) {
    const ids = [...queuedLyricsIds].filter((fileId) => getRecord(fileId)); queuedLyricsIds.clear();
    queueMicrotask(() => startLyricsBatch(ids));
  }
  if (!autoApply && !running) {
    for (const error of job.errors || []) {
      const key = `${job.id}:${error.path}:${error.code}`;
      if (!reportedJobErrors.has(key)) { reportedJobErrors.add(key); issue(`${error.path}: ${error.message}`, error.code); }
    }
  }
  for (const result of Object.values(job.results || {})) {
    if (!result?.outputPath) continue;
    const key = `${job.id}:${result.outputPath}`;
    if (!reportedJobOutputs.has(key)) {
      reportedJobOutputs.add(key);
      log('Saved and verified Output copy.');
      reportPublicationWarnings(result);
    }
  }
  if (!running && job.type === 'batch-save' && job.id === previewJobId) {
    finishExitSave(job.state === 'completed' && job.saved === job.total);
  }
  if (wasSaving !== state.isSaving) renderSummary();
}

async function startAutoMatch() {
  if (!state.selectedIds.size || autoMatchBatch) return;
  if (matchStarting || matchApplying || [...activeJobs.values()].some((job) => job.type === 'metadata-match')) {
    toast('Manual Match Review is still processing. Check Jobs before starting Auto Apply.', 'error');
    return;
  }
  const snapshots = new Map([...state.selectedIds].map((fileId) => [fileId, matchDraftSnapshot(fileId)]));
  const batch = { snapshots, jobId: null };
  autoMatchBatch = batch;
  const fileIds = [...snapshots.keys()];
  showActivityJobs();
  const { job, progress } = await startJob(() => window.musicApp.match.startBatch(fileIds, 'auto-apply'), `Starting Auto Apply for ${fileIds.length} checked track(s)…`);
  if (!job) {
    if (autoMatchBatch === batch) autoMatchBatch = null;
    return;
  }
  if (autoMatchBatch === batch) batch.jobId = job.id;
  if (!progress) updateJob(job);
  for (const provider of job.providers || []) {
    if (!provider.available && provider.mode !== 'fingerprint') log(`${provider.displayName} unavailable: ${provider.reason}`);
  }
}

async function acceptMatchDraft(proposal) {
  const batch = autoMatchBatch;
  const hasJob = batch && (!batch.jobId || batch.jobId === proposal.jobId);
  const snapshot = hasJob ? batch.snapshots.get(proposal.fileId) : null;
  if (hasJob) batch.snapshots.delete(proposal.fileId);
  const saving = previewPending || ((state.isSaving || $('#previewDialog').open) &&
    state.currentPreview?.entries.some((entry) => entry.fileId === proposal.fileId));
  const result = applyMatchDraft(proposal, snapshot, {
    cancelled: cancellingJobs.has(proposal.jobId) || Date.now() >= proposal.expiresAt,
    saving
  });
  const acknowledgement = guarded(async () => unwrap(await window.musicApp.match.acknowledgeDraft({ proposalId: proposal.proposalId, ...result })));
  if (result.appliedFields.length) {
    if (state.activeId === proposal.fileId) fillEditor(getRecord(proposal.fileId));
    else renderSummary();
  }
  await acknowledgement;
}

function syncAutoApplyJob(job) {
  if (autoMatchBatch && (!autoMatchBatch.jobId || autoMatchBatch.jobId === job.id)) {
    autoMatchBatch.jobId = job.id;
    if (job.item) autoMatchBatch.snapshots.delete(job.item.fileId);
    if (job.state === 'completed' || job.state === 'canceled') autoMatchBatch = null;
  }
  const item = job.item;
  if (!item) return;
  const name = filenameFor(getRecord(item.fileId) || { absolutePath: item.path });
  if (item.error) issue(`${name}: ${item.error.message}`, item.error.code, true);
  const result = item.result;
  if (result?.reason === 'COMPLETE_METADATA') {
    log(`[Auto Match] ${name} — Skipped. Title, Artist, Album and Year are present.`);
    return;
  }
  if (!result) {
    if (item.status === 'cancelled') log(`[Auto Match] ${name} — Cancelled during search.`);
    return;
  }
  const reasons = {
    DRAFT_CHANGED: 'The draft changed while matching',
    SOURCE_CHANGED: 'The source changed while matching',
    TRACK_REMOVED: 'The track left the current session',
    SAVE_IN_PROGRESS: 'Preview & Save is in progress',
    NO_CHANGES: 'The best match already matches the draft'
  };
  const warnings = [...result.providerErrors, ...(result.artworkErrors || [])];
  const problems = warnings.map((error) => `${error.source} [${error.code}] ${error.message}`);
  let issueCode = warnings[0]?.code;
  if (item.status === 'no-match') {
    issueCode = 'NO_MATCH';
    problems.unshift('No eligible candidate. Select this track to review or retry Auto Match.');
  } else if (item.status === 'failed') {
    issueCode = 'MATCH_PROVIDERS_FAILED';
    problems.unshift('Every available provider failed for this track.');
  } else if (item.status === 'skipped' && result.reason !== 'NO_CHANGES') {
    issueCode = result.reason;
    problems.unshift(`${reasons[result.reason]}.`);
  }
  if (problems.length) issue(`${name} — ${problems.join(' · ')}`, issueCode, true);
  const selection = result.selection;
  if (selection) {
    const selected = [selection.title, selection.artist.join(', '), selection.album].filter(Boolean).join(' · ');
    const outcome = item.status === 'applied' ? `Applied to draft [${result.appliedFields.join(', ')}]` : reasons[result.reason] || 'Cancelled';
    log(`[Auto Match] ${name} — ${selection.provider} · ${selected} (${selection.candidateId || 'no provider ID'}). Valid fields ${selection.fieldCount} · Release ${selection.releaseDate || 'unknown'} · Match Score ${selection.matchScore}. ${selection.reason}. ${outcome}.`);
  }
}

function validateMatchSelection() {
  const count = state.selectedIds.size;
  if (count >= 1 && count <= MAX_AUTO_MATCH_TRACKS) return true;
  const message = count > MAX_AUTO_MATCH_TRACKS
    ? `Auto Match supports at most ${MAX_AUTO_MATCH_TRACKS} tracks. ${count} are currently selected.`
    : 'Select at least one track before starting Auto Match.';
  issue(message, count > MAX_AUTO_MATCH_TRACKS ? 'AUTO_MATCH_LIMIT' : 'INVALID_SELECTION');
  toast(message, 'error');
  return false;
}

function createMatchReview(fileIds) {
  const activeFileId = fileIds.includes(state.activeId) ? state.activeId : fileIds[0];
  state.matchReview = {
    jobId: null, fileIds, activeFileId, job: null, providers: [],
    results: new Map(), selections: new Map(), applied: new Set(),
    statuses: Object.fromEntries(fileIds.map((id) => [id, 'pending']))
  };
  selectedMatch = null;
}

async function openMatchReview() {
  if (!validateMatchSelection()) return;
  if (autoMatchBatch) { toast('Auto Apply is running. Check Jobs before starting Manual Match Review.', 'error'); return; }
  setMatchDialogMode('metadata');
  const selected = [...state.selectedIds];
  const current = state.matchReview;
  if (matchStarting && current) {
    renderMatchReview();
    if (!$('#matchDialog').open) $('#matchDialog').showModal();
    return;
  }
  const sameSelection = current && current.fileIds.length === selected.length && current.fileIds.every((id) => state.selectedIds.has(id));
  if (current?.job && ['queued', 'running'].includes(current.job.state)) {
    if (!sameSelection) toast('An Auto Match batch is already running. Cancel it in Jobs before starting another.', 'error');
    renderMatchReview();
    if (!$('#matchDialog').open) $('#matchDialog').showModal();
    return;
  }
  if (sameSelection && current.job) {
    renderMatchReview();
    if (!$('#matchDialog').open) $('#matchDialog').showModal();
    return;
  }
  createMatchReview(selected);
  renderMatchReview();
  $('#matchDialog').showModal();
  await startMatchBatch();
}

async function searchMatches() {
  if (matchStarting || matchApplying) return;
  if (!validateMatchSelection()) return;
  if (state.matchReview?.job && ['queued', 'running'].includes(state.matchReview.job.state)) {
    toast('This Auto Match batch is still running. Cancel it in Jobs before retrying.', 'error');
    return;
  }
  createMatchReview([...state.selectedIds]);
  renderMatchReview();
  await startMatchBatch();
}

async function startMatchBatch() {
  const review = state.matchReview;
  if (!review) return;
  matchStarting = true;
  renderMatchReview();
  showActivityJobs();
  const { job, progress } = await startJob(() => window.musicApp.match.startBatch(review.fileIds), `Starting Auto Match for ${review.fileIds.length} track(s)…`);
  matchStarting = false;
  if (!job || state.matchReview !== review) { renderMatchReview(); return; }
  const latestJob = review.job?.id === job.id ? review.job : job;
  review.jobId = latestJob.id; review.job = latestJob; review.providers = latestJob.providers || [];
  for (const provider of review.providers.filter((item) => !item.available)) {
    const key = `${job.id}:provider:${provider.providerId}`;
    if (!reportedProviderErrors.has(key)) {
      reportedProviderErrors.add(key);
      log(`${provider.displayName} unavailable: ${provider.reason}`, 'error');
    }
  }
  if (!progress) updateJob(latestJob);
  else renderMatchReview();
}

function syncMatchJob(job) {
  const review = state.matchReview;
  if (!review || (review.jobId && review.jobId !== job.id)) return;
  review.jobId = job.id; review.job = job; review.providers = job.providers || review.providers;
  for (const [fileId, status] of Object.entries(job.itemStatuses || {})) review.statuses[fileId] = status;
  for (const [fileId, result] of Object.entries(job.results || {})) {
    review.results.set(fileId, result);
    if (result.status === 'skip') {
      review.statuses[fileId] = 'skip';
      review.selections.delete(fileId);
    }
    for (const error of result.providerErrors || []) {
      const key = `${job.id}:${fileId}:${error.providerId}:${error.code}`;
      if (!reportedProviderErrors.has(key)) {
        reportedProviderErrors.add(key);
        issue(`${error.source} failed for ${metadataFor(fileId).title || 'untitled track'}: ${error.message}`, error.code);
      }
    }
  }
  renderMatchReview();
}

function renderProviderStatus() {
  const container = $('#providerStatus'); container.replaceChildren();
  const providers = state.matchReview?.providers || [];
  if (!providers.length) { container.textContent = 'Provider availability will appear when the batch starts.'; return; }
  for (const provider of providers) {
    const chip = document.createElement('span'); chip.className = `provider-chip${provider.available ? '' : ' unavailable'}`;
    chip.textContent = `${provider.displayName}: ${provider.available ? provider.mode === 'fingerprint' ? 'Fingerprint only' : 'Available' : 'Unavailable'}`;
    chip.title = provider.reason || '';
    container.append(chip);
  }
}

function renderMatchReview() {
  preserveMatchFocus(renderMetadataCandidates);
}

function renderMetadataCandidates() {
  const review = state.matchReview;
  if (!review) return;
  const job = review.job;
  if (lyricsReviewMode) return;
  $('#searchMatches').disabled = !state.selectedIds.size || matchStarting || matchApplying || ['queued', 'running'].includes(job?.state);
  $('#fingerprintMatch').disabled = review.statuses[review.activeFileId] === 'skip' || $('#fingerprintMatch').ariaBusy === 'true';
  $('#matchProgressText').textContent = `Processed ${job?.processed || 0} / ${job?.total || review.fileIds.length}`;
  $('#matchReviewedText').textContent = `Reviewed ${review.selections.size} / ${review.fileIds.length}`;
  renderProviderStatus();
  const tracks = $('#matchTrackList'); tracks.replaceChildren();
  for (const fileId of review.fileIds) {
    const metadata = metadataFor(fileId);
    const button = document.createElement('button'); button.type = 'button'; button.className = `match-track${review.activeFileId === fileId ? ' selected' : ''}`;
    button.dataset.focusKey = `track:${fileId}`;
    const name = document.createElement('span'); name.className = 'match-track-name'; name.textContent = metadata.title || getRecord(fileId)?.absolutePath?.split(/[\\/]/).pop() || 'Untitled track';
    const status = document.createElement('span'); status.className = 'match-track-status';
    const rawStatus = review.applied.has(fileId) ? 'applied' : review.selections.has(fileId) ? 'reviewed' : review.statuses[fileId] || 'pending';
    status.textContent = ({ pending: 'Pending', searching: 'Searching', matched: 'Matched', 'no-match': 'No Match', skip: 'Skip', failed: 'Failed', cancelled: 'Cancelled', applied: 'Applied', reviewed: 'Reviewed' })[rawStatus] || rawStatus;
    button.append(name, status);
    button.addEventListener('click', () => { review.activeFileId = fileId; renderMatchReview(); });
    tracks.append(button);
  }
  renderCandidates();
  $('#applyReviewedMatches').disabled = matchApplying || review.selections.size === 0;
}

function sortedCandidates(candidates) {
  const direction = matchSort.direction === 'asc' ? 1 : -1;
  return [...candidates].sort((left, right) => {
    const a = matchSort.column === 'matchScore' ? Number(left.matchScore) : String(left.source || '');
    const b = matchSort.column === 'matchScore' ? Number(right.matchScore) : String(right.source || '');
    return (typeof a === 'number' ? a - b : a.localeCompare(b, undefined, { sensitivity: 'base' })) * direction;
  });
}

function renderCandidates(emptyMessage) {
  const review = state.matchReview; const list = $('#candidateList'); list.replaceChildren();
  if (!review) return;
  const fileId = review.activeFileId; const result = review.results.get(fileId);
  const candidates = sortedCandidates(result?.candidates || []);
  const chosen = review.selections.get(fileId);
  selectedMatch = chosen?.candidate || null;
  $('#applyMatch').disabled = matchApplying || !chosen;
  if (!candidates.length) {
    const empty = document.createElement('p'); empty.className = 'empty-state';
    const status = review.statuses[fileId];
    empty.textContent = status === 'skip' ? 'Title, Artist, Album and Year are present. Search skipped.' : emptyMessage || (['pending', 'searching'].includes(status)
      ? `${status === 'pending' ? 'Waiting to search' : 'Searching providers'}…`
      : status === 'failed' ? 'This track failed. See Issues for details.' : 'No plausible match was found. The draft is unchanged.');
    list.append(empty); renderMatchComparison(); return;
  }
  for (const candidate of candidates) {
    const label = document.createElement('label');
    const isChosen = chosen?.candidate?.sourceId === candidate.sourceId && chosen?.candidate?.source === candidate.source;
    label.className = `candidate${isChosen ? ' selected' : ''}`; label.setAttribute('role', 'row');
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = `candidate-${fileId}`; radio.checked = isChosen; radio.setAttribute('aria-label', `Select ${candidate.title || 'candidate'} from ${candidate.source}`);
    radio.dataset.focusKey = `candidate:${fileId}:${candidate.source}:${candidate.sourceId}`;
    const selectionCell = document.createElement('span'); selectionCell.className = 'candidate-select'; selectionCell.setAttribute('role', 'cell'); selectionCell.append(radio);
    const values = [
      [candidate.title || '—', ''],
      [(candidate.artist || []).join('; ') || '—', ''],
      [candidate.album || '—', ''],
      [candidate.matchScore ?? '—', 'score'],
      [candidate.source || '—', 'source']
    ];
    label.append(selectionCell);
    for (const [value, className] of values) { const cell = document.createElement('span'); cell.className = className; cell.setAttribute('role', 'cell'); cell.textContent = value; cell.title = String(value); label.append(cell); }
    label.addEventListener('change', () => {
      const fields = new Set(candidateFields(candidate).map(([field]) => field));
      review.selections.set(fileId, { candidate, fields }); selectedMatch = candidate; renderMatchReview();
    });
    list.append(label);
  }
  renderMatchComparison();
}

function candidateFields(candidate) {
  const fields = [];
  const add = (field, label, value) => {
    if (value !== null && value !== undefined && value !== '' && (!Array.isArray(value) || value.length)) fields.push([field, label, value]);
  };
  add('title', 'Title', candidate.title);
  add('artist', 'Artist', candidate.artist);
  add('album', 'Album', candidate.album);
  add('date', 'Date', candidate.releaseDate);
  add('trackNumber', 'Track', candidate.trackNumber === null ? null : String(candidate.trackNumber));
  add('discNumber', 'Disc', candidate.discNumber === null ? null : String(candidate.discNumber));
  add('genre', 'Genre', candidate.genre ? [candidate.genre] : null);
  add('musicBrainzRecordingId', 'Recording ID', candidate.musicBrainzRecordingId);
  add('musicBrainzReleaseId', 'Release ID', candidate.releaseId);
  if (candidate.releaseId && candidate.artworkUrl?.startsWith('https://coverartarchive.org/')) add('artwork', 'Artwork', 'Cover Art Archive');
  return fields;
}

function renderMatchComparison() {
  const review = state.matchReview; const container = $('#matchComparison'); container.replaceChildren();
  const fileId = review?.activeFileId; const selection = fileId ? review.selections.get(fileId) : null;
  if (!selection) { const empty = document.createElement('p'); empty.className = 'empty-state'; empty.textContent = 'Select a candidate to compare current and proposed metadata.'; container.append(empty); return; }
  const header = document.createElement('div'); header.className = 'comparison-header';
  for (const text of ['', 'Field', 'Current', 'Proposed']) { const span = document.createElement('span'); span.textContent = text; header.append(span); }
  container.append(header);
  const current = metadataFor(fileId);
  for (const [field, label, value] of candidateFields(selection.candidate)) {
    const row = document.createElement('div'); row.className = 'comparison-row';
    const check = document.createElement('input'); check.type = 'checkbox'; check.checked = selection.fields.has(field); check.setAttribute('aria-label', `Apply ${label}`);
    check.addEventListener('change', () => check.checked ? selection.fields.add(field) : selection.fields.delete(field));
    const fieldName = document.createElement('span'); fieldName.textContent = label;
    const before = document.createElement('span'); before.className = 'current-value'; before.textContent = field === 'artwork' ? `${getRecord(fileId)?.artwork?.length || 0} embedded image(s)` : displayValue(current[field]); before.title = before.textContent;
    const after = document.createElement('span'); after.textContent = displayValue(value); after.title = after.textContent;
    row.append(check, fieldName, before, after); container.append(row);
  }
}

async function applySelection(fileId, selection) {
  const review = state.matchReview;
  const patch = Object.fromEntries(candidateFields(selection.candidate)
    .filter(([field]) => field !== 'artwork' && selection.fields.has(field))
    .map(([field, , value]) => [field, value]));
  applyDraftPatch(fileId, patch);
  if (selection.fields.has('artwork') && selection.candidate.releaseId) {
    const cover = await guarded(async () => unwrap(await window.musicApp.match.coverUrl(selection.candidate.releaseId)));
    if (cover?.url) {
      const staged = await guarded(async () => unwrap(await window.musicApp.artwork.stageRemote(cover.url)), 'Downloading reviewed Cover Art Archive suggestion…');
      if (staged && state.matchReview === review && getRecord(fileId)) setDraftArtwork(fileId, { mode: 'replace', ...staged });
    }
  }
  if (state.matchReview !== review) return false;
  const reviewed = await guarded(async () => unwrap(await window.musicApp.metadata.markReviewed(fileId)));
  if (!reviewed || state.matchReview !== review || !getRecord(fileId)) return false;
  if (getRecord(fileId).status?.reviewStatus !== 'reviewed') {
    replaceRecord(reviewed, false, false);
    renderSummary(fileId);
  }
  review.applied.add(fileId);
  return true;
}

async function applyMatch() {
  if (matchApplying) return;
  if (lyricsReviewMode) {
    const candidate = lyricsReviewSelections.get(lyricsReviewActiveId);
    if (!candidate || !lyricsReviewActiveId) return;
    applyLyricsCandidate(lyricsReviewActiveId, candidate, { reviewed: true });
    $('#matchDialog').close(); toast('Reviewed LRCLIB lyrics staged. Preview & Save remains required.'); return;
  }
  const review = state.matchReview; const fileId = review?.activeFileId; const selection = review?.selections.get(fileId);
  if (!fileId || !selection) return;
  matchApplying = true;
  renderMatchReview();
  try {
    if (!await applySelection(fileId, selection)) return;
    if (state.settings.enableLyricsLookup) await startLyricsBatch([fileId]);
    if (state.activeId === fileId) fillEditor(getRecord(fileId));
    toast('Reviewed metadata applied to this track draft.');
  } finally {
    matchApplying = false;
    renderSummary(); renderMatchReview();
  }
}

async function applyReviewedMatches() {
  if (matchApplying) return;
  if (lyricsReviewMode) {
    let applied = 0;
    for (const fileId of lyricsReviewFileIds()) {
      const candidate = lyricsReviewSelections.get(fileId); if (!candidate) continue;
      applyLyricsCandidate(fileId, candidate, { reviewed: true }); applied += 1;
    }
    $('#matchDialog').close(); toast(`Applied ${applied} reviewed lyrics match(es) to drafts.`, applied ? 'success' : 'error'); return;
  }
  const review = state.matchReview; if (!review?.selections.size) return;
  matchApplying = true;
  renderMatchReview();
  let applied = 0; const reviewedIds = [];
  try {
    for (const [fileId, selection] of [...review.selections]) {
      if (state.matchReview !== review) break;
      if (await applySelection(fileId, selection)) { applied += 1; reviewedIds.push(fileId); }
    }
    if (state.matchReview !== review) return;
    if (state.activeId && getRecord(state.activeId)) fillEditor(getRecord(state.activeId));
    toast(`Applied ${applied} reviewed match(es) to drafts. Preview & Save remains required.`, applied ? 'success' : 'error');
    if (reviewedIds.length && state.settings.enableLyricsLookup) await startLyricsBatch(reviewedIds);
  } finally {
    matchApplying = false;
    renderSummary(); renderMatchReview();
  }
}

async function fingerprintMatch() {
  const review = state.matchReview;
  const fileId = state.matchReview?.activeFileId || state.activeId;
  if (!fileId) return;
  const button = $('#fingerprintMatch');
  if (button.disabled) return;
  const label = button.querySelector('.button-label');
  const originalLabel = label.textContent;
  button.disabled = true; button.setAttribute('aria-busy', 'true'); label.textContent = 'Matching…';
  const loading = document.createElement('p'); loading.className = 'empty-state'; loading.textContent = 'Generating fingerprint and querying AcoustID…';
  $('#candidateList').replaceChildren(loading);
  try {
    const result = await guarded(async () => unwrap(await window.musicApp.match.fingerprint(fileId)), 'Generating Chromaprint fingerprint…');
    if (!result || state.matchReview !== review) return;
    const candidates = result.candidates || [];
    if (state.matchReview) {
      const existing = state.matchReview.results.get(fileId) || { fileId, candidates: [], providerErrors: [] };
      const identities = new Set(existing.candidates.map((item) => `${item.source}:${item.sourceId}`));
      for (const candidate of candidates) if (!identities.has(`${candidate.source}:${candidate.sourceId}`)) existing.candidates.push(candidate);
      existing.candidates.sort((left, right) => right.matchScore - left.matchScore);
      state.matchReview.results.set(fileId, existing);
      if (existing.candidates.length) state.matchReview.statuses[fileId] = 'matched';
      renderMatchReview();
    } else renderCandidates('No fingerprint match found. Your metadata draft is unchanged.');
    log(candidates.length ? `Fingerprint lookup returned ${candidates.length} recording candidate(s).` : 'No fingerprint match found.');
  } finally {
    button.disabled = state.matchReview?.statuses[state.matchReview.activeFileId] === 'skip';
    button.removeAttribute('aria-busy'); label.textContent = originalLabel;
  }
}

function resetRenamePreview() {
  currentRenamePreview = null;
  renamePreviewVersion += 1;
  $('#applyRename').disabled = true;
  const hint = document.createElement('p');
  hint.className = 'rename-empty muted';
  hint.textContent = 'Generate a preview to see the proposed filenames.';
  $('#renameList').replaceChildren(hint);
}

async function generateRename() {
  const button = $('#generateRename');
  if (button.disabled || !requireOutputFolder()) return;
  resetRenamePreview();
  const version = renamePreviewVersion;
  button.disabled = true;
  const preview = await guarded(async () => unwrap(await window.musicApp.rename.preview({ fileIds: [...state.selectedIds], template: $('#renameTemplate').value })), 'Generating rename preview…');
  button.disabled = false;
  if (!preview || version !== renamePreviewVersion || !$('#renameDialog').open) return;
  currentRenamePreview = preview;
  const list = $('#renameList'); list.replaceChildren();
  for (const item of preview.entries) {
    const row = document.createElement('div'); row.className = `rename-row${item.collision ? ' conflict' : ''}`;
    const from = document.createElement('span'); from.textContent = item.from.split(/[\\/]/).pop();
    const result = document.createElement('span'); result.className = 'rename-result';
    const name = document.createElement('span'); name.textContent = item.to.split(/[\\/]/).pop();
    result.append(name);
    if (item.collision) {
      const conflict = document.createElement('strong'); conflict.className = 'rename-conflict'; conflict.textContent = item.outputError?.message || 'Conflict';
      result.append(conflict);
    }
    row.append(from, icon('arrow'), result); list.append(row);
  }
  $('#applyRename').disabled = preview.blocked || !preview.entries.some((item) => item.changed);
}

async function applyRename() {
  if (!currentRenamePreview || $('#applyRename').disabled) return;
  const form = $('#renameDialog form');
  setDialogPending(form, true);
  const result = await guarded(async () => unwrap(await window.musicApp.rename.apply(currentRenamePreview.previewId)), 'Creating renamed Output copies…');
  setDialogPending(form, false);
  resetRenamePreview();
  if (result) {
    $('#renameDialog').close();
    log(`Created ${result.renamed.length} renamed Output copy/copies.`);
    if (!reportPublicationWarnings(result)) toast('Renamed copies created. Sources unchanged.', 'success');
  }
}

function setDialogPending(form, pending) {
  form.setAttribute('aria-busy', String(pending));
  for (const control of form.elements) control.disabled = pending;
}

async function reloadLibrary() {
  const records = await guarded(async () => unwrap(await window.musicApp.library.list())); if (!records) return;
  state.records = records.filter((record) => !state.hiddenRecordIds.has(record.fileId));
  state.selectedIds.clear(); state.activeId = null; state.sort = { ...DEFAULT_SORT }; state.currentPage = 1; state.pageSize = DEFAULT_PAGE_SIZE;
  renderSortHeaders(); renderSummary();
}

const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');

function renderTheme() {
  const preference = state.settings.theme;
  const theme = preference === 'system' ? (systemTheme.matches ? 'dark' : 'light') : preference;
  document.documentElement.dataset.theme = theme;
  const actionLabel = theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode';
  $('#themeButton').setAttribute('aria-label', actionLabel);
  $('#themeButton').title = actionLabel;
}

function applyTheme(theme) {
  systemTheme.removeEventListener('change', renderTheme);
  if (theme === 'system') systemTheme.addEventListener('change', renderTheme);
  renderTheme();
  guarded(async () => unwrap(await window.musicApp.app.setTheme(theme)));
}

async function toggleTheme() {
  const button = $('#themeButton');
  if (settingsError) {
    toast(settingsError.message, 'error');
    return;
  }
  button.disabled = true;
  const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  const settings = await guarded(async () => unwrap(await window.musicApp.settings.set({ theme })));
  if (settings) updateSettings(settings);
  button.disabled = false;
}

function renderSortHeaders() {
  for (const header of $$('.sort-header')) {
    const active = header.dataset.sort === state.sort.column;
    const direction = active ? state.sort.direction : null;
    header.setAttribute('aria-sort', direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : 'none');
    const indicator = header.querySelector('.sort-indicator');
    if (direction) indicator.replaceChildren(icon(direction === 'asc' ? 'up' : 'down'));
    else indicator.replaceChildren();
  }
}

function resetJobDisplay() {
  $('#currentOperation').hidden = true;
  $('#jobBadge').textContent = '(0)'; $('#jobTitle').textContent = 'Ready'; $('#jobProgress').value = 0;
  $('#jobProgressText').textContent = '0 / 0 tracks'; $('#jobCurrent').textContent = 'No active operation.'; $('#jobTiming').textContent = '';
  $('#savedLabel').textContent = 'Saved'; $('#conflictLabel').textContent = 'Conflict';
  $('#savedCount').textContent = '0'; $('#skippedCount').textContent = '0'; $('#failedCount').textContent = '0'; $('#jobConflictCount').textContent = '0';
  $('#noMatchCounter').hidden = true;
  $('#noMatchCount').textContent = '0';
  $('#skippedCounter').hidden = false;
  $('.result-counters').classList.remove('auto-apply-counters');
  $('#cancelJob').disabled = true;
}

function clearLogDisplay() {
  const empty = document.createElement('p'); empty.className = 'muted'; empty.textContent = 'No activity yet.';
  $('#logViewport').replaceChildren(empty); logRows = 0;
}

function resetTransientControls() {
  $('#globalSearch').value = ''; $('#listFilter').value = '';
  $$('.chip').forEach((chip) => setPressed(chip, chip.dataset.filter === 'all'));
  selectMetadataTab('basic');
  $$('.activity-tab').forEach((tab) => setPressed(tab, tab.dataset.activity === 'jobs'));
  $$('.activity-page').forEach((page) => page.classList.toggle('selected', page.dataset.activityPage === 'jobs'));
  $('#metadataForm').reset();
  $('#batchPanel').close(); $('#batchArtworkStatus').textContent = 'KEEP (no change)';
  for (const name of ['Artist', 'Album', 'Genre', 'Date']) {
    $(`#batch${name}Mode`).value = 'KEEP'; $(`#batch${name}Value`).value = ''; $(`#batch${name}Value`).disabled = true;
  }
  $('#cleanupStrings').checked = false; $('#findText').value = ''; $('#replaceText').value = ''; $('#sequentialTracks').checked = false; $('#startTrack').value = '1';
  $('#outputFolderError').hidden = true;
  table.viewport.scrollTo(0, 0);
}

function clearSessionDisplay(forImport = false) {
  state.hiddenRecordIds.clear();
  state.currentJob = null;
  jobStarts.clear();
  activeJobs.clear();
  cancellingJobs.clear();
  autoMatchBatch = null;
  state.isSaving = false;
  table.resetSelectionAnchor();
  state.records = []; state.selectedIds.clear(); state.activeId = null; state.drafts.clear(); state.artworkOperations.clear(); state.lyricsById.clear();
  state.batchArtworkOperation = null; state.search = ''; state.listFilter = ''; state.statusFilter = 'all'; state.sort = { ...DEFAULT_SORT };
  state.currentPage = 1;
  if (!forImport) state.pageSize = DEFAULT_PAGE_SIZE;
  state.issues = []; state.currentPreview = null; state.selectedCandidate = null;
  state.matchReview = null;
  state.allTracksMode = 'incomplete';
  autoMatchBatch?.snapshots.clear();
  reportedLyricsResults.clear();
  queuedLyricsIds.clear();
  lyricsRequests.clear();
  lyricsReviewSelections.clear(); lyricsReviewActiveId = null; lyricsReviewMode = false;
  if (!['queued', 'running'].includes(state.currentJob?.state)) state.currentJob = null;
  selectedMatch = null; resetRenamePreview(); previewAction = null; previewJobId = null; previewItemStatuses = new Map();
  resetTransientControls();
  if (state.currentJob) renderJob(state.currentJob);
  else resetJobDisplay();
  clearLogDisplay(); renderIssues(); renderSortHeaders(); renderSummary();
  if (!forImport) toast('Current session cleared. Files and saved metadata were not changed.');
}

function hasUnsavedChanges() {
  return state.drafts.size > 0 || [...state.artworkOperations.keys()].some((id) => hasArtworkChange(id))
    || Boolean(state.batchArtworkOperation);
}

async function confirmAction(title, message, action, allowSave = false) {
  const dialog = $('#confirmDialog');
  if (dialog.open) return 'cancel';
  $('#confirmTitle').textContent = title;
  $('#confirmMessage').textContent = message;
  $('#confirmAction').textContent = action;
  $('#saveBeforeExit').hidden = !allowSave;
  dialog.returnValue = '';
  const closed = new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
  dialog.showModal();
  await closed;
  return dialog.returnValue;
}

let exitAfterSave = false;
let closePending = false;

async function requestClose() {
  if (closePending || exitAfterSave) {
    await guarded(async () => unwrap(await window.musicApp.app.respondToClose(false)));
    return;
  }
  closePending = true;
  let approved = false;
  let exitItems = null;
  try {
    const status = await guarded(async () => unwrap(await window.musicApp.app.canClose()));
    if (state.isSaving || previewPending || status?.writing || $('#applyRename').closest('form').getAttribute('aria-busy') === 'true') {
      toast('Wait for the current write to finish before quitting.', 'error');
      return;
    }
    const busy = status?.busy || activeJobs.size || jobStarts.size || controlsLocked || importPending || lyricsRequests.size
      || matchStarting || matchApplying || artworkPending || outputPickerPending;
    const dirty = hasUnsavedChanges();
    if (!dirty && !busy && status) {
      approved = true;
      return;
    }
    const ids = [...new Set([...state.drafts.keys(), ...state.artworkOperations.keys()])].filter((id) => isDirty(id));
    const canSave = status && !busy && !document.querySelector('dialog[open]') && ids.length > 0
      && !state.batchArtworkOperation && ids.length <= MAX_BATCH_SAVE_TRACKS && ids.every((id) => getRecord(id));
    const message = [
      dirty ? 'Unsaved metadata and artwork drafts will be discarded.' : '',
      status?.credentialPending ? 'The pending credential check will be cancelled. Retry it on restart.' : '',
      busy ? 'Active tasks will be cancelled.' : '',
      !status ? 'The backend is unavailable. Check for unfinished work before quitting.' : ''
    ].filter(Boolean).join(' ');
    const choice = await confirmAction('Quit Tagify?', message, dirty ? 'Discard and quit' : 'Quit', canSave);
    approved = choice === 'confirm' && !state.isSaving;
    if (choice === 'save' && canSave) exitItems = batchSnapshot(ids);
  } finally {
    await guarded(async () => unwrap(await window.musicApp.app.respondToClose(approved)));
    closePending = false;
  }
  if (exitItems) await previewSave(false, exitItems);
}

async function finishExitSave(success) {
  if (!exitAfterSave) return;
  exitAfterSave = false;
  if (!success || hasUnsavedChanges()) return;
  if (state.currentPreview?.entries.some((entry) => previewItemStatuses.get(entry.fileId) !== 'saved')) return;
  const status = await guarded(async () => unwrap(await window.musicApp.app.canClose()));
  if (status && !status.busy && !status.writing && !hasUnsavedChanges()) {
    await window.musicApp.app.quitAfterSave();
  }
}

async function clearCurrentLibrary() {
  const result = await guarded(async () => unwrap(await window.musicApp.library.clear()));
  if (result?.cleared) {
    scanId++;
    clearSessionDisplay();
  }
}

function requestSessionClear() {
  if (hasUnsavedChanges() || activeJobs.size || logRows || state.issues.length) {
    $('#clearSessionMessage').textContent = 'This clears the library view, activity log and issues, and discards unsaved metadata and artwork drafts.';
    const dialog = $('#clearSessionDialog');
    dialog.returnValue = '';
    dialog.showModal();
  } else clearCurrentLibrary();
}

function setPressed(button, selected) {
  button.classList.toggle('selected', selected);
  button.setAttribute('aria-pressed', String(selected));
}

function selectMetadataTab(name) {
  for (const tab of $$('.tab')) {
    const selected = tab.dataset.tab === name;
    tab.classList.toggle('selected', selected);
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  for (const page of $$('.tab-page')) page.classList.toggle('selected', page.dataset.page === name);
  $('#editorScroll').scrollTo(0, 0);
}

function openBatchDialog() {
  const dialog = $('#batchPanel');
  if (!dialog.open) dialog.showModal();
}

function setInspectorExpanded(expanded) {
  $('#editorPanel').hidden = !expanded;
  const button = $('#toggleInspector');
  const label = expanded ? 'Collapse inspector' : 'Expand inspector';
  button.setAttribute('aria-expanded', String(expanded));
  button.setAttribute('aria-label', label);
  button.title = label;
}

function showActivityJobs() {
  setActivityExpanded(true);
  $('[data-activity="jobs"]').click();
}

function setActivityExpanded(expanded) {
  $('#activityPanel').hidden = !expanded;
  $('#activityButton').setAttribute('aria-expanded', String(expanded));
}

function syncCommands() {
  const query = $('#commandQuery').value.trim().toLowerCase();
  const commands = $$('#commandList [data-command]');
  for (const button of $$('[data-command]')) button.disabled = document.getElementById(button.dataset.command).disabled;
  for (const button of commands) button.hidden = !button.textContent.toLowerCase().includes(query);
  $('#commandsEmpty').hidden = commands.some((button) => !button.hidden);
}

function openCommands() {
  if ($('dialog[open]')) return;
  $('#commandQuery').value = '';
  syncCommands();
  $('#commandsDialog').showModal();
}

function selectSettingsPage(name) {
  for (const button of $$('[data-settings-tab]')) setPressed(button, button.dataset.settingsTab === name);
  for (const page of $$('[data-settings-page]')) page.hidden = page.dataset.settingsPage !== name;
  $('.settings-scroll').scrollTop = 0;
}

function bindActionMenu(button, menu) {
  const enabledItems = () => [...menu.querySelectorAll('button:not(:disabled)')];
  const close = (restoreFocus = false) => {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus();
  };
  const open = () => {
    table.dismissTrackMenu();
    menu.hidden = false;
    const { right, bottom } = button.getBoundingClientRect();
    menu.style.left = `${Math.max(6, Math.min(right - menu.offsetWidth, innerWidth - menu.offsetWidth - 6))}px`;
    menu.style.top = `${Math.max(6, Math.min(bottom + 3, innerHeight - menu.offsetHeight - 6))}px`;
    button.setAttribute('aria-expanded', 'true');
    enabledItems()[0]?.focus();
  };
  button.addEventListener('click', () => menu.hidden ? open() : close(true));
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    open();
    if (event.key === 'ArrowUp') enabledItems().at(-1)?.focus();
  });
  menu.addEventListener('click', (event) => { if (event.target.closest('button')) close(true); }, true);
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      close(true);
      return;
    }
    const items = enabledItems();
    const index = items.indexOf(event.target);
    const next = {
      ArrowUp: (index + items.length - 1) % items.length,
      ArrowDown: (index + 1) % items.length,
      Home: 0,
      End: items.length - 1
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!menu.contains(event.target) && !button.contains(event.target)) close();
  });
  window.addEventListener('resize', () => close(true));
  window.addEventListener('blur', () => close());
}

function renderWorkerStatus(worker) {
  const unavailable = !worker.ready && !worker.starting;
  const indicator = icon(unavailable ? 'issue' : 'dot');
  if (!unavailable) indicator.classList.add('worker-dot');
  const label = document.createElement('span');
  label.textContent = worker.starting ? worker.message : worker.ready ? 'Metadata worker ready' : 'Metadata worker unavailable';
  label.title = worker.message || '';
  const status = $('#workspaceStatus');
  status.classList.toggle('worker-ready', worker.ready);
  status.classList.toggle('worker-unavailable', unavailable);
  status.replaceChildren(indicator, label);
  if (worker.starting || !worker.message) return;
  if (worker.ready) {
    log(worker.message);
    reportRecovery(worker.recovery, true);
  }
  else issue(worker.message, worker.code || 'WORKER_UNAVAILABLE');
}

function bindEvents() {
  bindActionMenu($('#selectionButton'), $('#selectionMenu'));
  bindActionMenu($('#matchButton'), $('#matchMenu'));
  $('#toggleInspector').addEventListener('click', () => setInspectorExpanded($('#editorPanel').hidden));
  $('#commandsButton').addEventListener('click', openCommands);
  $('#commandQuery').addEventListener('input', syncCommands);
  $('#commandQuery').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    $('#commandList button:not([hidden]):not(:disabled)')?.click();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'k' || (!event.ctrlKey && !event.metaKey) || $('dialog[open]')) return;
    event.preventDefault();
    openCommands();
  });
  for (const button of $$('[data-command]')) {
    button.addEventListener('click', () => {
      const target = document.getElementById(button.dataset.command);
      if (target.disabled) return;
      button.closest('dialog')?.close();
      target.click();
    });
  }
  $('#filterListButton').addEventListener('click', () => $('#listFilterDialog').showModal());
  $('#resetListFilter').addEventListener('click', () => {
    $('#listFilter').value = '';
    state.listFilter = '';
    goToPage(1);
    $('#listFilter').focus();
  });
  $('#resetFilters').addEventListener('click', () => {
    $('#globalSearch').value = ''; $('#listFilter').value = '';
    state.search = ''; state.listFilter = '';
    $('[data-filter="all"]').click();
    goToPage(1);
    $('#globalSearch').focus();
  });
  $('#deselectButton').addEventListener('click', () => {
    state.selectedIds.clear();
    table.resetSelectionAnchor();
    renderSummary();
  });
  $('#importFilesButton').addEventListener('click', () => importSelection('files')); $('#importFolderButton').addEventListener('click', () => importSelection('folder'));
  $('#clearButton').addEventListener('click', requestSessionClear);
  $('#clearSessionDialog').addEventListener('close', (event) => {
    if (event.target.returnValue === 'clear') clearCurrentLibrary();
  });
  $('#globalSearch').addEventListener('input', (event) => { state.search = event.target.value; goToPage(1); });
  $('#listFilter').addEventListener('input', (event) => { state.listFilter = event.target.value; goToPage(1); });
  $('#showImportedTracks').addEventListener('change', (event) => {
    setAllTracksMode(event.target.checked ? 'imported' : 'no-match');
  });
  $('#filterChips').addEventListener('click', (event) => {
    const chip = event.target.closest('.chip'); if (!chip) return;
    $$('.chip').forEach((item) => setPressed(item, item === chip));
    if (setStatusFilter(chip.dataset.filter)) {
      table.resetSelectionAnchor();
      table.viewport.scrollTop = 0;
    }
    renderSummary();
  });
  $$('.sort-header').forEach((button) => button.addEventListener('click', (event) => {
    if (event.target.closest('.column-resizer')) return;
    const column = button.dataset.sort;
    state.sort = { column, direction: state.sort.column === column && state.sort.direction === 'asc' ? 'desc' : 'asc' };
    renderSortHeaders(); renderSummary();
  }));
  $('#selectAll').addEventListener('change', () => table.togglePageSelection());
  $('#firstPage').addEventListener('click', () => goToPage(1));
  $('#previousPage').addEventListener('click', () => goToPage(state.currentPage - 1));
  $('#nextPage').addEventListener('click', () => goToPage(state.currentPage + 1));
  $('#lastPage').addEventListener('click', () => goToPage(paginationFor().totalPages));
  $('#pageSize').addEventListener('change', (event) => {
    const firstVisibleIndex = (state.currentPage - 1) * state.pageSize;
    state.pageSize = Number(event.target.value);
    state.currentPage = Math.floor(firstVisibleIndex / state.pageSize) + 1;
    table.viewport.scrollTop = 0;
    renderSummary();
  });
  $('#themeButton').addEventListener('click', toggleTheme);
  for (const picker of $$('#outputFolderButton, [data-output-picker]')) picker.addEventListener('click', chooseOutputFolder);
  for (const tab of $$('[data-settings-tab]')) tab.addEventListener('click', () => selectSettingsPage(tab.dataset.settingsTab));
  $('#clearCache').addEventListener('click', clearCache);
  $('#diagnosticsButton').addEventListener('click', showDiagnostics);
  $('#aboutDiagnostics').addEventListener('click', showDiagnostics);
  $('#copyDiagnostics').addEventListener('click', async () => {
    const copied = await guarded(async () => {
      await window.musicApp.system.copyText(diagnosticSummary);
      return true;
    });
    if (copied) toast('Diagnostics copied.', 'success');
  });
  $('#whatsNew').addEventListener('click', showChangelog);
  $('#appLicense').addEventListener('click', () => showLicense('GNU General Public License', './license.txt'));
  $('#thirdPartyLicenses').addEventListener('click', showThirdPartyLicenses);
  $('#helpButton').addEventListener('click', () => showInfo('Help', window.musicApp.documentation.help));
  $('#aboutButton').addEventListener('click', () => $('#aboutDialog').showModal());
  $('#openRepository').addEventListener('click', () => guarded(async () => unwrap(await window.musicApp.app.openRepository())));
  $('#settingsButton').addEventListener('click', () => {
    selectSettingsPage('library');
    populateSettings();
    $('#settingsDialog').showModal();
    if (settingsError) {
      selectSettingsPage('application');
      toast(settingsError.message, 'error');
    }
  });
  $('#openDataDirectory').addEventListener('click', () => guarded(async () => unwrap(await window.musicApp.app.openDataDirectory())));
  $('#resetSettings').addEventListener('click', resetSettings);
  $('#saveSettings').addEventListener('click', saveSettings); $('#saveButton').addEventListener('click', () => previewSave());
  $('#artworkButton').addEventListener('click', () => state.selectedIds.size > 1 ? stageBatchArtwork() : stageArtwork()); $('#replaceArtwork').addEventListener('click', stageArtwork); $('#removeArtwork').addEventListener('click', removeArtwork);
  $('#batchButton').addEventListener('click', openBatchDialog);
  ['Artist', 'Album', 'Genre', 'Date'].forEach((name) => $(`#batch${name}Mode`).addEventListener('change', (event) => { const input = $(`#batch${name}Value`); input.disabled = event.target.value !== 'REPLACE'; input.placeholder = event.target.value === 'CLEAR' ? '(will clear field)' : ''; }));
  $('#batchArtworkReplace').addEventListener('click', stageBatchArtwork); $('#batchArtworkRemove').addEventListener('click', removeBatchArtwork);
  $('#previewDialog').addEventListener('close', () => { exitAfterSave = false; });
  $('#previewBatch').addEventListener('click', () => previewSave(true)); $('#confirmSave').addEventListener('click', confirmPreview);
  $('#cancelJob').addEventListener('click', async () => {
    const job = state.currentJob;
    if (!job) return;
    cancellingJobs.add(job.id);
    renderJob(job);
    const result = await guarded(async () => unwrap(await window.musicApp.jobs.cancel(job.id)));
    if (!result?.canceled) {
      cancellingJobs.delete(job.id);
      if (state.currentJob?.id === job.id) renderJob(state.currentJob);
    }
  });
  $('#manualMatch').addEventListener('click', openMatchReview); $('#autoApplyMatch').addEventListener('click', startAutoMatch);
  $('#searchMatches').addEventListener('click', searchMatches); $('#fingerprintMatch').addEventListener('click', fingerprintMatch); $('#applyMatch').addEventListener('click', applyMatch); $('#applyReviewedMatches').addEventListener('click', applyReviewedMatches);
  $('#searchLyrics').addEventListener('click', () => searchLyrics());
  $('#reviewLyrics').addEventListener('click', openLyricsReview);
  $('#keepExistingLyrics').addEventListener('click', async () => {
    const id = state.activeId;
    if (!id) return;
    const draft = state.drafts.get(id);
    if (draft && ('lyrics' in draft || 'syncedLyrics' in draft) &&
      await confirmAction('Restore embedded lyrics?', 'This discards pending edits to Plain and Synced lyrics.', 'Restore lyrics') !== 'confirm') return;
    if (state.activeId !== id) return;
    const record = getRecord(id);
    setDraftField(state.activeId, 'lyrics', record.metadata?.lyrics || ''); setDraftField(state.activeId, 'syncedLyrics', record.metadata?.syncedLyrics || '');
    const info = lyricsInfo(state.activeId); info.status = 'found'; info.source = 'Embedded'; info.reason = 'Existing embedded lyrics will be kept.'; info.reviewing = false;
    fillEditor(record); toast('Existing embedded lyrics kept.');
  });
  $('#clearLyrics').addEventListener('click', async () => {
    const fileId = state.activeId;
    if (!fileId) return;
    const metadata = metadataFor(fileId);
    if (metadata.lyrics || metadata.syncedLyrics) {
      const dialog = $('#clearLyricsDialog');
      dialog.returnValue = '';
      dialog.showModal();
      await new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
      if (dialog.returnValue !== 'clear' || state.activeId !== fileId) return;
    }
    setDraftField(fileId, 'lyrics', ''); setDraftField(fileId, 'syncedLyrics', '');
    const info = lyricsInfo(fileId); info.status = 'found'; info.source = 'Manual'; info.reason = 'Lyrics removal is staged for the Output copy.'; info.reviewing = false;
    fillEditor(getRecord(fileId));
  });
  $$('.lyrics-kind').forEach((button) => button.addEventListener('click', () => selectLyricsKind(button.dataset.lyricsKind)));
  $('.lyrics-kind-tabs').addEventListener('keydown', (event) => {
    const buttons = $$('.lyrics-kind');
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : 1 - buttons.indexOf(event.target);
    if (!buttons[index]) return;
    event.preventDefault();
    buttons[index].focus();
    selectLyricsKind(buttons[index].dataset.lyricsKind);
  });
  $$('.match-sort').forEach((button) => button.addEventListener('click', () => {
    if (lyricsReviewMode) { renderLyricsMatchReview(); return; }
    const column = button.dataset.matchSort;
    matchSort = { column, direction: matchSort.column === column && matchSort.direction === 'desc' ? 'asc' : 'desc' };
    for (const item of $$('.match-sort')) {
      const active = item.dataset.matchSort === column;
      const indicator = item.querySelector('.sort-indicator');
      if (active) indicator.replaceChildren(icon(matchSort.direction === 'asc' ? 'up' : 'down'));
      else indicator.replaceChildren();
      item.setAttribute('aria-sort', active ? matchSort.direction === 'asc' ? 'ascending' : 'descending' : 'none');
    }
    renderCandidates();
  }));
  $('#matchDialog').addEventListener('close', () => {
    if (!lyricsReviewMode && state.matchReview?.job && ['queued', 'running'].includes(state.matchReview.job.state)) log('Metadata Match Review closed; Auto Match continues in Jobs and can be cancelled there.');
    if (lyricsReviewMode) { setMatchDialogMode('metadata'); if (state.matchReview) renderMatchReview(); }
  });
  $('#renameButton').addEventListener('click', () => { resetRenamePreview(); $('#renameDialog').showModal(); });
  $('#renameTemplate').addEventListener('input', resetRenamePreview);
  $('#generateRename').addEventListener('click', generateRename);
  $('#applyRename').addEventListener('click', applyRename);
  for (const dialog of [$('#renameDialog'), $('#settingsDialog')]) {
    dialog.addEventListener('cancel', (event) => {
      if (dialog.querySelector('form').getAttribute('aria-busy') === 'true') event.preventDefault();
    });
  }
  $('#revealButton').addEventListener('click', () => revealTrack(state.activeId));
  $('#copyTechnicalFromTab').addEventListener('click', () => $('#copyTechnical').click());
  $('#copyTechnical').addEventListener('click', async () => {
    const fields = [...$('#technicalList').children];
    const details = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const label = fields[index].textContent;
      if (label === 'File path') continue;
      details.push(`${label}: ${fields[index + 1].textContent}`);
    }
    try { await window.musicApp.system.copyText(details.join('\n')); toast('Technical information copied.'); }
    catch { toast('Clipboard access is unavailable.', 'error'); }
  });
  $('#clearLogs').addEventListener('click', async () => {
    if (logRows && await confirmAction('Clear activity log?', 'This removes the displayed log entries.', 'Clear log') !== 'confirm') return;
    clearLogDisplay();
    toast('Activity log cleared.');
  });
  $('#activityButton').addEventListener('click', () => setActivityExpanded($('#activityPanel').hidden));
  $('#collapseActivity').addEventListener('click', () => {
    setActivityExpanded(false);
    $('#activityButton').focus();
  });
  $$('.activity-tab').forEach((button) => button.addEventListener('click', () => {
    $$('.activity-tab').forEach((item) => setPressed(item, item === button));
    $$('.activity-page').forEach((page) => page.classList.toggle('selected', page.dataset.activityPage === button.dataset.activity));
  }));
  $$('.tab').forEach((button) => button.addEventListener('click', () => selectMetadataTab(button.dataset.tab)));
  $('#editorTabs').addEventListener('keydown', (event) => {
    const tabs = $$('.tab');
    const index = tabs.indexOf(event.target);
    const next = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectMetadataTab(tabs[next].dataset.tab);
    tabs[next].focus();
  });
  $('#metadataForm').addEventListener('input', (event) => {
    const input = event.target.closest('[name]'); if (!input || !state.activeId) return;
    const field = input.dataset.mirror || input.name.replace(/_copy$/, ''); setDraftField(state.activeId, field, fromField(field, input.value));
    for (const mirror of $$(`[data-mirror="${field}"], [name="${field}"]`)) if (mirror !== input) mirror.value = input.value;
    if (field === 'lyrics' || field === 'syncedLyrics') {
      const info = lyricsInfo(state.activeId); info.source = 'Manual'; info.status = 'found'; info.reason = 'Manually edited; pending Preview & Save.';
      renderLyrics(getRecord(state.activeId));
    }
    renderSummary(state.activeId);
  });
}

async function clearCache() {
  if (await confirmAction('Clear cache?', 'Remove grid thumbnails, cached provider and lyrics searches, and the SQLite scan cache. The current library, drafts, staged artwork, settings and audit history are kept.', 'Clear cache') !== 'confirm') return;
  if (table.artwork.loading || activeJobs.size || jobStarts.size || controlsLocked || state.isSaving) {
    toast('Wait for active tasks to finish before clearing the cache.', 'error');
    return;
  }
  const form = $('#settingsDialog form');
  setDialogPending(form, true);
  const result = await guarded(async () => unwrap(await window.musicApp.app.clearCache()));
  setDialogPending(form, false);
  if (!result) return;
  table.artwork.cache.clear();
  table.renderRows(true);
  toast(`Cache cleared. Removed ${result.records} cached library records.`, 'success');
}

let diagnosticSummary = '';

async function showDiagnostics() {
  const data = await guarded(async () => unwrap(await window.musicApp.app.diagnostics()));
  if (!data || !application) return;
  const configured = (value) => value == null ? 'Unverified' : value ? 'Configured' : 'Unavailable';
  const availability = (value) => value == null ? 'Unverified' : value ? 'Available' : 'Unavailable';
  const worker = data.worker;
  const summary = [
    `${application.name} v${application.version} · ${application.identifier}`,
    `${data.platform} · ${data.architecture} · Tauri ${application.runtime}`,
    `Backend · Available`,
    `Metadata worker · ${availability(worker.ready)}${worker.version ? ' · v' + worker.version : ''}`,
    `Mutagen · ${worker.mutagen || 'Unavailable'}`,
    `fpcalc · ${availability(data.fpcalc)}`,
    `Discogs · ${configured(data.discogs)}`,
    `AcoustID · ${configured(data.acoustId)}`,
    'MusicBrainz, iTunes, Deezer and LRCLIB · No credentials required',
    'Provider connections · Unverified',
    `Recent issues · ${state.issues.length}`
  ];
  diagnosticSummary = summary.join('\n');
  showInfo('Diagnostics', diagnosticSummary);
  const path = document.createElement('p');
  path.textContent = `Application data directory (local only) · ${data.dataDir}`;
  $('#infoContent').append(path);
  $('#copyDiagnostics').hidden = false;
}

function showInfo(title, text) {
  const content = $('#infoContent');
  content.replaceChildren();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const heading = line.startsWith('### ');
    const paragraph = document.createElement(heading ? 'h3' : 'p');
    paragraph.textContent = line.replace(/^### /, '').replaceAll('**', '');
    content.append(paragraph);
  }
  $('#infoTitle').textContent = title;
  $('#copyDiagnostics').hidden = true;
  $('#infoDialog').showModal();
  content.scrollTop = 0;
}

function showChangelog() {
  const releases = [...window.musicApp.documentation.releases];
  const current = releases.findIndex((entry) => entry.version === application?.version);
  if (current > 0) releases.unshift(...releases.splice(current, 1));
  const text = releases.map(({ version, date, body }) =>
    `### v${version}${date ? ' · ' + date : ''}\n${body}`).join('\n');
  showInfo('What’s New', text);
}

function showThirdPartyLicenses() {
  return showLicense('Third-party Licenses', './third-party-licenses.txt');
}

async function showLicense(title, resource) {
  showInfo(title, '');
  const notice = document.createElement('pre');
  notice.className = 'license-notice';
  notice.setAttribute('role', 'region');
  notice.setAttribute('aria-label', 'License text');
  notice.tabIndex = 0;
  notice.textContent = 'Loading license notices…';
  $('#infoContent').append(notice);
  try {
    const response = await fetch(resource);
    if (!response.ok) throw new Error('License resource unavailable');
    notice.textContent = await response.text();
  } catch {
    notice.textContent = 'The bundled license text could not be opened.';
  }
}

function populateSettings() {
  $('#themeSetting').value = state.settings.theme;
  $('#confirmImportSetting').checked = state.settings.confirmImport !== false;
  $('#recursiveSetting').checked = state.settings.recursiveImport;
  $('#fpcalcPath').value = state.settings.fpcalcPath || '';
  $('#acoustIdKey').value = '';
  $('#discogsToken').value = '';
  renderCredentialStatus();
  for (const name of ['enableLyricsLookup', 'preferSyncedLyrics', 'preserveExistingLyrics', 'exportLrcSidecar', 'requireLyricsReview']) $(`#${name}`).checked = state.settings[name] !== false;
}

function renderCredentialStatus() {
  for (const [selector, key] of [['#acoustIdKey', 'acoustIdApiKey'], ['#discogsToken', 'discogsToken']]) {
    $(selector).placeholder = state.settings[key] === null ? 'Status unverified'
      : state.settings[key] ? 'Configured · unchanged when blank' : 'Unchanged when blank';
  }
  $('#providerCredentialsNote').textContent = state.settings.credentialError?.message
    || 'Credentials are optional and saved in the system credential store.';
}

async function resetSettings() {
  if (settingsError) {
    toast(settingsError.message, 'error');
    return;
  }
  if (await confirmAction('Restore default settings?', 'Reset appearance, library and lyrics preferences. Provider credentials, fpcalc, your library, drafts and Output Folder are kept.', 'Restore defaults') !== 'confirm') return;
  const form = $('#settingsDialog form');
  setDialogPending(form, true);
  const settings = await guarded(async () => unwrap(await window.musicApp.settings.reset()));
  setDialogPending(form, false);
  if (!settings) return;
  updateSettings(settings);
  populateSettings();
  toast('Default settings restored.', 'success');
}

function updateSettings(settings) {
  settingsError = null;
  state.settings = settings;
  applyTheme(settings.theme);
  const record = getRecord(state.activeId);
  if (record) renderLyrics(record);
}

async function saveSettings() {
  const form = $('#settingsDialog form');
  if ($('#saveSettings').disabled) return;
  if (settingsError) {
    toast(settingsError.message, 'error');
    return;
  }
  const patch = {
    theme: $('#themeSetting').value,
    recursiveImport: $('#recursiveSetting').checked,
    confirmImport: $('#confirmImportSetting').checked,
    fpcalcPath: $('#fpcalcPath').value
  };
  for (const name of ['enableLyricsLookup', 'preferSyncedLyrics', 'preserveExistingLyrics', 'exportLrcSidecar', 'requireLyricsReview']) patch[name] = $(`#${name}`).checked;
  if ($('#acoustIdKey').value) patch.acoustIdApiKey = $('#acoustIdKey').value;
  if ($('#discogsToken').value) patch.discogsToken = $('#discogsToken').value;
  setDialogPending(form, true);
  const settings = await guarded(async () => {
    const response = await window.musicApp.settings.set(patch);
    const outcomes = response?.error?.details?.credentialOutcomes;
    if (outcomes) {
      for (const [selector, key] of [['#acoustIdKey', 'acoustIdApiKey'], ['#discogsToken', 'discogsToken']]) {
        if (outcomes[key] !== 'saved') continue;
        state.settings[key] = '••••••••';
        $(selector).value = '';
        $(selector).placeholder = 'Configured · unchanged when blank';
      }
      $('#providerCredentialsNote').textContent = response.error.message;
    }
    return unwrap(response);
  });
  setDialogPending(form, false);
  if (!settings) { $('#saveSettings').focus(); return; }
  updateSettings(settings);
  populateSettings();
  $('#settingsDialog').close();
  toast('Settings saved.', 'success');
}

async function initialize() {
  for (const marker of $$('.status-dot')) marker.append(icon('dot'));
  renderSortHeaders(); renderIssues(); renderOutputFolder(); renderSummary();
  // An event received during app:status takes precedence over its snapshot.
  let receivedWorkerStatus = false;
  window.musicApp.events.onWorkerStatus((worker) => {
    receivedWorkerStatus = true;
    renderWorkerStatus(worker);
  });
  window.musicApp.app.onCloseRequested(requestClose);
  const status = await guarded(async () => unwrap(await window.musicApp.app.status()));
  if (status) {
    application = status.application;
    if (application) {
      $('#appVersion').textContent = `v${application.version}`;
      $('#aboutName').textContent = `${application.name} v${application.version}`;
      $('#aboutDescription').textContent = application.description;
      const release = window.musicApp.documentation.releases.find((entry) => entry.version === application.version);
      if (release?.date) {
        $('#aboutRelease').textContent = `Released ${release.date}`;
        $('#aboutRelease').hidden = false;
      }
      $('#aboutAuthor').textContent = `Developed by ${application.author}`;
      $('#aboutLicense').textContent = `License: ${application.license}`;
      $('#aboutCopyright').textContent = application.copyright;
    }
    if (status.settings) state.settings = status.settings;
    settingsError = status.settingsError;
    if (settingsError) {
      state.settings = { theme: 'dark', confirmImport: true, enableLyricsLookup: false };
      issue(status.settingsError.message, status.settingsError.code);
      toast(status.settingsError.message, 'error');
    }
    state.outputFolder = status.outputFolder || '';
    renderOutputFolder();
  }
  if (!receivedWorkerStatus) renderWorkerStatus(status?.worker || { ready: false });
  applyTheme(state.settings.theme);
  document.documentElement.classList.remove('initializing');
  bindEvents();
  if (status?.settings) {
    // An OS authorization prompt can outlive startup. Keep the editor usable
    // and apply only credential status, preserving any newer preferences.
    const initialSettings = state.settings;
    guarded(async () => {
      const result = unwrap(await window.musicApp.settings.get());
      if (state.settings !== initialSettings) return;
      for (const key of ['acoustIdApiKey', 'discogsToken', 'credentialError']) state.settings[key] = result[key];
      renderCredentialStatus();
    });
  }
  await reloadLibrary();
  window.musicApp.jobs.onProgress(updateJob);
  window.musicApp.match.onDraftProposal(acceptMatchDraft);
  window.musicApp.library.onRecordUpdated((update) => {
    const record = update?.record || update;
    if (!record?.fileId) return;
    replaceRecord(record, update?.record ? update.clearDraft === true : true, false);
    if (!matchesCurrentStatus(record)) removeHiddenSelection(record.fileId);
    renderSummary();
    if (state.activeId === record.fileId && getRecord(record.fileId)) fillEditor(record);
  });
  window.musicApp.library.onRefresh(reloadLibrary);
  window.musicApp.events.onWorkerEvent((event) => {
    if (event.event !== 'scan-progress' || event.scanId !== scanId || !controlsLocked || activeJobs.size) return;
    $('#jobTitle').textContent = 'Scanning library…';
    $('#jobProgress').value = event.total ? event.processed / event.total * 100 : 0;
    $('#jobProgressText').textContent = `${event.processed} / ${event.total} tracks`;
    $('#jobCurrent').textContent = event.path;
  });
  window.musicApp.events.onDiagnostic((entry) => { if (entry.message) log(entry.message); });
}

initialize();
