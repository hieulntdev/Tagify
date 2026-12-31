'use strict';

const { mockCredentialHost } = require('./fixtures/credential-host.cjs');

const assert = require('node:assert/strict');
const test = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

test('auto batch stages independent drafts over IPC, handles conflicts and cancellation, and preserves manual review', { timeout: 25000 }, async (t) => {
  const editor = await import('../../src/renderer/state/app-state.js');
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-auto-match-')));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const profile = path.join(sandbox, 'data');
  const originals = Array.from({ length: 124 }, (_, i) => path.join(sandbox, 'track-' + i + '.flac'));
  for (const file of originals) fs.writeFileSync(file, 'source fixture');
  const actions = path.join(sandbox, 'worker-actions');
  const child = spawn(process.execPath, [
    '--require', path.join(__dirname, 'fixtures', 'auto-match-child.cjs'),
    path.join(__dirname, '../../src/main/index.js')
  ], {
    env: {
      ...process.env, MUSIC_METADATA_DATA_DIR: profile, MUSIC_METADATA_WORKER_EXECUTABLE: process.execPath,
      AUTO_MATCH_WORKER_ACTIONS: actions
    },
    stdio: ['pipe', 'pipe', 'inherit']
  });
  t.after(() => child.kill());
  const closed = once(child, 'close');
  const pending = new Map();
  const events = [];
  const write = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  let requestId = 0;
  let snapshots;
  let acknowledge = [];
  let cancelling = false;
  const invoke = (channel, payload) => new Promise((resolve, reject) => {
    const id = ++requestId;
    pending.set(id, (response) => response.ok ? resolve(response.result) : reject(Object.assign(new Error(response.error.message), response.error)));
    write({ kind: 'invoke', id, channel, payload });
  });
  child.stdin.on('error', () => {});
  const credential = mockCredentialHost();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.kind === 'result') {
      pending.get(message.id)?.(message.payload);
      pending.delete(message.id);
    } else if (message.kind === 'native') {
      const payload = message.action === 'credential-store'
        ? credential(message.payload) : { canceled: false, filePaths: originals };
      write({ kind: 'native-result', id: message.id, payload });
    } else if (message.kind === 'event') {
      events.push(message);
      if (message.channel === 'library:record-updated') editor.replaceRecord(message.payload.record, message.payload.clearDraft);
      if (message.channel === 'match:draft-proposal') {
        const proposal = message.payload;
        const result = editor.applyMatchDraft(proposal, snapshots.get(proposal.fileId), { cancelled: cancelling });
        acknowledge.push(invoke('match:draft-result', { proposalId: proposal.proposalId, ...result }));
      }
    }
  });
  const waitFor = async (channel, predicate) => {
    for (let tick = 0; tick < 400; tick += 1) {
      const found = events.find((event) => event.channel === channel && predicate(event.payload));
      if (found) return found.payload;
      await delay(25);
    }
    assert.fail('Timed out waiting for ' + channel);
  };

  const startup = await invoke('app:status');
  assert.equal(startup.worker.starting, true);
  assert.equal(startup.worker.ready, false);
  assert.equal(startup.settings.theme, 'dark');
  assert.deepEqual(await invoke('library:list'), []);
  const file = path.join(profile, 'settings.json');
  const legacy = { theme: 'light', outputFolder: 'old', discogsToken: 'fixture-token', future: 'private' };
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(legacy));
  const old = await invoke('settings:get');
  assert.equal(old.theme, 'light');
  assert.equal(old.discogsToken, '••••••••');
  assert.equal(old.future, undefined);
  assert.equal(old.outputFolder, undefined);
  const migrated = JSON.parse(fs.readFileSync(file));
  assert.equal(migrated.credentialMigration, 1);
  assert.equal(migrated.discogsToken, undefined);
  assert.equal(migrated.future, legacy.future);
  for (const invalid of [{ theme: 'unknown' }, { discogsToken: 'x'.repeat(501) }, { acoustIdApiKey: 'x'.repeat(201) },
    { recursiveImport: 1 }, { panelRatio: 1 }, { outputFolder: 'invalid' }, { discogsToken: 'bad token' }]) {
    await assert.rejects(invoke('settings:set', { confirmImport: false, ...invalid }), { code: 'INVALID_REQUEST' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), migrated);
  }
  for (const [bad, code] of [['{', 'SETTINGS_JSON'], ['null', 'SETTINGS_INVALID'], ['{"theme":false}', 'SETTINGS_INVALID']]) {
    fs.writeFileSync(file, bad);
    assert.equal((await invoke('app:status')).settingsError.code, code);
    await assert.rejects(invoke('settings:set', { theme: 'dark' }), { code });
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
  fs.writeFileSync(file, JSON.stringify(legacy));
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    fs.chmodSync(file, 0o000);
    await assert.rejects(invoke('settings:get'), { code: 'SETTINGS_PERMISSION' });
    fs.chmodSync(file, 0o400);
    await assert.rejects(invoke('settings:set', { theme: 'dark' }), { code: 'SETTINGS_PERMISSION' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), legacy);
    fs.chmodSync(file, 0o600);
  }
  await invoke('settings:set', { theme: 'dark' });
  assert.equal(JSON.parse(fs.readFileSync(file)).discogsToken, undefined);
  assert.equal(await invoke('credential-store', { operation: 'get', key: 'discogsToken' }).catch((error) => error.code), 'UNAUTHORIZED');
  assert.equal(JSON.parse(fs.readFileSync(file)).future, legacy.future);
  assert.equal((await invoke('app:can-close')).writing, false);
  await invoke('settings:set', { theme: 'system', fpcalcPath: 'fixture-path' });
  const reset = await invoke('settings:reset');
  assert.equal(reset.theme, 'dark');
  assert.equal(reset.fpcalcPath, 'fixture-path');
  assert.equal(reset.discogsToken, '••••••••');
  const picks = await invoke('library:pick-files');
  assert.equal(events.find((event) => event.channel === 'worker:status')?.payload.ready, true);
  const { records } = await invoke('library:scan', { paths: picks.paths });
  editor.state.records = records;
  const ids = records.map((record) => record.fileId);
  snapshots = new Map(ids.map((id) => [id, editor.matchDraftSnapshot(id)]));
  editor.setDraftField(ids[0], 'comment', 'Edited while searching');
  const auto = await invoke('match:batch-start', { fileIds: ids.slice(0, 121), mode: 'auto-apply' });
  await assert.rejects(invoke('cache:clear'), { code: 'CACHE_BUSY' });
  const complete = await waitFor('jobs:progress', (job) => job.id === auto.id && job.state === 'completed');
  await Promise.all(acknowledge);
  assert.deepEqual([complete.total, complete.processed, complete.applied, complete.noMatch, complete.skipped, complete.failed], [121, 121, 119, 1, 1, 0]);
  assert.equal(complete.results, undefined);
  assert.deepEqual(editor.state.drafts.get(ids[0]), { comment: 'Edited while searching' });
  assert.equal(editor.state.drafts.has(ids[120]), false);
  assert.equal(editor.getRecord(ids[120]).status.matchStatus, 'no-match');
  assert.equal(editor.getRecord(ids[120]).status.matchError, null);
  for (const id of ids.slice(1, 120)) {
    assert.deepEqual(editor.state.drafts.get(id), {
      album: 'Fixture release', date: '2024-06-20', trackNumber: '2', trackTotal: '8', discNumber: '1', discTotal: '1'
    });
    assert.deepEqual(editor.metadataFor(id).genre, ['Original genre']);
    assert.equal(editor.getRecord(id).status.reviewStatus, 'reviewed');
  }
  const applied = await waitFor('jobs:progress', (job) => job.id === auto.id && job.item?.status === 'applied');
  assert.equal(applied.item.result.selection.candidateId, 'winner');
  assert.equal(applied.item.result.providerErrors[0].source, 'Deezer');
  assert.ok(applied.item.result.appliedFields.includes('album'));
  editor.state.statusFilter = 'dirty';
  assert.equal(editor.filteredRecords().length, 120);
  editor.state.statusFilter = 'error';
  assert.deepEqual(editor.filteredRecords(), []);
  editor.state.statusFilter = 'all';
  editor.state.allTracksMode = 'no-match';
  assert.deepEqual(editor.filteredRecords().map(record => record.fileId), [ids[120]]);

  snapshots.set(ids[1], editor.matchDraftSnapshot(ids[1]));
  const retry = await invoke('match:batch-start', { fileIds: [ids[1]], mode: 'auto-apply' });
  const unchanged = await waitFor('jobs:progress', job => job.id === retry.id && job.item?.result?.reason === 'NO_CHANGES');
  assert.equal(unchanged.item.result.providerErrors[0].source, 'Deezer');
  await waitFor('jobs:progress', job => job.id === retry.id && job.state === 'completed');
  assert.equal(editor.getRecord(ids[1]).status.matchError, null);

  acknowledge = [];
  const cancelled = await invoke('match:batch-start', { fileIds: ids.slice(121, 123), mode: 'auto-apply' });
  await waitFor('jobs:progress', (job) => job.id === cancelled.id && job.state === 'running');
  cancelling = true;
  await invoke('jobs:cancel', { jobId: cancelled.id });
  const cancelledResult = await waitFor('jobs:progress', (job) => job.id === cancelled.id && job.state === 'canceled');
  await Promise.all(acknowledge);
  assert.equal(cancelledResult.applied, 0);
  assert.equal(cancelledResult.cancelled, 2);
  assert.ok(ids.slice(121).every((id) => !editor.state.drafts.has(id)));

  const completeId = ids[123];
  const original = structuredClone(editor.getRecord(completeId).metadata);
  for (const mode of ['auto-apply', 'manual']) {
    const batch = await invoke('match:batch-start', { fileIds: [completeId], mode });
    const done = await waitFor('jobs:progress', (job) => job.id === batch.id && job.state === 'completed');
    assert.deepEqual([done.skipped, done.noMatch, done.failed], [1, 0, 0]);
    assert.equal(editor.getRecord(completeId).status.matchStatus, 'skip');
    assert.deepEqual(editor.getRecord(completeId).metadata, original);
    assert.equal(editor.state.drafts.has(completeId), false);
  }
  assert.equal((await invoke('match:search', { fileId: completeId })).status, 'skip');
  assert.equal((await invoke('match:fingerprint', { fileId: completeId })).fingerprintGenerated, false);
  const manual = await invoke('match:batch-start', { fileIds: ids.slice(1, 3) });
  const manualResult = await waitFor('jobs:progress', (job) => job.id === manual.id && job.state === 'completed');
  assert.equal(manualResult.matched, 2);
  assert.equal(manualResult.results[ids[1]].candidates[0].title, 'Song');
  assert.equal(manualResult.itemStatuses[ids[1]], 'matched');
  const { gridStatus } = await import('../../src/renderer/state/sort-records.mjs');
  const id = ids[1];
  assert.equal(editor.getRecord(id).status.matchError, null);
  editor.setDraftField(id, 'title', 'Reviewed title');
  const reviewed = await invoke('metadata:mark-reviewed', { fileId: id });
  assert.equal(reviewed.status.matchError, null);
  assert.equal(gridStatus(editor.getRecord(id), editor.isDirty(id)).label, 'Modified');
  assert.equal(editor.metadataFor(id).title, 'Reviewed title');
  assert.ok(manualResult.results[id].providerErrors.length);
  assert.ok(originals.every((file) => fs.readFileSync(file, 'utf8') === 'source fixture'));
  assert.deepEqual(fs.readFileSync(actions, 'utf8').trim().split('\n'), ['ping', 'authorize_import', 'scan']);
  const processing = await invoke('match:batch-start', { fileIds: ids.slice(0, 50) });
  await invoke('library:pick-files');
  await invoke('library:reset-for-import', { paths: [originals[0]] });
  await waitFor('jobs:progress', (job) => job.id === processing.id && job.state === 'canceled');
  assert.deepEqual(await invoke('library:list'), []);
  const next = await invoke('library:scan', { paths: [originals[0]] });
  const restarted = await invoke('match:batch-start', { fileIds: [next.records[0].fileId] });
  await waitFor('jobs:progress', (job) => job.id === restarted.id && job.state === 'completed');
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

test('draft acceptance checks per-track identity, edited artwork, a reverted edit and active saves', async () => {
  const editor = await import('../../src/renderer/state/app-state.js');
  const original = { fileId: 'isolated', absolutePath: '/fixture/isolated.flac', modifiedTimeNs: '2', fileSize: 123, metadata: { album: 'Original' } };
  editor.replaceRecord(original);
  const initial = editor.matchDraftSnapshot(original.fileId);
  const proposal = { ...original, patch: { album: 'Candidate' } };
  editor.setDraftField(original.fileId, 'album', 'Edit');
  editor.setDraftField(original.fileId, 'album', 'Original');
  assert.equal(editor.applyMatchDraft(proposal, initial).reason, 'DRAFT_CHANGED');
  const reverted = editor.matchDraftSnapshot(original.fileId);
  editor.setDraftArtwork(original.fileId, { mode: 'remove' });
  assert.equal(editor.applyMatchDraft(proposal, reverted).reason, 'DRAFT_CHANGED');
  const current = editor.matchDraftSnapshot(original.fileId);
  assert.equal(editor.applyMatchDraft(proposal, current, { saving: true }).reason, 'SAVE_IN_PROGRESS');
  assert.equal(editor.applyMatchDraft({ ...proposal, modifiedTimeNs: '1' }, current).reason, 'SOURCE_CHANGED');
  assert.equal(editor.applyMatchDraft({ ...proposal, fileId: 'someone-else' }, current).reason, 'TRACK_REMOVED');
  assert.deepEqual(editor.applyMatchDraft(proposal, current).appliedFields, ['album']);
});
