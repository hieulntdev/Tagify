'use strict';

async function runLayoutSmokeTest({ evaluate, resize, capture }) {
  await evaluate(`(async () => {
    const { state } = await import('./state/app-state.js');
    state.records = [{
      fileId: 'layout-smoke-track', absolutePath: '/synthetic/layout-smoke.flac', format: 'FLAC', codec: 'FLAC',
      sampleRate: 44100, bitDepth: 24, bitRate: 900000, channels: 2, durationSeconds: 245, fileSize: 32000000,
      metadata: {
        title: 'Layout smoke track', artist: ['Test artist'], album: 'Test album', albumArtist: ['Test artist'],
        genre: ['Alternative'], date: '2026', trackNumber: '1', trackTotal: '12', discNumber: '1', discTotal: '1',
        comment: 'Editor scrolling test', composer: ['Test composer'], lyrics: 'A long lyrics field used to exercise the metadata editor scroll region.',
        musicBrainzRecordingId: 'recording-id', musicBrainzReleaseId: 'release-id'
      },
      artwork: [{ mime: 'image/gif', bytesSize: 43, dimensions: [1, 1], previewDataUrl: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' }],
      capabilities: { writeTags: true }, status: {}
    }];
    const search = document.getElementById('globalSearch');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const inspectorHidden = () => document.querySelector('.inspector-bar').hidden && document.getElementById('editorPanel').hidden;
    if (!inspectorHidden()) throw new Error('Inspector visible before opening a track.');
    document.querySelector('.table-row input[type="checkbox"]')?.click();
    if (!inspectorHidden()) throw new Error('Checking a track opened the inspector.');
    document.querySelector('.table-row')?.click();
    search.value = 'no matching track';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    if (!inspectorHidden()) throw new Error('Inspector visible after filtering out the active track.');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    if (!inspectorHidden()) throw new Error('Clearing the search reopened the inspector.');
    document.querySelector('.table-row')?.click();
    document.querySelector('.table-row input[type="checkbox"]')?.click();
    document.getElementById('activityButton').click();
    for (const id of ['savedCount', 'skippedCount', 'failedCount', 'jobConflictCount']) document.getElementById(id).textContent = '123456';
  })()`);
  const results = [];
  for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 800], [1024, 768], [900, 650]]) {
    await resize(width, height);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const layout = await evaluate(`(async () => {
      const ids = ['importFilesButton', 'saveButton', 'tableViewport', 'editorPanel', 'activityPanel'];
      const boxes = Object.fromEntries(ids.map((id) => {
        const box = document.getElementById(id).getBoundingClientRect();
        return [id, { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height }];
      }));
      const counters = [...document.querySelectorAll('.result-counters > div')].map((element) => {
        const box = element.getBoundingClientRect();
        return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
      });
      const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5
        && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
      const counterOverlap = counters.some((box, index) => counters.slice(index + 1).some((other) => overlaps(box, other)));
      const editor = document.getElementById('editorPanel');
      const editorScroll = document.getElementById('editorScroll');
      const tabs = document.getElementById('editorTabs');
      const tabScroll = [];
      for (const button of document.querySelectorAll('.tab')) {
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        editorScroll.scrollTop = editorScroll.scrollHeight;
        await new Promise((resolve) => setTimeout(resolve, 0));
        const maxScroll = Math.max(0, editorScroll.scrollHeight - editorScroll.clientHeight);
        const scrollBox = editorScroll.getBoundingClientRect();
        const lastBox = document.querySelector('.tab-page.selected').getBoundingClientRect();
        tabScroll.push({
          tab: button.dataset.tab,
          clientHeight: editorScroll.clientHeight,
          scrollHeight: editorScroll.scrollHeight,
          reachesEnd: Math.abs(editorScroll.scrollTop - maxScroll) <= 1,
          lastControlVisible: maxScroll === 0 || lastBox.bottom <= scrollBox.bottom + 1
        });
      }
      const editorBox = editor.getBoundingClientRect();
      const library = document.querySelector('.library-panel').getBoundingClientRect();
      const tabsBox = tabs.getBoundingClientRect();
      const scrollBox = editorScroll.getBoundingClientRect();
      const inspectorButton = document.getElementById('toggleInspector').getBoundingClientRect();
      const activityButton = document.getElementById('collapseActivity').getBoundingClientRect();
      return {
        collapseButtonsAligned: Math.abs(inspectorButton.right - activityButton.right) < 1
          && inspectorButton.width === activityButton.width && inspectorButton.height === activityButton.height,
        viewport: [innerWidth, innerHeight],
        scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
        horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        zeroSizedCriticalRegion: Object.values(boxes).some((box) => box.width < 1 || box.height < 1),
        outOfHorizontalBounds: Object.values(boxes).some((box) => box.left < -1 || box.right > innerWidth + 1),
        overlappingCriticalRegions: boxes.activityPanel.top < boxes.editorPanel.bottom - 1 && boxes.activityPanel.bottom > boxes.editorPanel.top + 1,
        counterOverlap,
        bottomDocked: library.bottom <= editorBox.top && Math.abs(library.width - editorBox.width) < 1
          && Math.abs(editorBox.height - Math.min(310, Math.max(216, innerHeight * .32))) <= 1,
        editorTabsPinned: tabsBox.top >= editorBox.top - 1 && tabsBox.bottom <= scrollBox.top + 1,
        editorTabsOneRow: [...tabs.children].every((tab) => tab.offsetTop === tabs.firstElementChild.offsetTop),
        removedUiAbsent: !document.getElementById('librarySummary') && !document.getElementById('standardDensity')
          && !document.getElementById('compactDensity') && Boolean(document.querySelector('.status-cell'))
          && !document.getElementById('splitter') && !document.getElementById('navSettings'),
        tabScroll,
        boxes
      };
    })()`);
    const screenshotPath = capture ? await capture(width, height) : null;
    results.push({ requested: [width, height], ...layout, screenshotPath });
  }
  // Exercise modal layout at the minimum supported window size after the wide-layout passes above.
  await resize(900, 650);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const interactions = await evaluate(`(async () => {
    const root = document.documentElement;
    const themeButton = document.getElementById('themeButton');
    const originalTheme = root.dataset.theme;
    const toggleTheme = async () => {
      themeButton.click();
      for (let attempt = 0; themeButton.disabled && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    };
    const glyphMatches = (theme) => {
      const sunVisible = getComputedStyle(document.querySelector('.sun-icon')).display !== 'none';
      const moonVisible = getComputedStyle(document.querySelector('.moon-icon')).display !== 'none';
      return theme === 'dark' ? sunVisible && !moonVisible : moonVisible && !sunVisible;
    };
    await toggleTheme();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const switchedTheme = root.dataset.theme !== originalTheme && glyphMatches(root.dataset.theme);
    await toggleTheme();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const restoredTheme = root.dataset.theme === originalTheme && glyphMatches(originalTheme);

    const settingsDialog = document.getElementById('settingsDialog');
    document.getElementById('settingsButton').click();
    const headerSettingsOpens = settingsDialog.matches(':modal');
    settingsDialog.close();

    const viewport = document.getElementById('tableViewport');
    const originalTitleWidth = viewport.style.getPropertyValue('--column-title');
    const originalContentWidth = viewport.style.getPropertyValue('--table-content-width');
    viewport.style.setProperty('--column-title', '1200px');
    viewport.style.setProperty('--table-content-width', '2235px');
    await new Promise((resolve) => setTimeout(resolve, 0));
    viewport.scrollLeft = viewport.scrollWidth;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const viewportLeft = viewport.getBoundingClientRect().left;
    const finalColumnBox = document.querySelector('.table-header .row-actions').getBoundingClientRect();
    const headerBox = document.querySelector('.table-header').getBoundingClientRect();
    const rowBox = document.querySelector('.table-row').getBoundingClientRect();
    const horizontalGrid = {
      hasHorizontalScrollbar: viewport.scrollLeft > 0 && viewport.offsetHeight > viewport.clientHeight,
      reachesFinalColumn: finalColumnBox.left >= viewportLeft - 1 && finalColumnBox.right <= viewportLeft + viewport.clientWidth + 1,
      rowCoversHeader: Math.abs(rowBox.width - headerBox.width) <= 1
    };
    if (originalTitleWidth) viewport.style.setProperty('--column-title', originalTitleWidth); else viewport.style.removeProperty('--column-title');
    if (originalContentWidth) viewport.style.setProperty('--table-content-width', originalContentWidth); else viewport.style.removeProperty('--table-content-width');
    viewport.scrollLeft = 0;

    const matchDialog = document.getElementById('matchDialog');
    const { state } = await import('./state/app-state.js');
    const titleInput = document.querySelector('[name="title"]');
    const filenameButton = document.querySelector('.table-row .inspect-track');
    filenameButton.focus();
    filenameButton.click();
    const keyboardFocus = {
      inspectKeepsFocus: document.activeElement.matches('.inspect-track'),
      inspectLoadsEditor: titleInput.value === 'Layout smoke track'
    };
    const rowCheckbox = document.querySelector('.table-row input');
    rowCheckbox.focus();
    rowCheckbox.click();
    keyboardFocus.checkboxKeepsFocus = document.activeElement.matches('.table-row input');
    document.querySelector('.table-row input').click();
    document.querySelector('[data-tab="basic"]').click();
    titleInput.focus();
    const draftTitle = titleInput.value + ' (draft)';
    titleInput.value = draftTitle;
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    const editorScroll = document.getElementById('editorScroll');
    editorScroll.scrollLeft = editorScroll.scrollWidth;
    const editorLeft = editorScroll.getBoundingClientRect().left;
    const fieldBox = document.querySelector('[name="discTotal"]').getBoundingClientRect();
    const inspectorScroll = {
      fitsMinimumWidth: editorScroll.scrollWidth <= editorScroll.clientWidth + 1 && editorScroll.scrollLeft === 0,
      reachesFinalField: fieldBox.left >= editorLeft - 1 && fieldBox.right <= editorLeft + editorScroll.clientWidth + 1,
      keptDraft: state.drafts.get(state.activeId)?.title === draftTitle,
      keptFocus: document.activeElement === titleInput
    };
    document.querySelector('[data-tab="basic"]').focus();
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    const inspectorKeyboard = document.activeElement.dataset.tab === 'album'
      && document.activeElement.getAttribute('aria-selected') === 'true'
      && document.querySelector('[data-page="album"]').classList.contains('selected');
    document.querySelector('[data-tab="album"]').click();
    inspectorScroll.tabStartsAtLeftEdge = editorScroll.scrollLeft === 0;
    document.querySelector('[data-tab="basic"]').click();
    const menu = document.getElementById('trackMenu');
    const menuSource = document.querySelector('.table-row .inspect-track');
    const selectionBeforeMenu = state.selectedIds.has('layout-smoke-track');
    menuSource.focus();
    menuSource.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
    const trackMenu = { keyboardOpens: !menu.hidden && document.activeElement.dataset.action === 'inspect' };
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    trackMenu.arrowMovesFocus = document.activeElement.dataset.action === 'select';
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    trackMenu.escapeRestoresFocus = menu.hidden && document.activeElement === menuSource;
    menuSource.dispatchEvent(new MouseEvent('contextmenu', { clientX: innerWidth - 1, clientY: innerHeight - 1, bubbles: true, cancelable: true }));
    const menuBox = menu.getBoundingClientRect();
    trackMenu.fitsWindow = !menu.hidden && menuBox.right <= innerWidth && menuBox.bottom <= innerHeight;
    menu.querySelector('[data-action="select"]').click();
    trackMenu.usesExistingSelection = menu.hidden && state.selectedIds.has('layout-smoke-track') !== selectionBeforeMenu
      && state.activeId === 'layout-smoke-track';
    document.querySelector('.table-row input').click();
    const batchDialog = document.getElementById('batchPanel');
    const batchMode = document.getElementById('batchArtistMode');
    const batchValue = document.getElementById('batchArtistValue');
    const originalRecord = state.records[0];
    const secondRecord = { ...originalRecord, fileId: 'layout-smoke-second', absolutePath: '/synthetic/second.flac' };
    const batchButton = document.getElementById('batchButton');
    const oneTrackScopePreserved = batchButton.disabled;
    state.records.push(secondRecord);
    const globalSearch = document.getElementById('globalSearch');
    globalSearch.dispatchEvent(new Event('input', { bubbles: true }));
    const selectAll = document.getElementById('selectAll');
    if (selectAll.indeterminate) selectAll.click();
    if (!selectAll.checked) selectAll.click();
    batchButton.click();
    const batchBox = batchDialog.getBoundingClientRect();
    batchMode.value = 'REPLACE';
    batchMode.dispatchEvent(new Event('change', { bubbles: true }));
    batchValue.value = 'Staged batch artist';
    const batchModal = {
      modal: batchDialog.matches(':modal') && !document.getElementById('editorPanel').contains(batchDialog),
      fitsViewport: batchBox.left >= 0 && batchBox.right <= innerWidth && batchBox.top >= 0 && batchBox.bottom <= innerHeight,
      oneTrackScopePreserved,
      flatSelects: [...batchDialog.querySelectorAll('select')].every(select =>
        getComputedStyle(select).appearance === 'none' && getComputedStyle(select).boxShadow === 'none'),
      existingBatchControlsConnected: !batchValue.disabled
    };
    batchDialog.close();
    batchButton.click();
    batchModal.controlsSurviveClose = batchValue.value === 'Staged batch artist';
    document.getElementById('renameButton').click();
    const renameDialog = document.getElementById('renameDialog');
    const renameList = document.getElementById('renameList');
    const columns = renameDialog.querySelector('.rename-columns');
    const empty = renameList.firstElementChild;
    renameList.replaceChildren();
    for (let index = 0; index < 100; index++) {
      const row = document.createElement('div');
      row.className = 'rename-row';
      row.textContent = 'Anh Chẳng Sao Mà - Khang Viet.flac';
      renameList.append(row);
    }
    const columnsTop = columns.getBoundingClientRect().top;
    renameList.scrollTop = renameList.scrollHeight;
    batchModal.renameScroll = renameList.scrollTop > 0
      && renameList.lastElementChild.getBoundingClientRect().bottom <= renameList.getBoundingClientRect().bottom + 1
      && columns.getBoundingClientRect().top === columnsTop
      && renameDialog.querySelector('.modal-actions').getBoundingClientRect().bottom <= innerHeight;
    renameList.replaceChildren(empty);
    renameDialog.close();
    batchDialog.close();
    state.records.pop();
    state.selectedIds.delete(secondRecord.fileId);
    globalSearch.dispatchEvent(new Event('input', { bubbles: true }));

    const collapse = document.getElementById('collapseActivity');
    const activityButton = document.getElementById('activityButton');
    const activityPanel = document.getElementById('activityPanel');
    collapse.click();
    const activity = { collapsed: activityButton.getAttribute('aria-expanded') === 'false' && activityPanel.hidden };
    activityButton.click();
    document.querySelector('[data-activity="logs"]').click();
    activity.expanded = activityButton.getAttribute('aria-expanded') === 'true' && !activityPanel.hidden;
    activity.logsVisible = document.querySelector('[data-activity-page="logs"]').classList.contains('selected');
    activityButton.click();

    const dock = document.getElementById('editorPanel');
    const toggleInspector = document.getElementById('toggleInspector');
    toggleInspector.click();
    inspectorScroll.collapsed = dock.hidden && toggleInspector.getAttribute('aria-expanded') === 'false';
    toggleInspector.click();
    inspectorScroll.expandedWithoutLosingDraft = !dock.hidden && titleInput.value === draftTitle;
    const selectionButton = document.getElementById('selectionButton');
    selectionButton.click();
    const selectionMenu = document.getElementById('selectionMenu');
    keyboardFocus.selectionMenuOpened = !selectionMenu.hidden && selectionMenu.contains(document.activeElement);
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    keyboardFocus.selectionMenuEscapeRestoresFocus = selectionMenu.hidden && document.activeElement === selectionButton;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    const commands = document.getElementById('commandsDialog');
    const commandSearch = document.getElementById('commandQuery');
    commandSearch.value = 'settings';
    commandSearch.dispatchEvent(new Event('input', { bubbles: true }));
    keyboardFocus.commandSearch = commands.matches(':modal') && commandSearch === document.activeElement
      && commands.querySelectorAll('[data-command]:not([hidden])').length === 1;
    commandSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    keyboardFocus.commandRunsExistingAction = !commands.open && settingsDialog.matches(':modal');
    document.querySelector('[data-settings-tab="providers"]').click();
    keyboardFocus.settingsPages = !document.querySelector('[data-settings-page="providers"]').hidden
      && document.querySelector('[data-settings-page="library"]').hidden;
    const keyBox = document.getElementById('acoustIdKey').getBoundingClientRect();
    const tokenBox = document.getElementById('discogsToken').getBoundingClientRect();
    keyboardFocus.credentialsAligned = Math.abs(keyBox.top - tokenBox.top) <= 1 && keyBox.right < tokenBox.left;
    keyboardFocus.credentialsSingleLine = tokenBox.top - tokenBox.height <= document.getElementById('discogsToken').parentElement.getBoundingClientRect().top;
    settingsDialog.close();
    const longAlbum = 'A deliberately long album title used to verify that candidate metadata stays inside its own column and is truncated with an ellipsis';
    const primaryCandidate = {
      sourceId: 'smoke-primary', source: 'MusicBrainz', title: 'Layout smoke track', artist: ['Test artist'], album: longAlbum,
      matchScore: 99, releaseDate: '2026', trackNumber: 1, discNumber: 1, genre: 'Alternative',
      musicBrainzRecordingId: 'recording-id', releaseId: null, artworkUrl: null
    };
    const alternateCandidate = {
      sourceId: 'smoke-alternate', source: 'Deezer', title: 'Alternate smoke title', artist: ['Another artist'], album: null,
      matchScore: 85, releaseDate: null, trackNumber: null, discNumber: null, genre: null,
      musicBrainzRecordingId: null, releaseId: null, artworkUrl: null
    };
    state.selectedIds.clear(); state.selectedIds.add('layout-smoke-track');
    for (let index = 1; index < 50; index += 1) {
      const fileId = 'match-review-' + index;
      state.records.push({ ...state.records[0], fileId, metadata: { title: 'Review ' + index } });
      state.selectedIds.add(fileId);
    }
    state.matchReview = {
      jobId: 'layout-smoke-job', fileIds: [...state.selectedIds], activeFileId: 'layout-smoke-track',
      job: { id: 'layout-smoke-job', state: 'completed', processed: 50, total: 50 },
      providers: [{ providerId: 'musicbrainz', displayName: 'MusicBrainz', available: true, mode: 'text' }],
      results: new Map([['layout-smoke-track', { fileId: 'layout-smoke-track', candidates: [primaryCandidate], providerErrors: [] }]]),
      selections: new Map([['layout-smoke-track', { candidate: primaryCandidate, fields: new Set(['title', 'artist', 'album']) }]]),
      applied: new Set(), statuses: { 'layout-smoke-track': 'matched' }
    };
    const matchButton = document.getElementById('matchButton');
    const matchMenu = document.getElementById('matchMenu');
    const manualMatch = document.getElementById('manualMatch');
    const autoApplyMatch = document.getElementById('autoApplyMatch');
    const verifyMatchMenu = () => {
      matchButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      const menuBox = matchMenu.getBoundingClientRect();
      const labels = manualMatch.textContent.trim() === 'Manual Match Review' &&
        autoApplyMatch.textContent.trim() === 'Auto Apply Best Match';
      const fits = !matchMenu.hidden && menuBox.width > 0 && menuBox.left >= 0 &&
        menuBox.right <= innerWidth && menuBox.bottom <= innerHeight;
      const focused = document.activeElement === manualMatch;
      manualMatch.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      const canSelectAuto = document.activeElement === autoApplyMatch;
      autoApplyMatch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return labels && fits && focused && canSelectAuto && matchMenu.hidden && document.activeElement === matchButton;
    };
    const matchMenuFirstTheme = verifyMatchMenu();
    const firstMatchMenuColor = getComputedStyle(matchMenu).backgroundColor;
    await toggleTheme();
    const matchMenuSecondTheme = verifyMatchMenu() && getComputedStyle(matchMenu).backgroundColor !== firstMatchMenuColor;
    await toggleTheme();
    matchButton.click();
    manualMatch.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    activity.reviewKeepsPanelClosed = activityPanel.hidden;
    const singleCandidateRendered = matchDialog.querySelectorAll('.candidate').length === 1;
    const trackPanel = matchDialog.querySelector('.match-track-panel');
    trackPanel.scrollTop = trackPanel.scrollHeight;
    const lastTrack = trackPanel.querySelector('.match-track:last-child');
    const lastTrackVisible = trackPanel.scrollTop > 0 && lastTrack.getBoundingClientRect().bottom <= trackPanel.getBoundingClientRect().bottom + 1;
    lastTrack.click();
    const reviewKeepsInspector = state.activeId === 'layout-smoke-track' && !document.getElementById('editorPanel').hidden;
    trackPanel.querySelector('.match-track:first-child').click();
    state.matchReview.results.get('layout-smoke-track').candidates.push(alternateCandidate);
    const scoreSort = matchDialog.querySelector('[data-match-sort="matchScore"]');
    scoreSort.click(); scoreSort.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const matchBox = matchDialog.getBoundingClientRect();
    const candidateTable = matchDialog.querySelector('.candidate-table');
    const headings = [...matchDialog.querySelectorAll('.candidate-header > *')].map((item) => item.textContent.trim().split(/\\s+/)[0]);
    const candidateRows = [...matchDialog.querySelectorAll('.candidate')];
    const headerCells = [...matchDialog.querySelectorAll('.candidate-header > *')].filter((cell) => getComputedStyle(cell).display !== 'none');
    const firstCells = [...candidateRows[0].querySelectorAll(':scope > [role="cell"]')];
    const columnAligned = firstCells.every((cell, index) => {
      const cellBox = cell.getBoundingClientRect(); const headingBox = headerCells[index].getBoundingClientRect();
      return Math.abs(cellBox.left - headingBox.left) <= 1 && Math.abs(cellBox.right - headingBox.right) <= 1;
    });
    const candidateRadios = candidateRows.map((row) => row.querySelector('input[type="radio"]'));
    const radioIsBounded = candidateRadios.every((radio) => {
      const radioBox = radio.getBoundingClientRect(); const cellBox = radio.closest('.candidate-select').getBoundingClientRect();
      return radioBox.width <= 18 && radioBox.height <= 18 && radioBox.left >= cellBox.left && radioBox.right <= cellBox.right
        && radioBox.top >= cellBox.top && radioBox.bottom <= cellBox.bottom;
    });
    const radioDoesNotOverlapData = candidateRows.every((row) => {
      const radioBox = row.querySelector('input[type="radio"]').getBoundingClientRect();
      return [...row.querySelectorAll(':scope > [role="cell"]:not(.candidate-select)')].every((cell) => {
        const box = cell.getBoundingClientRect();
        return Math.min(radioBox.right, box.right) - Math.max(radioBox.left, box.left) <= 0
          || Math.min(radioBox.bottom, box.bottom) - Math.max(radioBox.top, box.top) <= 0;
      });
    });
    const albumCell = firstCells[3];
    const longAlbumEllipsized = albumCell.scrollWidth > albumCell.clientWidth && getComputedStyle(albumCell).textOverflow === 'ellipsis';
    const missingAlbumPlaceholder = candidateRows[1].querySelectorAll(':scope > [role="cell"]')[3].textContent === '—';
    const uniformRowHeight = candidateRows.every((row) => Math.abs(row.getBoundingClientRect().height - candidateRows[0].getBoundingClientRect().height) <= 1);
    const initialSelectionCorrect = candidateRadios[0].checked && candidateRows[0].classList.contains('selected') && !candidateRadios[1].checked;
    candidateRadios[1].click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const updatedRows = [...matchDialog.querySelectorAll('.candidate')];
    const selectionSwitches = updatedRows[1].querySelector('input[type="radio"]').checked && updatedRows[1].classList.contains('selected')
      && state.matchReview.selections.get('layout-smoke-track').candidate.sourceId === 'smoke-alternate';
    document.getElementById('applyMatch').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const applyUpdatesDraft = state.drafts.get('layout-smoke-track')?.title === 'Alternate smoke title';
    const originalSurface = getComputedStyle(matchDialog).backgroundColor;
    await toggleTheme();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const alternateSurface = getComputedStyle(matchDialog).backgroundColor;
    await toggleTheme();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const matchReview = {
      reviewKeepsInspector,
      lastTrackVisible,
      fitsViewport: matchBox.left >= 0 && matchBox.right <= innerWidth && matchBox.top >= 0 && matchBox.bottom <= innerHeight,
      sourceAfterScore: headings.at(-2) === 'Score' && headings.at(-1) === 'Source',
      candidateScrollOwned: getComputedStyle(candidateTable).overflowX === 'auto' && getComputedStyle(candidateTable).overflowY === 'auto',
      singleCandidateRendered,
      multipleCandidatesRendered: candidateRows.length === 2,
      columnsAligned: columnAligned,
      radiosBounded: radioIsBounded,
      radiosDoNotOverlapData: radioDoesNotOverlapData,
      rowsUniform: uniformRowHeight,
      longAlbumEllipsized,
      missingAlbumPlaceholder,
      initialSelectionCorrect,
      selectionSwitches,
      applyUpdatesDraft,
      themeAdapted: originalSurface !== alternateSurface,
      themeRestored: root.dataset.theme === originalTheme
    };
    matchDialog.close();
    state.records = state.records.filter((record) => !record.fileId.startsWith('match-review-'));
    state.selectedIds = new Set(['layout-smoke-track']);

    const { showPreview } = await import('./components/app.js');
    showPreview({
      previewId: 'layout-preview', conflicts: 0, warnings: [], affected: 50,
      entries: Array.from({ length: 50 }, (_, index) => ({
        fileId: 'preview-' + index,
        path: '/synthetic/Long preview filename ' + String(index + 1).padStart(2, '0') + '.flac',
        outputPath: '/output/Long preview filename ' + String(index + 1).padStart(2, '0') + '.flac',
        writable: true, conflict: false,
        changes: [
          { field: 'title', before: 'Original title ' + index, after: 'Reviewed title ' + index },
          { field: 'artist', before: ['Original artist'], after: ['Reviewed artist'] }
        ]
      }))
    }, 'batch');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const previewDialog = document.getElementById('previewDialog');
    const previewList = document.getElementById('changeList');
    const previewBox = previewDialog.getBoundingClientRect();
    const previewHeaderBox = previewDialog.querySelector('header').getBoundingClientRect();
    const previewFooterBox = previewDialog.querySelector('.modal-actions').getBoundingClientRect();
    previewList.scrollTop = previewList.scrollHeight;
    const previewLayout = {
      fitsViewport: previewBox.left >= 0 && previewBox.right <= innerWidth && previewBox.top >= 0 && previewBox.bottom <= innerHeight,
      rendersFiftyFiles: previewList.querySelectorAll('.preview-file').length === 50,
      listOwnsVerticalScroll: previewList.scrollHeight > previewList.clientHeight && getComputedStyle(previewList).overflowY === 'auto',
      headerAccessible: previewHeaderBox.top >= previewBox.top && previewHeaderBox.bottom <= previewBox.bottom,
      footerAccessible: previewFooterBox.top >= previewBox.top && previewFooterBox.bottom <= previewBox.bottom,
      controlsNotClipped: previewFooterBox.left >= previewBox.left && previewFooterBox.right <= previewBox.right
    };
    previewDialog.close();

    const editorTabOrder = [...document.querySelectorAll('#editorTabs .tab')].map((tab) => tab.dataset.tab);
    document.querySelector('[data-tab="lyrics"]').click();
    const lyricsPage = document.querySelector('[data-page="lyrics"]');
    const plainLyrics = document.getElementById('plainLyrics');
    const syncedLyrics = document.getElementById('syncedLyrics');
    const plainTab = document.getElementById('plainLyricsTab');
    plainTab.click();
    plainTab.focus();
    plainTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    keyboardFocus.lyricsArrowSelectsAndFocuses = document.activeElement.id === 'syncedLyricsTab'
      && document.activeElement.getAttribute('aria-selected') === 'true'
      && getComputedStyle(document.getElementById('syncedLyricsPanel')).display !== 'none';
    plainTab.click();
    plainLyrics.value = Array.from({ length: 80 }, (_, index) => 'Unicode lời bài hát ' + index).join('\\n');
    plainLyrics.dispatchEvent(new Event('input', { bubbles: true }));
    syncedLyrics.value = '[00:01.00] Dòng một\\n[00:02.00] Dòng hai';
    syncedLyrics.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-tab="basic"]').click();
    document.querySelector('[data-tab="lyrics"]').click();
    plainLyrics.scrollTop = plainLyrics.scrollHeight;
    const lyricsLayout = {
      exactTabOrder: editorTabOrder.join('|') === 'basic|album|extended|artwork|lyrics|technical',
      pageInsideEditor: lyricsPage.closest('#metadataForm') !== null && lyricsPage.classList.contains('selected'),
      draftsStayPerFile: state.drafts.get('layout-smoke-track')?.lyrics === plainLyrics.value && state.drafts.get('layout-smoke-track')?.syncedLyrics === syncedLyrics.value,
      plainAndSyncedSeparate: plainLyrics.value !== syncedLyrics.value,
      lrcValid: document.getElementById('syncedLyrics').getAttribute('aria-invalid') === 'false',
      contentOwnsScroll: plainLyrics.scrollHeight > plainLyrics.clientHeight && getComputedStyle(plainLyrics).overflowY === 'auto'
    };

    const lyricsCandidate = {
      id: 7001, trackName: 'Layout smoke track', artistName: 'Test artist', albumName: 'Test album', duration: 245,
      instrumental: false, plainLyrics: 'Plain preview', syncedLyrics: '[00:01.00] Synced preview', score: 78,
      confidence: 'medium', matchReason: 'Top candidates require review.'
    };
    for (let index = 0; index < 50; index += 1) {
      const fileId = index ? 'lyrics-review-' + index : 'layout-smoke-track';
      if (index) state.records.push({ ...state.records[0], fileId, absolutePath: '/synthetic/lyrics-review-' + index + '.flac', metadata: { ...state.records[0].metadata, title: 'Lyrics review ' + index } });
      state.lyricsById.set(fileId, { fileId, status: 'reviewRequired', source: 'LRCLIB', confidence: 'medium', reason: 'Ambiguous match', candidate: lyricsCandidate, candidates: [lyricsCandidate], reviewed: false });
    }
    const lyricsSearch = document.getElementById('globalSearch');
    lyricsSearch.value = 'layout-smoke.flac';
    lyricsSearch.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lyricsReviewRow = document.querySelector('.table-row[data-id="layout-smoke-track"]');
    if (!lyricsReviewRow) throw new Error('Lyrics Review fixture was not found by its filename.');
    lyricsReviewRow.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (state.activeId !== lyricsReviewRow.dataset.id) throw new Error('Lyrics Review fixture was not selected.');
    document.getElementById('reviewLyrics').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lyricsReviewBox = matchDialog.getBoundingClientRect();
    const lyricsTrackPanel = matchDialog.querySelector('.match-track-panel');
    const lyricsRows = [...matchDialog.querySelectorAll('.candidate')];
    const hasEightColumns = lyricsRows[0]?.querySelectorAll(':scope > [role="cell"]').length === 8;
    const startsUnselected = !lyricsRows[0]?.querySelector('input[type="radio"]').checked && document.getElementById('applyMatch').disabled;
    lyricsRows[0]?.querySelector('input[type="radio"]').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lyricsReviewLayout = {
      reusesMatchDialog: matchDialog.open && document.getElementById('matchDialogTitle').textContent === 'Lyrics Match Review',
      rendersFiftyTracks: matchDialog.querySelectorAll('.match-track').length === 50,
      trackListOwnsScroll: lyricsTrackPanel.scrollHeight > lyricsTrackPanel.clientHeight && getComputedStyle(lyricsTrackPanel).overflowY === 'auto',
      fitsViewport: lyricsReviewBox.left >= 0 && lyricsReviewBox.right <= innerWidth && lyricsReviewBox.top >= 0 && lyricsReviewBox.bottom <= innerHeight,
      hasEightColumns,
      startsUnselected,
      selectionEnablesApply: !document.getElementById('applyMatch').disabled,
      previewsLyrics: document.getElementById('matchComparison').textContent.includes('Synced preview')
    };
    matchDialog.close();

    const importDialog = document.getElementById('importDialog');
    const rememberImport = document.getElementById('rememberImport');
    document.getElementById('importFilesButton').click();
    const filesPrompt = importDialog.open && !rememberImport.checked;
    rememberImport.checked = true;
    importDialog.querySelector('[value="cancel"]').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    document.getElementById('importFolderButton').click();
    const folderPrompt = importDialog.open && !rememberImport.checked;
    importDialog.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const importCancelKeepsDrafts = state.drafts.size > 0 && state.settings.confirmImport === true;
    document.getElementById('clearButton').click();
    const clearDialog = document.getElementById('clearSessionDialog');
    const promptsForDrafts = clearDialog.open;
    clearDialog.close('cancel');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const cancelKeepsDrafts = state.drafts.size > 0;
    document.getElementById('clearButton').click();
    clearDialog.querySelector('[value="clear"]').click();
    // Clearing the library waits for a native IPC response before resetting the view.
    for (let attempt = 0; state.records.length && attempt < 200; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const clear = {
      filesPrompt,
      folderPrompt,
      importCancelKeepsDrafts,
      promptsForDrafts,
      cancelKeepsDrafts,
      recordsEmpty: state.records.length === 0 && !document.querySelector('.table-row'),
      selectionEmpty: state.selectedIds.size === 0 && state.activeId === null,
      inspectorHidden: document.querySelector('.inspector-bar').hidden && document.getElementById('editorPanel').hidden,
      filtersReset: state.search === '' && state.listFilter === '' && state.statusFilter === 'all',
      jobsReset: document.getElementById('jobTitle').textContent === 'Ready' && document.getElementById('jobBadge').textContent === '(0)',
      logsReset: document.getElementById('logViewport').textContent.trim() === 'No activity yet.',
      issuesReset: state.issues.length === 0 && document.getElementById('issueBadge').textContent === '(0)',
      themePreserved: root.dataset.theme === originalTheme
    };
    return { switchedTheme, restoredTheme, headerSettingsOpens, horizontalGrid, inspectorScroll, inspectorKeyboard, trackMenu, keyboardFocus, batchModal, activity, matchMenuFirstTheme, matchMenuSecondTheme, matchReview, previewLayout, lyricsLayout, lyricsReviewLayout, clear };
  })()`);
  const selection = await evaluate(`(async () => {
    const { state, applyMatchDraft, matchDraftSnapshot } = await import('./state/app-state.js');
    const header = document.getElementById('selectAll');
    const search = document.getElementById('globalSearch');
    const refresh = () => search.dispatchEvent(new Event('input', { bubbles: true }));
    const count = (expected) => state.selectedIds.size === expected &&
      document.getElementById('librarySelection').textContent === expected + ' checked' &&
      [...document.querySelectorAll('.table-row')].every(row =>
        row.querySelector('input').checked === state.selectedIds.has(row.dataset.id));
    const rows = () => document.querySelectorAll('.table-row input');
    state.records = Array.from({ length: 632 }, (_, index) => ({
      fileId: 'selection-' + index, absolutePath: '/synthetic/' + index + '.flac',
      durationSeconds: 180,
      metadata: { title: index < 12 ? '' : 'Track ' + index, album: index < 33 ? null : 'Album' }, status: {}
    }));
    refresh();
    header.click();
    const checkedPage = count(50) && header.checked && rows().length === 50 &&
      [...rows()].every(checkbox => checkbox.checked);
    const viewport = document.getElementById('tableViewport');
    viewport.scrollTop = viewport.scrollHeight;
    await new Promise(resolve => setTimeout(resolve, 0));
    const checkedAtBottom = viewport.scrollTop > 0 && count(50) && rows()[49]?.checked;
    viewport.scrollTop = 0;
    let applied = 0;
    let skipped = 0;
    for (let index = 0; index < 50; index++) {
      const record = state.records[index];
      if (index >= 33 && index < 48) {
        record.status = { matchStatus: 'no-match' };
        continue;
      }
      const snapshot = matchDraftSnapshot(record.fileId);
      const patch = index < 33 ? { album: 'Matched' } : { title: record.metadata.title };
      if (index < 12) patch.title = 'Track ' + (700 + index);
      const result = applyMatchDraft({ ...snapshot, fileId: record.fileId, patch }, snapshot);
      if (result.appliedFields.length) applied++;
      else skipped++;
    }
    refresh();
    const afterAutoApply = applied === 33 && skipped === 2 && count(50) && header.checked &&
      document.getElementById('allCount').textContent === '632' &&
      document.getElementById('dirtyCount').textContent === '33' &&
      [...rows()].filter(checkbox => checkbox.checked).length === 50;
    document.querySelector('[data-sort="title"]').click();
    const sortedDrafts = header.checked && count(50) &&
      document.querySelector('.table-row .title-cell').textContent.trim() === 'Track 12' &&
      document.querySelector('[data-id="selection-0"] .title-cell').textContent.trim() === 'Track 700';
    header.click();
    const clearedPage = count(0) && !header.checked && !header.indeterminate;
    document.getElementById('lastPage').click();
    header.click();
    const lastPage = count(32) && header.checked;
    document.getElementById('firstPage').click();
    rows()[0].click();
    const mixed = count(33) && header.indeterminate;
    header.click();
    const clearedMixed = count(32) && !header.indeterminate && !header.checked;
    header.click();
    const bothPages = count(82);
    document.getElementById('deselectButton').click();
    const clearedAll = count(0);
    rows()[0].click();
    rows()[3].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    const range = count(4);
    rows()[3].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    const clearedRange = count(0);
    search.value = 'Matched';
    refresh();
    header.click();
    const filtered = count(33);
    document.querySelector('[data-sort="album"]').click();
    const sorted = count(33) && header.checked;
    header.click();
    const clearedFilter = count(0);
    search.value = '';
    refresh();
    state.records[48].status = { matchStatus: 'skip' };
    state.records[49].status = { matchStatus: 'skip' };
    state.records[0].status = { matchStatus: 'failed' };
    state.records[1].status = { matchStatus: 'matched', matchError: { code: 'MATCH_PROVIDER_PARTIAL_FAILURE' } };
    state.records[33].status = { matchStatus: 'no-match', matchError: { code: 'MATCH_PROVIDER_PARTIAL_FAILURE' } };
    document.querySelector('[data-filter="dirty"]').click();
    const modifiedFilter = document.getElementById('dirtyCount').textContent === '32' &&
      rows().length === 32 && [...document.querySelectorAll('.table-row .status-cell')].every(cell => cell.textContent.trim() === 'Modified');
    document.querySelector('[data-filter="error"]').click();
    const errorFilter = document.getElementById('errorCount').textContent === '1' &&
      document.getElementById('draftCount').textContent === '33 drafts' &&
      rows().length === 1 && document.querySelector('.table-row .status-cell').textContent.trim() === 'Error';
    document.querySelector('[data-filter="skip"]').click();
    const skippedFilter = document.getElementById('librarySkippedCount').textContent === '2' &&
      rows().length === 2 && [...rows()].every(checkbox => checkbox.disabled) &&
      [...document.querySelectorAll('.table-row .status-cell')].every(cell => cell.textContent.trim() === 'Skip');
    document.querySelector('[data-filter="all"]').click();
    state.allTracksMode = 'no-match';
    refresh();
    const showImported = document.getElementById('showImportedTracks');
    const unmatchedOnly = !showImported.closest('label').hidden && !showImported.checked &&
      document.getElementById('allCount').textContent === '15' && rows().length === 15 &&
      [...document.querySelectorAll('.table-row .status-cell')].every(cell => cell.textContent.trim() === 'No Match Found');
    showImported.click();
    const allImported = rows().length === 50 && document.getElementById('allCount').textContent === '632';
    showImported.click();
    const restoredUnmatched = rows().length === 15 && document.getElementById('allCount').textContent === '15';
    state.allTracksMode = 'incomplete';
    state.records = [];
    state.drafts.clear();
    search.value = '';
    refresh();
    return { checkedPage, checkedAtBottom, afterAutoApply, sortedDrafts, clearedPage, lastPage, mixed, clearedMixed,
      bothPages, clearedAll, range, clearedRange, filtered, sorted, clearedFilter, modifiedFilter, errorFilter, skippedFilter,
      unmatchedOnly, allImported, restoredUnmatched };
  })()`);
  const virtualization = await evaluate(`(async () => {
    const { state } = await import('./state/app-state.js');
    const started = performance.now();
    state.pageSize = 200;
    state.records = Array.from({ length: 1250 }, (_, index) => ({
      fileId: 'smoke-' + index, absolutePath: '/synthetic/' + index + '.flac', format: 'FLAC',
      durationSeconds: 180, metadata: { title: 'Track ' + index, artist: ['Artist'], album: 'Album', genre: ['Genre'], date: '2026', trackNumber: String(index + 1), trackTotal: '1250' },
      artwork: [], capabilities: { writeTags: true }, status: {}
    }));
    const input = document.getElementById('globalSearch'); input.value = 'Track'; input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const result = { elapsedMs: Math.round((performance.now() - started) * 10) / 10, total: state.records.length, renderedRows: document.querySelectorAll('.table-row').length };
    state.records = []; state.pageSize = 50; input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true }));
    return result;
  })()`);
  const failed = results.some((result) => result.horizontalOverflow || result.zeroSizedCriticalRegion || result.outOfHorizontalBounds
      || result.overlappingCriticalRegions || result.counterOverlap || !result.bottomDocked || !result.editorTabsPinned
      || !result.editorTabsOneRow || !result.removedUiAbsent || !result.collapseButtonsAligned
      || result.tabScroll.some((tab) => !tab.reachesEnd || !tab.lastControlVisible))
    || !interactions.switchedTheme || !interactions.restoredTheme || !interactions.headerSettingsOpens || !interactions.inspectorKeyboard
    || !interactions.matchMenuFirstTheme || !interactions.matchMenuSecondTheme
    || Object.values(interactions.trackMenu).some((value) => !value)
    || Object.values(interactions.horizontalGrid).some((value) => !value)
    || Object.values(interactions.inspectorScroll).some((value) => !value)
    || Object.values(interactions.keyboardFocus).some((value) => !value)
    || Object.values(interactions.batchModal).some((value) => !value)
    || Object.values(interactions.activity).some((value) => !value)
    || Object.values(interactions.matchReview).some((value) => !value)
    || Object.values(interactions.previewLayout).some((value) => !value)
    || Object.values(interactions.lyricsLayout).some((value) => !value)
    || Object.values(interactions.lyricsReviewLayout).some((value) => !value)
    || Object.values(interactions.clear).some((value) => !value)
    || Object.values(selection).some((value) => !value)
    || virtualization.total !== 1250 || virtualization.renderedRows >= 100;
  return { passed: !failed, results, interactions, selection, virtualization };
}


module.exports = { runLayoutSmokeTest };
