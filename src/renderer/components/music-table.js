import { isDirty, metadataFor, state } from '../state/app-state.js';
import { recordStatus } from '../state/record-status.mjs';
import { filenameFor } from '../state/sort-records.mjs';
import { icon } from './icons.js';

const COLUMN_WIDTHS_KEY = 'music-metadata-editor.column-widths.v1';
export const COLUMN_DEFINITIONS = Object.freeze([
  { key: 'filename', className: 'filename-cell', minWidth: 120, defaultWidth: 125, alignment: 'left', resizable: true },
  { key: 'title', className: 'title-cell', minWidth: 96, defaultWidth: 174, alignment: 'left', resizable: true },
  { key: 'artist', className: 'artist-cell', minWidth: 88, defaultWidth: 108, alignment: 'left', resizable: true },
  { key: 'album', className: 'album-cell', minWidth: 96, defaultWidth: 138, alignment: 'left', resizable: true },
  { key: 'year', className: 'year-cell', minWidth: 58, defaultWidth: 60, alignment: 'center', resizable: true },
  { key: 'genre', className: 'genre-cell', minWidth: 72, defaultWidth: 86, alignment: 'center', resizable: true },
  { key: 'track', className: 'track-cell', minWidth: 61, defaultWidth: 64, alignment: 'center', resizable: true },
  { key: 'duration', className: 'duration-cell', minWidth: 65, defaultWidth: 74, alignment: 'center', resizable: true },
  { key: 'completed', className: 'completed-cell', minWidth: 72, defaultWidth: 102, alignment: 'center', resizable: true }
]);
const COLUMN_BY_KEY = new Map(COLUMN_DEFINITIONS.map((column) => [column.key, column]));
const SELECT_COLUMN_WIDTH = 34;
const ID_COLUMN_WIDTH = 38;
const MAX_COLUMN_WIDTH = 1200;

function duration(seconds) {
  if (!seconds) return '—';
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

export function trackStatusBadge(record) {
  const status = recordStatus(record, isDirty(record.fileId, record));
  let tone = 'ready', glyph = 'pending', label = 'Ready';
  if (status.done) [tone, glyph, label] = ['done', 'check', 'Completed'];
  else if (status.error) [tone, glyph, label] = ['error', 'issue', 'Error'];
  else if (status.conflict) [tone, glyph, label] = ['conflict', 'conflict', 'Conflict'];
  else if (status.dirty) [tone, glyph, label] = ['dirty', 'edit', 'Modified'];
  const badge = document.createElement('span');
  badge.className = `track-status ${tone}`;
  badge.append(icon(glyph), label);
  return badge;
}

export class MusicTable {
  constructor(viewport, body, onSelection, onActivate) {
    this.viewport = viewport;
    this.body = body;
    this.header = viewport.querySelector('.table-header');
    this.onSelection = onSelection;
    this.onActivate = onActivate;
    this.overscan = 8;
    this.records = [];
    this.selectionAnchorId = null;
    this.columnWidths = this.loadColumnWidths();
    this.applyColumnWidths();
    this.setupColumnResizing();
    viewport.addEventListener('scroll', () => this.renderRows());
    new ResizeObserver(() => this.renderRows()).observe(viewport);
  }

  loadColumnWidths() {
    try {
      const saved = JSON.parse(localStorage.getItem(COLUMN_WIDTHS_KEY) || '{}');
      return Object.fromEntries(Object.entries(saved).filter(([column, width]) => (
        COLUMN_BY_KEY.get(column)?.resizable
        && Number.isFinite(width)
        && width >= COLUMN_BY_KEY.get(column).minWidth
        && width <= MAX_COLUMN_WIDTH
      )));
    } catch {
      return {};
    }
  }

  applyColumnWidths() {
    for (const [column, width] of Object.entries(this.columnWidths)) {
      this.viewport.style.setProperty(`--column-${column}`, `${width}px`);
    }
    this.updateContentWidth();
  }

  updateContentWidth() {
    const width = COLUMN_DEFINITIONS
      .reduce((total, column) => total + (this.columnWidths[column.key] || column.defaultWidth), SELECT_COLUMN_WIDTH + ID_COLUMN_WIDTH);
    this.viewport.style.setProperty('--table-content-width', `${width}px`);
  }

  saveColumnWidths() {
    try { localStorage.setItem(COLUMN_WIDTHS_KEY, JSON.stringify(this.columnWidths)); } catch { /* Local persistence is optional. */ }
  }

  setupColumnResizing() {
    for (const handle of this.viewport.querySelectorAll('.column-resizer')) {
      const column = handle.dataset.column;
      const definition = COLUMN_BY_KEY.get(column);
      if (!definition?.resizable) continue;
      const header = handle.parentElement;
      let drag = null;
      const finish = () => {
        if (!drag) return;
        drag = null;
        handle.classList.remove('dragging');
        document.body.classList.remove('resizing-column');
        this.saveColumnWidths();
      };
      handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: header.getBoundingClientRect().width };
        handle.classList.add('dragging');
        document.body.classList.add('resizing-column');
        handle.setPointerCapture(event.pointerId);
      });
      handle.addEventListener('pointermove', (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const width = Math.min(MAX_COLUMN_WIDTH, Math.max(definition.minWidth, Math.round(drag.startWidth + event.clientX - drag.startX)));
        this.columnWidths[column] = width;
        this.viewport.style.setProperty(`--column-${column}`, `${width}px`);
        this.updateContentWidth();
      });
      handle.addEventListener('pointerup', (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
        finish();
      });
      handle.addEventListener('pointercancel', finish);
      handle.addEventListener('lostpointercapture', finish);
      handle.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); });
    }
  }

  render(derived, editedFileId) {
    const canUpdateRow = editedFileId && derived.page.startIndex === this.recordOffset
      && derived.records.length === this.records?.length
      && derived.records.every((record, index) => record === this.records[index]);
    this.records = derived.records;
    this.recordOffset = derived.page.startIndex;
    const rowHeight = this.rowHeight();
    if (canUpdateRow) {
      const row = [...this.body.children].find((element) => element.dataset.id === editedFileId);
      if (row) {
        const index = this.records.findIndex((record) => record.fileId === editedFileId);
        row.replaceWith(this.row(this.records[index], index, rowHeight));
      }
      return;
    }
    this.body.style.height = this.records.length ? `${this.records.length * rowHeight}px` : '';
    this.renderRows(true);
  }

  rowHeight() {
    return Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--height-track-row')) || 46;
  }

  renderRows(force = false) {
    const rowHeight = this.rowHeight();
    const headerHeight = this.header.offsetHeight;
    const scrollTop = Math.max(0, this.viewport.scrollTop - headerHeight);
    const start = Math.min(Math.max(0, this.records.length - 1), Math.max(0, Math.floor(scrollTop / rowHeight) - this.overscan));
    const count = Math.ceil(this.viewport.clientHeight / rowHeight) + this.overscan * 2;
    const end = Math.min(this.records.length, start + count);
    if (!force && this.renderedStart === start && this.renderedEnd === end) return;
    this.renderedStart = start;
    this.renderedEnd = end;
    const focused = document.activeElement;
    const focusedId = this.body.contains(focused) ? focused.closest('.table-row')?.dataset.id : null;
    this.body.replaceChildren();
    if (!this.records.length) {
      const empty = document.createElement('div'); empty.className = 'empty-state library-empty';
      const glyph = document.createElement('span'); glyph.className = 'empty-icon'; glyph.append(icon(state.records.length ? 'search' : 'library'));
      const heading = document.createElement('h2'); heading.textContent = state.records.length ? 'No matching tracks' : 'No tracks to display';
      const hint = document.createElement('p');
      hint.textContent = 'Import audio files or a folder to begin.';
      if (state.records.length) {
        hint.textContent = state.search || state.listFilter
          ? 'Try a different search or filter.'
          : 'Select a different workspace filter.';
      }
      empty.append(glyph, heading, hint);
      this.body.append(empty);
    }
    const fragment = document.createDocumentFragment();
    for (let index = start; index < end; index += 1) fragment.append(this.row(this.records[index], index, rowHeight));
    this.body.append(fragment);
    if (focusedId) {
      const row = this.body.querySelector(`[data-id="${CSS.escape(focusedId)}"]`);
      const control = row?.querySelector(focused.matches('input') ? 'input' : '.inspect-track');
      (control || this.viewport).focus({ preventScroll: true });
    }
  }

  row(record, index, rowHeight) {
    const metadata = metadataFor(record.fileId, record);
    const row = document.createElement('div');
    row.className = 'table-row';
    row.classList.toggle('selected', state.selectedIds.has(record.fileId));
    row.classList.toggle('inspected', state.activeId === record.fileId);
    row.role = 'row'; row.dataset.id = record.fileId; row.style.top = `${index * rowHeight}px`;
    row.setAttribute('aria-selected', String(state.selectedIds.has(record.fileId)));
    const selectCell = document.createElement('div'); selectCell.className = 'cell select-cell'; selectCell.role = 'cell';
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = state.selectedIds.has(record.fileId); checkbox.setAttribute('aria-label', `Select ${metadata.title || 'track'}`);
    checkbox.addEventListener('click', (event) => {
      event.stopPropagation();
      if (event.shiftKey && this.selectionAnchorId) this.selectRange(record.fileId, checkbox.checked);
      else this.toggle(record.fileId, checkbox.checked);
    });
    selectCell.append(checkbox); row.append(selectCell);
    const idCell = document.createElement('div'); idCell.className = 'cell id-cell'; idCell.role = 'cell'; idCell.textContent = String(this.recordOffset + index + 1); row.append(idCell);
    const values = {
      filename: filenameFor(record) || '—', title: metadata.title || '(Untitled)', artist: (metadata.artist || []).join('; ') || '—',
      album: metadata.album || '—', year: metadata.date || '—', genre: (metadata.genre || []).join('; ') || '—',
      track: metadata.trackNumber ? `${metadata.trackNumber}${metadata.trackTotal ? `/${metadata.trackTotal}` : ''}` : '—',
      duration: duration(record.durationSeconds)
    };
    for (const definition of COLUMN_DEFINITIONS) {
      const cell = document.createElement('div');
      cell.className = `cell ${definition.className} align-${definition.alignment}`; cell.role = 'cell';
      if (definition.key === 'completed') {
        const badge = trackStatusBadge(record);
        cell.title = badge.classList.contains('done') && record.lastOutputPath
          ? `Completed — ${record.lastOutputPath}` : badge.textContent;
        cell.append(badge);
      } else if (definition.key === 'title') {
        cell.classList.add('track-cell');
        const thumbnail = document.createElement('span'); thumbnail.className = 'track-thumbnail';
        const staged = state.artworkOperations.get(record.fileId);
        const url = staged?.mode === 'remove' ? '' : staged?.previewDataUrl || record.artwork?.[0]?.previewDataUrl;
        if (url) {
          const image = document.createElement('img'); image.src = url; image.alt = ''; thumbnail.append(image);
        } else thumbnail.append(icon('music'));
        const text = document.createElement('span'); text.className = 'track-text';
        const title = document.createElement('strong'); title.textContent = values.title;
        const filename = document.createElement('small'); filename.textContent = values.filename;
        text.append(title, filename);
        cell.append(thumbnail, text);
        cell.title = `${values.title}\n${values.filename}`;
      } else {
        const value = values[definition.key]; cell.title = value;
        if (definition.key === 'filename') {
          const inspect = document.createElement('button');
          inspect.className = 'inspect-track'; inspect.type = 'button';
          inspect.textContent = value;
          inspect.setAttribute('aria-label', `Inspect ${value}`);
          cell.append(inspect);
        } else cell.textContent = value;
      }
      row.append(cell);
    }
    row.addEventListener('click', (event) => {
      if (event.shiftKey) this.selectRange(record.fileId, true, !event.metaKey && !event.ctrlKey);
      else if (event.metaKey || event.ctrlKey) this.toggle(record.fileId, !state.selectedIds.has(record.fileId));
      else this.onActivate(record.fileId);
    });
    return row;
  }

  toggle(fileId, selected) {
    if (selected) state.selectedIds.add(fileId); else state.selectedIds.delete(fileId);
    this.selectionAnchorId = fileId;
    this.onSelection();
  }

  selectRange(fileId, selected, replace = false) {
    const start = this.records.findIndex((record) => record.fileId === this.selectionAnchorId);
    const end = this.records.findIndex((record) => record.fileId === fileId);
    if (start < 0 || end < 0) { this.toggle(fileId, selected); return; }
    if (replace) state.selectedIds.clear();
    const [from, to] = start <= end ? [start, end] : [end, start];
    for (let index = from; index <= to; index += 1) {
      if (selected) state.selectedIds.add(this.records[index].fileId);
      else state.selectedIds.delete(this.records[index].fileId);
    }
    this.onSelection();
  }

  resetSelectionAnchor() { this.selectionAnchorId = null; }
}
