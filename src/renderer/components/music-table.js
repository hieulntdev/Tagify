import { DEFAULT_PAGE_SIZE, getRecord, isDirty, metadataFor, state } from '../state/app-state.js';
import { canSelectTrack, recordStatus } from '../state/record-status.mjs';
import { filenameFor, gridStatus, gridTitle, gridTrackNumber } from '../state/sort-records.mjs';
import { icon } from './icons.js';
import { GridArtwork } from './grid-artwork.mjs';

const COLUMN_WIDTHS_KEY = 'music-metadata-editor.column-widths.v1';
export const COLUMN_DEFINITIONS = Object.freeze([
  { key: 'title', className: 'title-cell', minWidth: 96, defaultWidth: 185, alignment: 'left', resizable: true },
  { key: 'artist', className: 'artist-cell', minWidth: 88, defaultWidth: 124, alignment: 'left', resizable: true },
  { key: 'album', className: 'album-cell', minWidth: 96, defaultWidth: 119, alignment: 'left', resizable: true },
  { key: 'status', className: 'status-cell', minWidth: 86, defaultWidth: 138, alignment: 'left', resizable: true },
  { key: 'duration', className: 'duration-cell', minWidth: 65, defaultWidth: 67, alignment: 'left', resizable: true },
  { key: 'year', className: 'year-cell', minWidth: 58, defaultWidth: 58, alignment: 'left', resizable: true },
  { key: 'genre', className: 'genre-cell', minWidth: 72, defaultWidth: 100, alignment: 'left', resizable: true },
  { key: 'track', className: 'track-cell', minWidth: 61, defaultWidth: 62, alignment: 'left', resizable: true },
  { key: 'filename', className: 'filename-cell', minWidth: 120, defaultWidth: 178, alignment: 'left', resizable: true },
  { key: 'completed', className: 'completed-cell', minWidth: 72, defaultWidth: 102, alignment: 'left', resizable: true }
]);
const COLUMN_BY_KEY = new Map(COLUMN_DEFINITIONS.map((column) => [column.key, column]));
const SELECT_COLUMN_WIDTH = 37;
const ID_COLUMN_WIDTH = 49;
const ACTIONS_COLUMN_WIDTH = 35;
const MAX_COLUMN_WIDTH = 1200;

function duration(seconds) {
  if (!seconds) return '—';
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

export function trackStatusBadge(record) {
  const { tone, glyph, label } = gridStatus(record, isDirty(record.fileId, record));
  const badge = document.createElement('span');
  badge.className = `track-status ${tone}`;
  badge.append(icon(glyph), label);
  return badge;
}

export class MusicTable {
  constructor(viewport, body, onSelection, onActivate, onReveal) {
    this.viewport = viewport;
    this.body = body;
    this.header = viewport.querySelector('.table-header');
    this.onSelection = onSelection;
    this.onActivate = onActivate;
    this.overscan = 8;
    this.records = [];
    this.artwork = new GridArtwork(async (fileId, hash) => {
      const response = await window.musicApp.artwork.thumbnail(fileId, hash);
      return response.ok ? response.result : null;
    }, (fileId, url) => {
      const row = this.body.querySelector(`[data-id="${CSS.escape(fileId)}"]`);
      if (row) this.showThumbnail(row.querySelector('.track-thumbnail'), url);
    });
    this.selectionAnchorId = null;
    this.columnWidths = this.loadColumnWidths();
    this.applyColumnWidths();
    this.setupColumnResizing();
    this.setupTrackMenu(onReveal);
    viewport.addEventListener('scroll', () => this.renderRows());
    new ResizeObserver(() => this.renderRows()).observe(viewport);
  }

  setupTrackMenu(onReveal) {
    const menu = document.getElementById('trackMenu');
    const items = [...menu.querySelectorAll('button')];
    let fileId;
    let opener;

    const close = (restoreFocus = false) => {
      if (menu.hidden) return;
      menu.hidden = true;
      if (opener.matches('.row-menu-button')) opener.setAttribute('aria-expanded', 'false');
      if (restoreFocus) {
        const row = this.body.querySelector(`[data-id="${CSS.escape(fileId)}"]`);
        const control = opener.isConnected ? opener : row?.querySelector('.inspect-track');
        (control || this.viewport).focus({ preventScroll: true });
      }
    };
    this.dismissTrackMenu = close;

    const open = (row, control, x, y) => {
      this.dismissTrackMenu();
      fileId = row.dataset.id;
      opener = control;
      if (opener.matches('.row-menu-button')) opener.setAttribute('aria-expanded', 'true');
      menu.querySelector('[data-action="select"]').disabled = !canSelectTrack(getRecord(fileId));
      document.getElementById('trackMenuSelectLabel').textContent =
        state.selectedIds.has(fileId) ? 'Deselect track' : 'Select track';
      menu.hidden = false;
      const { offsetWidth, offsetHeight } = menu;
      menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - offsetWidth - 4))}px`;
      menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - offsetHeight - 4))}px`;
      items[0].focus({ preventScroll: true });
    };

    this.body.addEventListener('click', (event) => {
      const trigger = event.target.closest('.row-menu-button');
      if (!trigger) return;
      if (!menu.hidden && opener === trigger) {
        close(true);
        return;
      }
      const { right, bottom } = trigger.getBoundingClientRect();
      open(trigger.closest('.table-row'), trigger, right, bottom);
    });
    this.body.addEventListener('contextmenu', (event) => {
      const row = event.target.closest('.table-row');
      if (!row) return;
      event.preventDefault();
      const control = event.target.closest('input, button') || row.querySelector('.inspect-track');
      open(row, control, event.clientX, event.clientY);
    });
    this.body.addEventListener('keydown', (event) => {
      const row = event.target.closest('.table-row');
      if (!row || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
      event.preventDefault();
      const { left, bottom } = event.target.getBoundingClientRect();
      open(row, event.target, left, bottom);
    });
    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        close(true);
        return;
      }
      const index = items.indexOf(event.target);
      const next = {
        ArrowUp: (index + items.length - 1) % items.length,
        ArrowDown: (index + 1) % items.length,
        Home: 0,
        End: items.length - 1
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      items[next].focus();
    });
    const actions = {
      inspect: (id) => this.onActivate(id),
      select: (id) => this.toggle(id, !state.selectedIds.has(id)),
      reveal: onReveal
    };
    menu.addEventListener('click', (event) => {
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (!action) return;
      close(true);
      actions[action](fileId);
    });
    document.addEventListener('pointerdown', (event) => {
      if (!menu.contains(event.target) && !event.target.closest('.row-menu-button')) close();
    });
    this.viewport.addEventListener('scroll', () => close(true));
    window.addEventListener('resize', () => close(true));
    window.addEventListener('blur', () => close());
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
      .reduce((total, column) => total + (this.columnWidths[column.key] || column.defaultWidth), SELECT_COLUMN_WIDTH + ID_COLUMN_WIDTH + ACTIONS_COLUMN_WIDTH);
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
    this.viewport.hidden = !this.records.length;
    document.getElementById('libraryEmpty').hidden = Boolean(this.records.length);
    const rowHeight = this.rowHeight();
    if (canUpdateRow) {
      this.updateArtwork(rowHeight, true);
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
    return Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--height-track-row')) || 34;
  }

  updateArtwork(rowHeight, force) {
    const first = Math.min(this.records.length, Math.floor(this.viewport.scrollTop / rowHeight));
    const height = Math.max(0, this.viewport.clientHeight - this.header.offsetHeight);
    const end = Math.ceil((this.viewport.scrollTop + height) / rowHeight);
    if (!force && first === this.firstVisible && end === this.endVisible) return;
    this.firstVisible = first;
    this.endVisible = end;
    this.artwork.update(this.records, first, end, state.artworkOperations);
  }

  showThumbnail(target, url) {
    if (!url) return;
    const image = document.createElement('img');
    image.alt = '';
    image.addEventListener('load', () => target.replaceChildren(image), { once: true });
    image.src = url;
  }

  renderRows(force = false) {
    const rowHeight = this.rowHeight();
    const headerHeight = this.header.offsetHeight;
    const scrollTop = Math.max(0, this.viewport.scrollTop - headerHeight);
    // Keep every checkbox mounted on a default-sized page, regardless of viewport height.
    const virtualized = this.records.length > DEFAULT_PAGE_SIZE;
    const start = virtualized ? Math.min(this.records.length - 1, Math.max(0, Math.floor(scrollTop / rowHeight) - this.overscan)) : 0;
    const count = virtualized ? Math.ceil(this.viewport.clientHeight / rowHeight) + this.overscan * 2 : this.records.length;
    const end = Math.min(this.records.length, start + count);
    this.updateArtwork(rowHeight, force);
    if (!force && this.renderedStart === start && this.renderedEnd === end) return;
    this.dismissTrackMenu(true);
    this.renderedStart = start;
    this.renderedEnd = end;
    const focused = document.activeElement;
    const focusedId = this.body.contains(focused) ? focused.closest('.table-row')?.dataset.id : null;
    this.body.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (let index = start; index < end; index += 1) fragment.append(this.row(this.records[index], index, rowHeight));
    this.body.append(fragment);
    if (focusedId) {
      const row = this.body.querySelector(`[data-id="${CSS.escape(focusedId)}"]`);
      const selector = focused.matches('input') ? 'input' : focused.matches('.row-menu-button') ? '.row-menu-button' : '.inspect-track';
      const control = row?.querySelector(selector);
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
    checkbox.disabled = !canSelectTrack(record);
    checkbox.addEventListener('click', (event) => {
      event.stopPropagation();
      if (event.shiftKey && this.selectionAnchorId) this.selectRange(record.fileId, checkbox.checked);
      else this.toggle(record.fileId, checkbox.checked);
    });
    selectCell.append(checkbox); row.append(selectCell);
    const idCell = document.createElement('div'); idCell.className = 'cell id-cell'; idCell.role = 'cell'; idCell.textContent = String(this.recordOffset + index + 1); row.append(idCell);
    const values = {
      filename: filenameFor(record) || '—', title: gridTitle(metadata), artist: (metadata.artist || []).join('; ').trim() || '—',
      album: String(metadata.album ?? '').trim() || '—', year: String(metadata.date ?? '').trim() || '—', genre: (metadata.genre || []).join('; ').trim() || '—',
      track: gridTrackNumber(metadata) || '—',
      duration: duration(record.durationSeconds)
    };
    for (const definition of COLUMN_DEFINITIONS) {
      const cell = document.createElement('div');
      cell.className = `cell ${definition.className} align-${definition.alignment}`; cell.role = 'cell';
      if (definition.key === 'completed') {
        const done = recordStatus(record, isDirty(record.fileId, record)).done;
        cell.textContent = done ? 'Yes' : '—';
        cell.title = done ? record.lastOutputPath || 'Completed' : 'Pending completion';
      } else if (definition.key === 'status') {
        const badge = trackStatusBadge(record);
        cell.title = badge.classList.contains('done') && record.lastOutputPath
          ? `Completed — ${record.lastOutputPath}` : badge.textContent;
        cell.append(badge);
      } else if (definition.key === 'title') {
        const thumbnail = document.createElement('span'); thumbnail.className = 'track-thumbnail';
        const staged = state.artworkOperations.get(record.fileId);
        thumbnail.append(icon('music'));
        this.showThumbnail(thumbnail, this.artwork.url(record, staged));
        const title = document.createElement('strong'); title.className = 'track-title'; title.textContent = values.title;
        const inspect = document.createElement('button');
        inspect.className = 'inspect-track';
        inspect.type = 'button';
        inspect.setAttribute('aria-label', `Inspect ${values.title}`);
        inspect.setAttribute('aria-keyshortcuts', 'Shift+F10');
        if (state.activeId === record.fileId) inspect.setAttribute('aria-current', 'true');
        inspect.append(thumbnail, title);
        cell.append(inspect);
        cell.title = values.title;
      } else {
        const value = values[definition.key]; cell.title = value;
        cell.textContent = value;
      }
      row.append(cell);
    }
    const actionCell = document.createElement('div');
    actionCell.className = 'cell row-actions';
    actionCell.role = 'cell';
    const actions = document.createElement('button');
    actions.className = 'icon-button row-menu-button';
    actions.type = 'button';
    actions.setAttribute('aria-label', `Actions for ${values.title}`);
    actions.setAttribute('aria-haspopup', 'menu');
    actions.setAttribute('aria-controls', 'trackMenu');
    actions.setAttribute('aria-expanded', 'false');
    actions.append(icon('more'));
    actionCell.append(actions);
    row.append(actionCell);
    row.addEventListener('click', (event) => {
      if (event.target.closest('.row-menu-button')) return;
      if (event.shiftKey) this.selectRange(record.fileId, true, !event.metaKey && !event.ctrlKey);
      else if (event.metaKey || event.ctrlKey) this.toggle(record.fileId, !state.selectedIds.has(record.fileId));
      else this.onActivate(record.fileId);
    });
    return row;
  }

  toggle(fileId, selected) {
    if (selected && !canSelectTrack(getRecord(fileId))) return;
    if (selected) state.selectedIds.add(fileId); else state.selectedIds.delete(fileId);
    this.selectionAnchorId = fileId;
    this.onSelection();
  }

  togglePageSelection() {
    // Native checkboxes report checked=true when clicked from a mixed state.
    const clear = this.records.some(({ fileId }) => state.selectedIds.has(fileId));
    for (const record of this.records) {
      if (clear) state.selectedIds.delete(record.fileId);
      else if (canSelectTrack(record)) state.selectedIds.add(record.fileId);
    }
    this.resetSelectionAnchor();
    this.onSelection();
  }

  selectRange(fileId, selected, replace = false) {
    const start = this.records.findIndex((record) => record.fileId === this.selectionAnchorId);
    const end = this.records.findIndex((record) => record.fileId === fileId);
    if (start < 0 || end < 0) { this.toggle(fileId, selected); return; }
    if (replace) state.selectedIds.clear();
    const [from, to] = start <= end ? [start, end] : [end, start];
    for (let index = from; index <= to; index += 1) {
      if (selected && canSelectTrack(this.records[index])) state.selectedIds.add(this.records[index].fileId);
      else state.selectedIds.delete(this.records[index].fileId);
    }
    this.onSelection();
  }

  resetSelectionAnchor() { this.selectionAnchorId = null; }
}
