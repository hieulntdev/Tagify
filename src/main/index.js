'use strict';

const readline = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { application, userAgent } = require('./application');
const { privateDirectory } = require('./services/profile');
const { Settings, validateSettings } = require('./services/settings');
const { providerRequest } = require('./services/provider-http');
const { PythonBridge } = require('./workers/python-bridge');
const { JobManager } = require('./jobs/job-manager');
const { MusicBrainzService, candidatesFromAcoustId } = require('./services/musicbrainz.service');
const { MetadataMatchService, normalizeCandidate, calculateMatchScore, skippedMatch, classifyMatchResult } = require('./services/metadata-match.service');
const { selectBestMatch } = require('./services/auto-match.service');
const { matchesTwoFields } = require('./services/match-fields');
const { LrclibService, validateLrc } = require('./services/lrclib.service');
const { validateTemplate } = require('./services/rename.service');
const { buildBatchPatch, changesForPatch } = require('./services/batch-metadata.service');
const { beginMatchStatus, reviewedStatus, savedStatus } = require('./services/record-workflow');
const { OutputFolderSession, pathKey, planOutputEntries, validateOutputFolder } = require('./services/output.service');
const { AUDIO_EXTENSIONS, MAX_ARTWORK_BYTES, AUTO_MATCH_CONCURRENCY, MAX_AUTO_APPLY_TRACKS } = require('../shared/constants');
const { AppError, object, string, stringArray, fileIds, autoMatchFileIds, batchPreviewItems, metadataPatch, batchOperations, publicError } = require('../shared/schemas');

const dataDir = process.env.MUSIC_METADATA_DATA_DIR;
const workerExecutable = process.env.MUSIC_METADATA_WORKER_EXECUTABLE;
if (!dataDir || !workerExecutable) throw new Error('Start the metadata backend from the Tauri host.');
const handlers = new Map();
const nativeRequests = new Map();
let nativeRequestId = 0;
const library = new Map();
let libraryGeneration = 0;
let resettingLibrary = false;
let pickingImport = false;
let scanningLibrary = false;
let pendingImport = null;
const importedRoots = new Set();
const stagedArtwork = new Map();
const pendingDrafts = new Map();
const previews = new Map();
const activeOutputPaths = new Set();
const outputFolderSession = new OutputFolderSession();
const jobs = new JobManager();
const musicBrainz = new MusicBrainzService();
const settingsStore = new Settings(dataDir, requestNative);
const metadataMatcher = new MetadataMatchService({
  musicBrainz,
  checkCredentials: () => settingsStore.statuses(),
  getCredential: (key) => settingsStore.get(key)
});
const lrclib = new LrclibService({ userAgent });
const shutdownController = new AbortController();
let worker;
let workerStatus = { ready: false, starting: true, message: 'Starting metadata worker…' };
let shuttingDown = false;
const activeRequests = new Set();
let clearingCache = false;
let shutdownPromise = null;

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function send(channel, payload) {
  writeMessage({ kind: 'event', channel, payload });
}

function credentialPending() {
  return [...nativeRequests.values()].some(request => request.action === 'credential-store');
}

function requestNative(action, payload = null) {
  const id = ++nativeRequestId;
  return new Promise((resolve, reject) => {
    nativeRequests.set(id, { action, resolve, reject });
    writeMessage({ kind: 'native', id, action, payload });
  });
}

function handle(channel, callback) {
  handlers.set(channel, callback);
}

async function dispatch(channel, payload) {
  if (shuttingDown) return { ok: false, error: { code: 'APP_SHUTTING_DOWN', message: 'The application is shutting down.' } };
  if (resettingLibrary && !['match:draft-result', 'app:can-close'].includes(channel)) {
    return { ok: false, error: { code: 'IMPORT_BUSY', message: 'The current library is being replaced.' } };
  }
  if (clearingCache && !['app:status', 'app:can-close'].includes(channel)) {
    return { ok: false, error: { code: 'CACHE_BUSY', message: 'Wait for cache clearing to finish.' } };
  }
  const handler = handlers.get(channel);
  if (!handler) return { ok: false, error: { code: 'UNAUTHORIZED', message: 'Unknown application request.' } };
  if (['settings:set', 'settings:reset'].includes(channel) && credentialPending()) {
    return { ok: false, error: { code: 'SETTINGS_BUSY', message: 'Finish the credential request before changing Settings.' } };
  }
  const request = { channel };
  activeRequests.add(request);
  try { return { ok: true, result: await handler(payload) }; }
  catch (error) { return { ok: false, error: publicError(error) }; }
  finally { activeRequests.delete(request); }
}

function cleanupTemporaryArtwork() {
  for (const item of stagedArtwork.values()) {
    if (!item.temporary) continue;
    try { fs.unlinkSync(item.path); } catch (error) { if (error.code !== 'ENOENT') console.error('Could not remove temporary artwork.'); }
  }
  stagedArtwork.clear();
}

async function performShutdown() {
  shuttingDown = true;
  shutdownController.abort();
  jobs.cancelAll();
  const workerStop = worker ? worker.stop({ gracefulTimeout: 3000, forceTimeout: 1500 }) : Promise.resolve();
  const [, jobsResult] = await Promise.allSettled([workerStop, jobs.waitForIdle(5000)]);
  if (jobsResult.status === 'fulfilled' && !jobsResult.value) console.error('Timed out waiting for active jobs to settle during shutdown.');
  previews.clear();
  cleanupTemporaryArtwork();
  workerStatus = { ready: false, message: 'Metadata worker stopped.' };
}

function requestShutdown(exitCode = 0) {
  if (exitCode) process.exitCode = exitCode;
  if (!shutdownPromise) {
    for (const pending of nativeRequests.values()) pending.reject(new Error('Application is shutting down.'));
    nativeRequests.clear();
    shutdownPromise = performShutdown().catch(() => console.error('Shutdown cleanup failed.'));
  }
  return shutdownPromise;
}

function recordFor(id) {
  const record = library.get(id);
  if (!record) throw new AppError('FILE_NOT_FOUND', 'This track is no longer in the current library.');
  return record;
}

function signature(record) { return { fileSize: record.fileSize, modifiedTimeNs: record.modifiedTimeNs }; }

function publicRecord(record, includeArtwork = true) {
  if (includeArtwork) return record;
  return { ...record, artwork: (record.artwork || []).map(({ previewDataUrl, ...item }) => item) };
}

function recordStatusObject(record) {
  if (record?.status && typeof record.status === 'object' && !Array.isArray(record.status)) return record.status;
  return { processingStatus: typeof record?.status === 'string' ? record.status : 'ready' };
}

function publishRecord(record, clearDraft = false) {
  library.set(record.fileId, record);
  send('library:record-updated', { record: publicRecord(record, false), clearDraft });
  return record;
}

function updateRecordStatus(fileId, patch, { clearDraft = false } = {}) {
  const source = recordFor(fileId);
  return publishRecord({ ...source, status: { ...recordStatusObject(source), ...patch } }, clearDraft);
}

function statusError(error, fallbackCode = 'INTERNAL_ERROR') {
  return publicError(error, fallbackCode);
}

function isConflictError(error) {
  return ['FILE_CHANGED', 'OUTPUT_EXISTS', 'DUPLICATE_OUTPUT', 'OUTPUT_CONFLICT', 'RENAME_COLLISION'].includes(error?.code);
}

function resolveArtworkOperation(input) {
  if (input?.mode === 'replace') {
    const staged = stagedArtwork.get(input.token);
    if (!staged) throw new AppError('ARTWORK_EXPIRED', 'Choose the artwork file again.');
    return { mode: 'replace', path: staged.path, imageHash: staged.imageHash };
  }
  return input?.mode === 'remove' ? { mode: 'remove' } : null;
}

function artworkChange(record, operation) {
  const images = record.artwork || [];
  const replace = operation.mode === 'replace';
  if (replace && images.filter((image) => image.type === 3).length > 1) {
    throw new AppError('AMBIGUOUS_ARTWORK', 'Multiple covers found. Tagify cannot safely identify which one to replace.');
  }
  return {
    field: 'artwork',
    before: `${images.length} embedded image(s)`,
    after: replace ? `Replace front cover (${operation.imageHash.slice(0, 12)})` : 'Remove all embedded images'
  };
}

async function stageRemoteArtwork(url, signal) {
  const response = await providerRequest('artwork', url, {
    signal: AbortSignal.any([signal, shutdownController.signal, AbortSignal.timeout(20000)]),
    headers: { 'User-Agent': musicBrainz.userAgent }, maxBytes: MAX_ARTWORK_BYTES,
    tooLarge: new AppError('ARTWORK_TOO_LARGE', 'Artwork must be 15 MB or smaller.')
  });
  if (!response.ok) throw new AppError('NETWORK_ERROR', `Artwork download failed (HTTP ${response.status}).`);
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!['image/png', 'image/jpeg'].includes(mime)) {
    response.discard();
    throw new AppError('INVALID_ARTWORK', 'Expected PNG or JPEG artwork.');
  }
  const bytes = await response.bytes();
  const extension = mime === 'image/png' ? '.png' : '.jpg';
  const staging = path.join(dataDir, 'artwork-staging');
  privateDirectory(staging);
  const target = path.join(staging, `artwork-${crypto.randomUUID()}${extension}`);
  try {
    fs.writeFileSync(target, bytes, { mode: 0o600, flag: 'wx' });
    const details = await worker.request('stage_artwork', { path: target });
    signal.throwIfAborted();
    const token = crypto.randomUUID();
    stagedArtwork.set(token, { path: target, imageHash: details.imageHash, createdAt: Date.now(), temporary: true });
    return { token, ...details };
  } catch (error) {
    if (error.code !== 'EEXIST') fs.rmSync(target, { force: true });
    throw error;
  }
}

function proposeDraft(jobId, record, match) {
  const proposalId = crypto.randomUUID();
  const expiresAt = Date.now() + 15000;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      pendingDrafts.delete(proposalId);
      shutdownController.signal.removeEventListener('abort', abort);
    };
    const abort = () => { cleanup(); reject(shutdownController.signal.reason); };
    const timer = setTimeout(() => {
      cleanup();
      reject(new AppError('DRAFT_APPLY_TIMEOUT', 'The editor did not acknowledge the draft update.'));
    }, 15000);
    pendingDrafts.set(proposalId, {
      match,
      complete(result) { cleanup(); resolve(result); }
    });
    shutdownController.signal.addEventListener('abort', abort, { once: true });
    send('match:draft-proposal', {
      proposalId, expiresAt, jobId, fileId: record.fileId, absolutePath: record.absolutePath,
      ...signature(record), patch: match.patch, artwork: match.artwork
    });
  });
}

function sameSource(record, current) {
  return record.absolutePath === current.absolutePath && record.fileSize === current.fileSize &&
    record.modifiedTimeNs === current.modifiedTimeNs;
}

function skipCompleteTrack(record) {
  const skipped = skippedMatch(record);
  if (skipped) updateRecordStatus(record.fileId, { processingStatus: 'skip', matchStatus: 'skip', matchError: null });
  return skipped;
}

function handleMatchFailure(record, error, signal) {
  const current = library.get(record.fileId);
  if (current && sameSource(record, current) && recordStatusObject(current).processingStatus !== 'saving') {
    const cancelled = signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
    updateRecordStatus(record.fileId, cancelled
      ? { processingStatus: 'cancelled', matchStatus: 'cancelled', matchError: null }
      : { processingStatus: 'error', matchStatus: 'failed', matchError: statusError(error, 'MATCH_FAILED') });
  }
  throw error;
}

async function autoApplyMatch(record, job, { signal }) {
  record = recordFor(record.fileId);
  try {
    return await applyBestMatch(record, job, signal);
  } catch (error) {
    handleMatchFailure(record, error, signal);
  }
}

async function applyBestMatch(record, job, signal) {
  const skipped = skipCompleteTrack(record);
  if (skipped) return { status: 'skipped', result: skipped };
  const result = await metadataMatcher.searchTrack(record, { signal, keepProviderCandidates: true });
  const match = await selectBestMatch(record, result, {
    signal, coverUrl: (id) => musicBrainz.coverArtUrl(id), stageArtwork: stageRemoteArtwork
  });
  const providerErrors = result.providerErrors;
  const outcome = classifyMatchResult({ ...result, candidates: match ? [match] : [] });
  const source = recordFor(record.fileId);
  const sourceStatus = recordStatusObject(source);
  const sourceChanged = !sameSource(record, source) || sourceStatus.processingStatus === 'saving';
  const details = { providerErrors, selection: match?.selection, artworkErrors: match?.artworkErrors };
  let keepArtwork = false;
  try {
    signal.throwIfAborted();
    if (sourceChanged) return { status: 'skipped', result: { ...details, reason: 'SOURCE_CHANGED' } };
    if (!match) {
      updateRecordStatus(record.fileId, {
        processingStatus: outcome.matchStatus, matchStatus: outcome.matchStatus, reviewStatus: null, matchError: outcome.matchError
      });
      return { status: outcome.jobStatus, result: details };
    }
    // An in-flight proposal can finish just before the editor cancels the batch.
    // Its acknowledgement records the actual outcome before the job stops.
    const draft = await proposeDraft(job.id, record, match);
    keepArtwork = draft.appliedFields.includes('artwork');
    if (draft.status === 'applied' || draft.reason === 'NO_CHANGES') {
      const current = recordFor(record.fileId);
      if (sameSource(record, current) && recordStatusObject(current).processingStatus !== 'saving') {
        if (draft.status === 'applied') {
          const matched = { ...current, status: { ...beginMatchStatus(current), matchStatus: 'matched' } };
          publishRecord({ ...matched, status: reviewedStatus(matched) });
        } else {
          updateRecordStatus(record.fileId, { processingStatus: 'matched', matchStatus: 'matched', matchError: null });
        }
      }
    }
    return { status: draft.status, result: { ...details, ...draft } };
  } finally {
    if (match?.artwork && !keepArtwork) {
      const token = match.artwork.token;
      const staged = stagedArtwork.get(token);
      if (staged) {
        stagedArtwork.delete(token);
        try { fs.rmSync(staged.path, { force: true }); }
        catch (error) { send('worker:diagnostic', { message: publicError(error).message }); }
      }
    }
  }
}

async function withOutputLock(entry, action) {
  const key = pathKey(entry.outputPath);
  if (activeOutputPaths.has(key)) throw new AppError('OUTPUT_BUSY', 'Another save is already writing this Output file.');
  activeOutputPaths.add(key);
  try { return await action(); }
  finally { activeOutputPaths.delete(key); }
}

function savePreview(type, entries, extra = {}) {
  const previewId = crypto.randomUUID();
  const preview = { previewId, type, entries, createdAt: Date.now(), ...extra };
  previews.set(previewId, preview);
  setTimeout(() => previews.delete(previewId), 10 * 60 * 1000).unref();
  return preview;
}

function lookupMetadata(input, record) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : record.metadata || {};
  const title = typeof value.title === 'string' ? value.title.slice(0, 1000) : '';
  const album = typeof value.album === 'string' ? value.album.slice(0, 1000) : '';
  const rawArtist = Array.isArray(value.artist) ? value.artist : typeof value.artist === 'string' ? [value.artist] : [];
  return { title, album, artist: rawArtist.filter((item) => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 1000)) };
}

function addLyricsOutputPlan(entry, record) {
  const synced = Object.hasOwn(entry.patch || {}, 'syncedLyrics') ? entry.patch.syncedLyrics : record.metadata?.syncedLyrics;
  const exportSidecar = Boolean(synced) && settingsStore.preferences().exportLrcSidecar;
  const sidecarPath = path.join(path.dirname(entry.outputPath), `${path.basename(entry.outputPath, path.extname(entry.outputPath))}.lrc`);
  const sidecarConflict = fs.existsSync(sidecarPath);
  if (!exportSidecar) return {
    ...entry, exportLrcSidecar: false, sidecarPath: null,
    lyricsWarning: synced && sidecarConflict
      ? `An existing ${path.basename(sidecarPath)} may take priority over embedded lyrics in Navidrome.`
      : null
  };
  return {
    ...entry, patch: { ...entry.patch, syncedLyrics: synced }, exportLrcSidecar: true, sidecarPath,
    outputConflict: entry.outputConflict || (sidecarConflict ? 'OUTPUT_EXISTS' : null),
    changes: [...entry.changes, { field: 'LRC sidecar', before: '(none)', after: sidecarPath }]
  };
}

async function checkOutputNames(entries, outputFolder, rename = false) {
  const errors = await worker.request('check_output_names', {
    outputFolder, rename,
    entries: entries.map(({ outputPath, sidecarPath }) => sidecarPath ? [outputPath, sidecarPath] : [outputPath])
  });
  if (outputFolder !== outputFolderSession.current) {
    throw new AppError('OUTPUT_FOLDER_CHANGED', 'The Output Folder changed. Generate a new preview.');
  }
  return entries.map((entry, index) => {
    const outputError = errors[index];
    if (!outputError || (outputError.code === 'OUTPUT_EXISTS' && entry.outputConflict)) return entry;
    return { ...entry, outputConflict: outputError.code, outputError, conflict: true };
  });
}

function requireValidOutput(entry) {
  if (entry.outputConflict) {
    throw new AppError(entry.outputConflict, entry.outputError?.message || (entry.outputConflict === 'OUTPUT_EXISTS'
      ? 'The Output file already exists.' : 'Multiple source files map to the same Output name.'));
  }
}

function emitLyricsLookupDiagnostic(result) {
  const candidate = result?.candidate;
  const synced = candidate?.syncedLyrics || '';
  const validation = validateLrc(synced);
  const syncedLines = validation.valid ? String(synced).split(/\r?\n/u).filter((line) => /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/u.test(line)).length : 0;
  send('worker:diagnostic', { message: '[Lyrics] Source: LRCLIB' });
  send('worker:diagnostic', { message: `[Lyrics] Plain: ${candidate?.plainLyrics ? 'Available' : 'Unavailable'}` });
  send('worker:diagnostic', { message: `[Lyrics] Synced: ${synced ? 'Available' : 'Unavailable'}` });
  send('worker:diagnostic', { message: `[Lyrics] Synced lines: ${syncedLines}` });
  if (synced && !validation.valid) send('worker:diagnostic', { message: '[Lyrics] Timestamp validation: Failed' });
  send('worker:diagnostic', { message: `[Lyrics] Lookup result: ${result?.status || 'unknown'}` });
}

function getPreview(previewId, type) {
  const preview = previews.get(string(previewId, 'previewId', { max: 64, allowEmpty: false }));
  if (!preview || preview.type !== type || Date.now() - preview.createdAt > 10 * 60 * 1000) {
    throw new AppError('PREVIEW_EXPIRED', 'This preview expired. Review the changes again before saving.');
  }
  return preview;
}

async function saveEntry(entry, batchSave = false) {
  try {
    return await withOutputLock(entry, () => worker.request('save_metadata', { ...entry, batchSave }, 120000));
  } catch (error) {
    if (['WORKER_UNAVAILABLE', 'WORKER_TIMEOUT', 'WORKER_STOPPED'].includes(error.code)) {
      const targets = [entry.outputPath, entry.sidecarPath].filter(Boolean).map((path) => ({
        state: fs.existsSync(path) ? 'present' : 'not_observed'
      }));
      error.details = { state: 'unknown', targets };
      error.message += ' Check Output before retrying.';
    }
    throw error;
  }
}

async function markSourceSaved(fileId, outputPath) {
  const source = recordFor(fileId);
  const record = {
    ...source,
    lastOutputPath: outputPath,
    status: savedStatus(source)
  };
  return publishRecord(record, true);
}

function registerHandlers() {
  handle('app:status', async (payload) => {
    let settings, settingsError;
    try {
      settings = payload?.deferCredentials === true ? settingsStore.snapshot() : await settingsStore.visible();
    } catch (error) { settingsError = publicError(error); }
    return {
      application,
      worker: workerStatus,
      settings, settingsError,
      outputFolder: outputFolderSession.current,
      count: library.size
    };
  });
  handle('app:can-close', async (payload) => {
    const writing = settingsStore.writingCredential || clearingCache || worker.unfinishedWrites.size > 0 || jobs.hasActiveType('batch-save')
      || [...activeRequests].some(({ channel }) =>
        ['metadata:save', 'metadata:retry-audit', 'batch:save', 'rename:apply', 'output:pick-folder', 'settings:set', 'settings:reset'].includes(channel));
    if (payload?.commit === true && !writing) {
      settingsStore.closing = true;
      shuttingDown = true;
    }
    return { writing, credentialPending: credentialPending(), busy: jobs.activeRuns.size > 0 || activeRequests.size > 1 };
  });
  handle('cache:clear', async () => {
    if (jobs.activeRuns.size || activeRequests.size > 1 || worker.pending.size || worker.unfinishedWrites.size) {
      throw new AppError('CACHE_BUSY', 'Wait for active tasks to finish before clearing the cache.');
    }
    clearingCache = true;
    try {
      const result = await worker.request('clear_cache');
      musicBrainz.cache.clear();
      metadataMatcher.searchCache.clear();
      lrclib.cache.clear();
      return result;
    } finally {
      clearingCache = false;
    }
  });
  handle('app:diagnostics', async () => {
    let settings;
    try { settings = await settingsStore.visible(); } catch (error) {
      if (!error.code?.startsWith('SETTINGS_')) throw error;
    }
    const fpcalc = worker.ready && settings ? await worker.request('fpcalc_status', { configuredPath: settings.fpcalcPath }) : null;
    return {
      worker: { ready: worker.ready && workerStatus.ready, version: workerStatus.version, mutagen: workerStatus.mutagen },
      platform: process.platform, architecture: process.arch,
      discogs: settings?.discogsToken == null ? null : Boolean(settings.discogsToken),
      acoustId: settings?.acoustIdApiKey == null ? null : Boolean(settings.acoustIdApiKey),
      fpcalc: fpcalc?.available
    };
  });
  handle('settings:get', () => settingsStore.visible());
  handle('settings:reset', () => settingsStore.reset());
  handle('settings:set', async (payload) => {
    const patch = object(payload, 'settings');
    validateSettings(patch);
    if (Object.hasOwn(patch, 'fpcalcPath')) {
      const executable = string(patch.fpcalcPath, 'fpcalcPath', { max: 4096 }).trim();
      if (executable && executable !== settingsStore.preferences().fpcalcPath
          && !await requestNative('confirm-fpcalc', executable)) {
        throw new AppError('FPCALC_NOT_CONFIRMED', 'The Chromaprint executable path was not changed.');
      }
    }
    return settingsStore.update(patch);
  });

  handle('output:pick-folder', async () => {
    const current = outputFolderSession.current;
    const result = await requestNative('pick-output', current && fs.existsSync(current) ? current : null);
    if (result.canceled) return { canceled: true, path: current };
    const outputFolder = outputFolderSession.select(
      result.filePaths[0],
      [...library.values()].map((record) => record.absolutePath),
      [...importedRoots]
    );
    previews.clear();
    // Only the native picker and the current library's scope checks can authorize reconciliation.
    let recovery;
    try {
      recovery = await worker.request('recover_output', { outputFolder }, 120000);
    } catch {
      recovery = { unavailable: true };
    }
    return { canceled: false, path: outputFolder, recovery };
  });

  async function pickImport(directory) {
    if (pickingImport || scanningLibrary) throw new AppError('IMPORT_BUSY', 'Wait for the current import to finish.');
    pickingImport = true;
    pendingImport = null;
    try {
      const result = await requestNative(directory ? 'pick-folder' : 'pick-files',
        directory ? null : AUDIO_EXTENSIONS.map((value) => value.slice(1)));
      if (result.canceled || !result.filePaths.length) {
      await worker.request('cancel_import');
      return { canceled: true, paths: [] };
    }
      const paths = result.filePaths.map((entry) => path.resolve(entry));
      const recursive = directory && settingsStore.preferences().recursiveImport;
      const canonical = await worker.request('authorize_import', { paths, directory, recursive });
      pendingImport = { locations: new Map(paths.map((selected, index) => [selected, canonical[index]])), directory, recursive };
      return { canceled: false, paths };
    } finally {
      pickingImport = false;
    }
  }
  handle('library:pick-files', () => pickImport(false));
  handle('library:pick-folder', () => pickImport(true));

  function selectedPaths(payload) {
    object(payload, 'scan request');
    const paths = [...new Set(stringArray(payload.paths, 'paths', 2000).map((entry) => {
      if (!path.isAbsolute(entry) || entry.includes('\0')) throw new AppError('INVALID_PATH', 'Select a location using the import dialog.');
      return path.resolve(entry);
    }))];
    if (!paths.length || !pendingImport || paths.some((selected) => !pendingImport.locations.has(selected))) {
      throw new AppError('INVALID_PATH', 'Scan paths must come from the current native import dialog.');
    }
    return paths;
  }

  async function resetLibrary(keepPending) {
    if (pickingImport || scanningLibrary) throw new AppError('IMPORT_BUSY', 'Wait for the current import to finish.');
    resettingLibrary = true;
    try {
      if (!await jobs.resetForImport()) {
        throw new AppError('IMPORT_BUSY', 'Current tasks are still stopping. Try importing again when they finish.');
      }
      await worker.request('reset_import', { keepPending });
      if (!keepPending) pendingImport = null;
      libraryGeneration++;
      library.clear();
      importedRoots.clear();
      previews.clear();
      cleanupTemporaryArtwork();
      return { cleared: true };
    } finally {
      resettingLibrary = false;
    }
  }
  handle('library:reset-for-import', async (payload) => {
    selectedPaths(payload);
    return resetLibrary(true);
  });
  handle('library:clear', () => resetLibrary(false));

  handle('library:scan', async (payload) => {
    if (pickingImport || scanningLibrary) throw new AppError('IMPORT_BUSY', 'Wait for the current import to finish.');
    const paths = selectedPaths(payload);
    const { directory, recursive, locations } = pendingImport;
    pendingImport = null;
    scanningLibrary = true;
    try {
      const result = await worker.request('scan', {
        paths, recursive: recursive && payload.recursive !== false,
        scanId: Number.isSafeInteger(payload.scanId) ? payload.scanId : undefined
      }, 10 * 60 * 1000);
      for (const selected of paths) {
        const canonical = locations.get(selected);
        importedRoots.add(directory ? canonical : path.dirname(canonical));
      }
      for (const record of result.records) library.set(record.fileId, record);
      return { ...result, records: result.records.map((record) => publicRecord(record, false)) };
    } finally {
      scanningLibrary = false;
    }
  });
  handle('library:list', async () => [...library.values()].map((record) => publicRecord(record, false)));
  handle('artwork:thumbnail', async (payload) => {
    const request = object(payload);
    const fileId = string(request.fileId, 'fileId', { max: 128, allowEmpty: false });
    const record = recordFor(fileId);
    const imageHash = record.artwork?.[0]?.imageHash;
    if (!imageHash || imageHash !== request.imageHash) return null;
    const thumbnail = await worker.request('artwork_thumbnail', { path: record.absolutePath, imageHash });
    return library.get(fileId)?.artwork?.[0]?.imageHash === imageHash ? thumbnail : null;
  });
  handle('metadata:get', async (payload) => {
    const id = string(object(payload).fileId, 'fileId', { max: 128, allowEmpty: false });
    const record = recordFor(id);
    const generation = libraryGeneration;
    try {
      const fresh = await worker.request('read_metadata', { path: record.absolutePath });
      if (generation !== libraryGeneration) throw new AppError('FILE_NOT_FOUND', 'The library has been replaced.');
      // A match or review can finish while the worker is reading the file.
      const previousStatus = recordStatusObject(recordFor(id));
      const hasOtherError = Boolean(previousStatus.saveError || previousStatus.matchError || previousStatus.error || previousStatus.failed);
      const merged = {
        ...fresh,
        status: {
          ...(fresh.status || {}),
          ...previousStatus,
          processingStatus: previousStatus.processingStatus === 'error' && !hasOtherError ? 'ready' : previousStatus.processingStatus,
          readError: null
        }
      };
      // The full preview belongs to this inspection, not the library.
      library.set(id, publicRecord(merged, false));
      return merged;
    } catch (error) {
      if (generation === libraryGeneration) updateRecordStatus(id, { processingStatus: 'error', readError: statusError(error, 'READ_FAILED') });
      throw error;
    }
  });
  handle('metadata:preview', async (payload) => {
    const request = object(payload, 'preview request');
    const record = recordFor(string(request.fileId, 'fileId', { max: 128, allowEmpty: false }));
    const patch = metadataPatch(request.patch || {});
    const artworkOperation = resolveArtworkOperation(request.artworkOperation);
    const result = await worker.request('preview_changes', { path: record.absolutePath, signature: signature(record), patch, artworkOperation });
    if (artworkOperation) result.changes = result.changes.map((change) =>
      change.field === 'artwork' ? artworkChange(record, artworkOperation) : change);
    let entries = [{ fileId: record.fileId, path: record.absolutePath, signature: signature(record), patch, artworkOperation, changes: result.changes, conflict: result.conflict }];
    entries = planOutputEntries(entries, outputFolderSession.current, [...importedRoots]).map((entry) => addLyricsOutputPlan(entry, record));
    entries = await checkOutputNames(entries, entries[0].outputFolder);
    updateRecordStatus(record.fileId, {
      conflict: Boolean(entries[0].conflict || entries[0].outputConflict),
      conflictError: entries[0].outputConflict || (entries[0].conflict ? 'FILE_CHANGED' : null)
    });
    return savePreview('metadata', entries, {
      conflicts: entries[0].conflict || entries[0].outputConflict ? 1 : 0,
      warnings: [result.writable ? null : result.readOnlyReason, entries[0].lyricsWarning, entries[0].outputError?.message].filter(Boolean),
      outputFolder: entries[0].outputFolder
    });
  });
  handle('metadata:mark-reviewed', async (payload) => {
    const request = object(payload, 'review request');
    const fileId = string(request.fileId, 'fileId', { max: 128, allowEmpty: false });
    const source = recordFor(fileId);
    const status = reviewedStatus(source);
    return publishRecord({ ...source, status: { ...status, matchError: null } }, false);
  });
  handle('metadata:retry-audit', async (payload) => {
    const auditId = string(object(payload).auditId, 'auditId', { max: 64, allowEmpty: false });
    return worker.request('retry_audit', { auditId });
  });
  handle('metadata:save', async (payload) => {
    const preview = getPreview(object(payload).previewId, 'metadata');
    const entry = preview.entries[0];
    if (!entry.changes.length) return { unchanged: true };
    previews.delete(preview.previewId);
    try {
      updateRecordStatus(entry.fileId, { processingStatus: 'saving', saved: false, done: false, outputVerified: false, saveError: null });
      requireValidOutput(entry);
      validateOutputFolder(entry.outputFolder, [entry.path], [...importedRoots]);
      const result = await saveEntry(entry);
      return {
        sourceRecord: await markSourceSaved(entry.fileId, result.outputPath),
        outputRecord: result.record,
        outputPath: result.outputPath,
        sidecarPath: result.sidecarPath || null,
        publication: result.publication,
        audit: result.audit
      };
    } catch (error) {
      updateRecordStatus(entry.fileId, {
        processingStatus: 'error',
        saved: false,
        done: false,
        outputVerified: false,
        saveError: statusError(error, 'SAVE_FAILED'),
        conflict: isConflictError(error) || recordStatusObject(recordFor(entry.fileId)).conflict
      });
      throw error;
    }
  });

  handle('batch:preview', async (payload) => {
    const request = object(payload, 'batch preview');
    const snapshots = request.items
      ? batchPreviewItems(request.items)
      : batchPreviewItems(fileIds(request.fileIds).map((fileId) => ({ fileId, patch: {}, artworkOperation: null })));
    const operations = batchOperations(request.operations || {});
    const cleanup = request.cleanup === true;
    const find = typeof request.find === 'string' ? request.find : '';
    const replace = typeof request.replace === 'string' ? request.replace : '';
    const sequential = request.sequential === true;
    const batchArtworkOperation = resolveArtworkOperation(request.artworkOperation);
    const entries = [];
    let index = Number(request.startTrack || 1);
    for (const snapshot of snapshots) {
      const record = recordFor(snapshot.fileId);
      const patch = buildBatchPatch(record, snapshot.patch, operations, {
        cleanup, find, replace, sequential, trackNumber: index
      });
      if (sequential) index += 1;
      const changes = changesForPatch(record, patch);
      const artworkOperation = batchArtworkOperation || resolveArtworkOperation(snapshot.artworkOperation);
      if (artworkOperation) changes.push(artworkChange(record, artworkOperation));
      let conflict = false;
      try {
        const current = fs.statSync(record.absolutePath, { bigint: true });
        conflict = current.size !== BigInt(record.fileSize) || current.mtimeNs !== BigInt(record.modifiedTimeNs);
      } catch { conflict = true; }
      entries.push({ fileId: snapshot.fileId, path: record.absolutePath, signature: signature(record), patch, artworkOperation, changes, conflict, writable: record.capabilities?.writeTags !== false });
    }
    let planned = planOutputEntries(entries, outputFolderSession.current, [...importedRoots])
      .map((entry) => addLyricsOutputPlan(entry, recordFor(entry.fileId)));
    const outputFolder = planned[0]?.outputFolder || validateOutputFolder(outputFolderSession.current, [], [...importedRoots]);
    const sidecarCounts = new Map();
    for (const entry of planned) if (entry.sidecarPath) {
      const key = pathKey(entry.sidecarPath); sidecarCounts.set(key, (sidecarCounts.get(key) || 0) + 1);
    }
    planned = planned.map((entry) => entry.sidecarPath && sidecarCounts.get(pathKey(entry.sidecarPath)) > 1
      ? { ...entry, outputConflict: entry.outputConflict || 'DUPLICATE_OUTPUT', conflict: true }
      : entry);
    planned = await checkOutputNames(planned, outputFolder);
    for (const entry of planned) {
      updateRecordStatus(entry.fileId, {
        conflict: Boolean(entry.conflict || entry.outputConflict),
        conflictError: entry.outputConflict || (entry.conflict ? 'FILE_CHANGED' : null)
      });
    }
    const readOnly = planned.filter((entry) => !entry.writable && entry.changes.length).length;
    const conflicts = planned.filter((entry) => (entry.conflict || entry.outputConflict) && entry.changes.length).length;
    const warnings = [];
    if (readOnly) warnings.push(`${readOnly} read-only file(s) will fail.`);
    if (conflicts) warnings.push(`${conflicts} source or Output name conflict(s) will be reported without overwriting files.`);
    const lyricsPriorityWarnings = planned.filter((entry) => entry.lyricsWarning).length;
    if (lyricsPriorityWarnings) warnings.push(`${lyricsPriorityWarnings} file(s) have an existing LRC sidecar that may take priority over embedded lyrics in Navidrome.`);
    return savePreview('batch', planned, {
      affected: planned.filter((entry) => entry.changes.length).length,
      operations, conflicts, warnings, outputFolder
    });
  });
  handle('batch:save', async (payload) => {
    if (jobs.hasActiveType('batch-save')) throw new AppError('BATCH_SAVE_IN_PROGRESS', 'A batch save is already running.');
    const preview = getPreview(object(payload).previewId, 'batch');
    const writable = preview.entries.filter((entry) => entry.changes.length && entry.writable && !entry.outputConflict);
    if (writable.length) {
      const outputFolder = validateOutputFolder(preview.outputFolder, writable.map((entry) => entry.path), [...importedRoots]);
      if (outputFolder !== preview.outputFolder) {
        throw new AppError('OUTPUT_FOLDER_CHANGED', 'The Output Folder changed. Choose it again.');
      }
      await worker.request('preflight_output', { outputFolder });
      if (jobs.hasActiveType('batch-save')) throw new AppError('BATCH_SAVE_IN_PROGRESS', 'A batch save is already running.');
      getPreview(preview.previewId, 'batch');
    }
    const job = jobs.create('batch-save', preview.entries, async (entry) => {
      if (!entry.changes.length) return { status: 'skipped', result: { fileId: entry.fileId, reason: 'NO_CHANGES' } };
      try {
        updateRecordStatus(entry.fileId, { processingStatus: 'saving', saved: false, done: false, outputVerified: false, saveError: null });
        requireValidOutput(entry);
        validateOutputFolder(entry.outputFolder, [entry.path], [...importedRoots]);
        const result = await saveEntry(entry, true);
        await markSourceSaved(entry.fileId, result.outputPath);
        return { status: 'saved', result: {
          fileId: entry.fileId, outputPath: result.outputPath, sidecarPath: result.sidecarPath || null,
          publication: result.publication, audit: result.audit
        } };
      } catch (error) {
        updateRecordStatus(entry.fileId, {
          processingStatus: 'error',
          saved: false,
          done: false,
          outputVerified: false,
          saveError: statusError(error, 'SAVE_FAILED'),
          conflict: isConflictError(error) || recordStatusObject(recordFor(entry.fileId)).conflict
        });
        throw error;
      }
    }, { inProgressStatus: 'saving' });
    previews.delete(preview.previewId);
    return job;
  });

  handle('artwork:pick', async () => {
    const result = await requestNative('pick-artwork');
    if (result.canceled) return { canceled: true };
    const selected = result.filePaths[0];
    const details = await worker.request('stage_artwork', { path: selected });
    const token = crypto.randomUUID();
    stagedArtwork.set(token, { path: selected, imageHash: details.imageHash, createdAt: Date.now() });
    return { canceled: false, token, ...details };
  });
  handle('artwork:stage-remote', async (payload) => {
    const url = string(object(payload).url, 'url', { max: 500, allowEmpty: false });
    return stageRemoteArtwork(url, shutdownController.signal);
  });

  handle('rename:preview', async (payload) => {
    const request = object(payload); const ids = fileIds(request.fileIds); const template = validateTemplate(request.template);
    const files = ids.map((id) => { const record = recordFor(id); return { fileId: id, path: record.absolutePath, signature: signature(record), metadata: record.metadata }; });
    const outputFolder = validateOutputFolder(outputFolderSession.current, files.map((item) => item.path), [...importedRoots]);
    const result = await worker.request('rename_preview', { template, files });
    const entries = planOutputEntries(
      result.items.map((item) => ({ ...item, path: item.from })),
      outputFolder,
      [...importedRoots],
      (item) => path.basename(item.to)
    );
    const planned = (await checkOutputNames(entries, outputFolder, true))
      .map((item) => ({ ...item, to: item.outputPath, changed: true, collision: Boolean(item.collision || item.outputConflict) }));
    return savePreview('rename', planned, { blocked: planned.some((item) => item.collision), template, outputFolder });
  });
  handle('rename:apply', async (payload) => {
    const preview = getPreview(object(payload).previewId, 'rename');
    if (preview.blocked) {
      const invalid = preview.entries.find((entry) => entry.outputError && entry.outputConflict !== 'OUTPUT_EXISTS');
      if (invalid) requireValidOutput(invalid);
      throw new AppError('RENAME_COLLISION', 'Resolve rename collisions before applying.');
    }
    for (const entry of preview.entries) validateOutputFolder(entry.outputFolder, [entry.from], [...importedRoots]);
    previews.delete(preview.previewId);
    try {
      return await worker.request('rename_apply', { items: preview.entries });
    } catch (error) {
      if (['WORKER_UNAVAILABLE', 'WORKER_TIMEOUT', 'WORKER_STOPPED'].includes(error.code)) {
        error.details = { state: 'unknown', targets: preview.entries.map(({ to }) => ({
          path: to, state: fs.existsSync(to) ? 'present' : 'not_observed'
        })) };
        error.message += ' Check Output before retrying. Select the folder again after restarting Tagify.';
      }
      throw error;
    }
  });

  handle('match:search', async (payload) => {
    const request = object(payload); const record = recordFor(string(request.fileId, 'fileId', { max: 128, allowEmpty: false }));
    const result = skipCompleteTrack(record) || await metadataMatcher.searchTrack(record, { signal: shutdownController.signal });
    return { ...result, coverArtBase: 'https://coverartarchive.org', noMatch: result.status !== 'skip' && result.candidates.length === 0 };
  });
  handle('match:batch-start', async (payload) => {
    const request = object(payload, 'match batch');
    const autoApply = request.mode === 'auto-apply';
    if (request.mode !== undefined && !['manual', 'auto-apply'].includes(request.mode)) {
      throw new AppError('INVALID_REQUEST', 'Unknown Auto Match mode.');
    }
    if (jobs.hasActiveType('metadata-match') || jobs.hasActiveType('metadata-auto-apply')) {
      throw new AppError('AUTO_MATCH_IN_PROGRESS', 'An Auto Match batch is already running. Cancel it in Jobs before starting another.');
    }
    const ids = autoMatchFileIds(request.fileIds, autoApply ? MAX_AUTO_APPLY_TRACKS : undefined);
    const records = ids.map(recordFor);
    const providers = await metadataMatcher.providerStatuses();
    if (jobs.hasActiveType('metadata-match') || jobs.hasActiveType('metadata-auto-apply')) {
      throw new AppError('AUTO_MATCH_IN_PROGRESS', 'An Auto Match batch is already running. Cancel it in Jobs before starting another.');
    }
    if (autoApply) return jobs.create('metadata-auto-apply', records, autoApplyMatch, {
      concurrency: AUTO_MATCH_CONCURRENCY,
      inProgressStatus: 'searching',
      compactProgress: true,
      publicData: { providers, applied: 0 }
    });
    return jobs.create('metadata-match', records, async (record, _job, context) => {
      const current = recordFor(record.fileId);
      const skipped = skipCompleteTrack(current);
      if (skipped) return { status: 'skipped', result: skipped };
      publishRecord({ ...current, status: beginMatchStatus(current) }, false);
      try {
        const result = await metadataMatcher.searchTrack(recordFor(record.fileId), context);
        const { jobStatus, matchStatus, matchError } = classifyMatchResult(result);
        updateRecordStatus(record.fileId, {
          processingStatus: matchStatus,
          matchStatus,
          matchError
        });
        return { status: jobStatus, result: { ...result, status: matchStatus } };
      } catch (error) {
        handleMatchFailure(current, error, context.signal);
      }
    }, {
      concurrency: AUTO_MATCH_CONCURRENCY,
      inProgressStatus: 'searching',
      publicData: { providers }
    });
  });
  handle('match:draft-result', async (payload) => {
    const request = object(payload);
    const id = string(request.proposalId, 'proposalId', { max: 64, allowEmpty: false });
    const pending = pendingDrafts.get(id);
    if (!pending) throw new AppError('DRAFT_APPLY_EXPIRED', 'This draft update has expired.');
    const appliedFields = [...new Set(stringArray(request.appliedFields, 'appliedFields', 30))]
      .filter((field) => Object.hasOwn(pending.match.patch, field) || (field === 'artwork' && pending.match.artwork));
    const reason = ['DRAFT_CHANGED', 'SOURCE_CHANGED', 'TRACK_REMOVED', 'SAVE_IN_PROGRESS'].includes(request.reason) ? request.reason : 'NO_CHANGES';
    if (appliedFields.length) pending.complete({ status: 'applied', appliedFields });
    else if (request.reason === 'CANCELLED') pending.complete({ status: 'cancelled', appliedFields });
    else pending.complete({ status: 'skipped', reason, appliedFields });
    return { acknowledged: true };
  });
  handle('match:fingerprint', async (payload) => {
    const request = object(payload); const record = recordFor(string(request.fileId, 'fileId', { max: 128, allowEmpty: false }));
    const skipped = skipCompleteTrack(record);
    if (skipped) return { ...skipped, fingerprintGenerated: false, noMatch: false };
    const settings = settingsStore.preferences();
    const available = (await settingsStore.statuses());
    if (available.acoustIdApiKey === null && available.credentialError) {
      throw new AppError(available.credentialError.code, available.credentialError.message);
    }
    if (!available.acoustIdApiKey) throw new AppError('API_KEY_MISSING', 'Add an AcoustID API key in Settings before using fingerprint matching.');
    const fp = await worker.request('fingerprint', { path: record.absolutePath, configuredPath: settings.fpcalcPath }, 130000);
    const key = await settingsStore.get('acoustIdApiKey');
    if (!key) throw new AppError('API_KEY_MISSING', 'Add an AcoustID API key in Settings before using fingerprint matching.');
    const matches = await worker.request('acoustid', { ...fp, apiKey: key }, 30000);
    const fingerprintProvider = { displayName: 'AcoustID / MusicBrainz' };
    const candidates = candidatesFromAcoustId(matches).map((candidate) => {
      const normalized = normalizeCandidate({
        sourceId: candidate.id,
        title: candidate.title,
        artist: candidate.artist,
        album: candidate.album,
        releaseDate: candidate.date,
        releaseId: candidate.releaseId,
        musicBrainzRecordingId: candidate.id,
        providerConfidence: candidate.score / 100
      }, record.fileId, fingerprintProvider);
      normalized.matchScore = calculateMatchScore(record, normalized, { fingerprintConfidence: candidate.score / 100 });
      return normalized;
    }).filter((candidate) => matchesTwoFields(record.metadata, candidate));
    if (candidates.length) {
      updateRecordStatus(record.fileId, { processingStatus: 'matched', matchStatus: 'matched', matchError: null });
    }
    return { ...matches, candidates, fingerprintGenerated: true, noMatch: candidates.length === 0 };
  });
  handle('match:cover-url', async (payload) => ({ url: musicBrainz.coverArtUrl(string(object(payload).releaseId, 'releaseId', { max: 64 })) }));

  handle('lyrics:search', async (payload) => {
    const request = object(payload, 'lyrics request');
    const record = recordFor(string(request.fileId, 'fileId', { max: 128, allowEmpty: false }));
    const result = await lrclib.lookup(record, lookupMetadata(request.metadata, record), { signal: shutdownController.signal });
    emitLyricsLookupDiagnostic(result);
    return result;
  });
  handle('lyrics:batch-start', async (payload) => {
    const request = object(payload, 'lyrics batch');
    const items = Array.isArray(request.items) ? request.items : [];
    const ids = autoMatchFileIds(items.map((item) => item?.fileId));
    const metadataById = new Map(items.map((item) => [item.fileId, item.metadata]));
    if (jobs.hasActiveType('lyrics-lookup')) throw new AppError('LYRICS_LOOKUP_IN_PROGRESS', 'A lyrics lookup batch is already running.');
    return jobs.create('lyrics-lookup', ids.map(recordFor), async (record, _job, context) => {
      const result = await lrclib.lookup(record, lookupMetadata(metadataById.get(record.fileId), record), context);
      emitLyricsLookupDiagnostic(result);
      const status = result.status === 'notFound' ? 'noMatch' : 'matched';
      return { status, result };
    }, { concurrency: 1, inProgressStatus: 'searching', publicData: { provider: 'LRCLIB' } });
  });

  handle('jobs:cancel', async (payload) => ({ canceled: jobs.cancel(string(object(payload).jobId, 'jobId', { max: 64, allowEmpty: false })) }));
  handle('system:open-path', async (payload) => {
    const record = recordFor(string(object(payload).fileId, 'fileId', { max: 128, allowEmpty: false }));
    await requestNative('reveal-file', record.absolutePath); return { opened: true };
  });
}

async function startWorker() {
  worker = new PythonBridge({ workerExecutable, databasePath: path.join(dataDir, 'library.sqlite3') });
  worker.on('event', (event) => send('worker:event', event));
  worker.on('diagnostic', (message) => send('worker:diagnostic', { message }));
  worker.on('unavailable', () => {
    workerStatus = { ready: false, code: 'WORKER_UNAVAILABLE',
      message: 'Metadata worker stopped. Restart Tagify to check interrupted Output operations.' };
    send('worker:status', workerStatus);
  });
  try {
    privateDirectory(dataDir);
    const handshake = await worker.start();
    workerStatus = handshake.mutagenAvailable
      ? { ready: true, message: 'Metadata worker ready.' }
      : { ready: false, message: 'Mutagen is missing from the metadata worker.' };
    workerStatus.version = handshake.workerVersion;
    workerStatus.mutagen = handshake.mutagenVersion;
    workerStatus.recovery = handshake.recovery;
  } catch (error) {
    workerStatus = { ready: false, ...publicError(error, 'WORKER_UNAVAILABLE') };
  }
  send('worker:status', workerStatus);
}

registerHandlers();
jobs.on('progress', (progress, item) => send('jobs:progress',
  progress.type === 'metadata-auto-apply' && item ? { ...progress, item } : progress));
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
process.on('uncaughtException', () => {
  console.error('The metadata backend stopped unexpectedly.');
  requestShutdown(1);
  lines.close();
  process.stdin.pause();
});
const started = startWorker();
lines.on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { kind, id, channel, payload } = message;
  if (kind === 'native-result') {
    const pending = nativeRequests.get(id);
    nativeRequests.delete(id);
    if (message.error) pending?.reject(new AppError('NATIVE_ERROR', 'The native operation could not be completed.'));
    else pending?.resolve(payload);
  } else if (kind === 'invoke') {
    // Settings and the in-memory library are available before the worker handshake.
    if (channel !== 'app:status' && channel !== 'app:can-close' && channel !== 'library:list') await started;
    writeMessage({ kind: 'result', id, payload: await dispatch(channel, payload) });
  }
});
lines.once('close', () => requestShutdown());
for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => { requestShutdown(exitCode); lines.close(); process.stdin.pause(); });
}
// A stopped host can close the pipe while a queued event is being written.
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') console.error('Could not write to the application host.');
  lines.close();
  process.stdin.pause();
});
