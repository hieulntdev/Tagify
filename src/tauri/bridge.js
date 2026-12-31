import { Channel, invoke as tauriInvoke } from '@tauri-apps/api/core';

const listeners = new Map();
let pendingClose = false;
const events = new Channel(({ channel, payload }) => {
  if (channel === 'app:close-requested' && !listeners.has(channel)) pendingClose = true;
  for (const handler of listeners.get(channel) || []) handler(payload);
});
const eventSubscription = tauriInvoke('music_events', { events }).catch(() => {
  console.error('Could not subscribe to application events.');
});

const ready = (async () => {
  try {
    const key = 'music-metadata-editor.column-widths.v1';
    if (localStorage.getItem(key) !== null) return;
    const widths = await tauriInvoke('initial_column_widths');
    if (widths && localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(widths));
  } catch { /* Column width persistence is optional. */ }
})();

async function invoke(channel, payload = null) {
  await eventSubscription;
  return tauriInvoke('music_request', { channel, payload });
}

function subscribe(channel, handler) {
  if (!listeners.has(channel)) listeners.set(channel, new Set());
  const handlers = listeners.get(channel);
  handlers.add(handler);
  return () => handlers.delete(handler);
}

Object.defineProperty(window, 'musicApp', { value: Object.freeze({
  app: Object.freeze({
    diagnostics: () => invoke('app:diagnostics'),
    clearCache: () => invoke('cache:clear'),
    status: () => invoke('app:status', { deferCredentials: true }),
    setTheme: (theme) => invoke('app:set-theme', theme),
    openDataDirectory: () => invoke('app:open-data-directory'),
    openRepository: () => invoke('app:open-repository'),
    quitAfterSave: () => invoke('app:quit-after-save'),
    canClose: () => invoke('app:can-close'),
    respondToClose: (approved) => invoke('app:close-response', approved),
    onCloseRequested: (handler) => {
      subscribe('app:close-requested', handler);
      if (pendingClose) {
        pendingClose = false;
        handler();
      }
    }
  }),
  ready,
  documentation: TAGIFY_DOCUMENTATION,
  settings: Object.freeze({ reset: () => invoke('settings:reset'), get: () => invoke('settings:get'), set: (patch) => invoke('settings:set', patch) }),
  output: Object.freeze({ pickFolder: () => invoke('output:pick-folder') }),
  library: Object.freeze({
    pickFiles: () => invoke('library:pick-files'),
    pickFolder: () => invoke('library:pick-folder'),
    clear: () => invoke('library:clear'),
    resetForImport: (paths) => invoke('library:reset-for-import', { paths }),
    scan: (request) => invoke('library:scan', request),
    list: () => invoke('library:list'),
    onRecordUpdated: (handler) => subscribe('library:record-updated', handler),
    onRefresh: (handler) => subscribe('library:refresh', handler)
  }),
  metadata: Object.freeze({
    get: (fileId) => invoke('metadata:get', { fileId }),
    markReviewed: (fileId) => invoke('metadata:mark-reviewed', { fileId }),
    preview: (request) => invoke('metadata:preview', request),
    save: (previewId) => invoke('metadata:save', { previewId }),
    retryAudit: (auditId) => invoke('metadata:retry-audit', { auditId })
  }),
  batch: Object.freeze({
    preview: (request) => invoke('batch:preview', request),
    save: (previewId) => invoke('batch:save', { previewId })
  }),
  artwork: Object.freeze({
    thumbnail: (fileId, imageHash) => invoke('artwork:thumbnail', { fileId, imageHash }),
    pick: () => invoke('artwork:pick'),
    stageRemote: (url) => invoke('artwork:stage-remote', { url })
  }),
  rename: Object.freeze({
    preview: (request) => invoke('rename:preview', request),
    apply: (previewId) => invoke('rename:apply', { previewId })
  }),
  match: Object.freeze({
    search: (request) => invoke('match:search', request),
    startBatch: (fileIds, mode) => invoke('match:batch-start', { fileIds, mode }),
    onDraftProposal: (handler) => subscribe('match:draft-proposal', handler),
    acknowledgeDraft: (result) => invoke('match:draft-result', result),
    fingerprint: (fileId) => invoke('match:fingerprint', { fileId }),
    coverUrl: (releaseId) => invoke('match:cover-url', { releaseId })
  }),
  lyrics: Object.freeze({
    search: (request) => invoke('lyrics:search', request),
    startBatch: (items) => invoke('lyrics:batch-start', { items })
  }),
  jobs: Object.freeze({
    cancel: (jobId) => invoke('jobs:cancel', { jobId }),
    onProgress: (handler) => subscribe('jobs:progress', handler)
  }),
  system: Object.freeze({ openPath: (fileId) => invoke('system:open-path', { fileId }), copyText: (text) => tauriInvoke('plugin:clipboard-manager|write_text', { text }) }),
  events: Object.freeze({
    onWorkerStatus: (handler) => subscribe('worker:status', handler),
    onWorkerEvent: (handler) => subscribe('worker:event', handler),
    onDiagnostic: (handler) => subscribe('worker:diagnostic', handler)
  })
}) });
