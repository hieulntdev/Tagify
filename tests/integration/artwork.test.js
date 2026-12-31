'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { AppError } = require('../../src/shared/schemas');

test('remote artwork validates MIME, keeps staged hash and cleans failed downloads', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-remote-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const source = fs.readFileSync(path.join(__dirname, '../../src/main/index.js'), 'utf8');
  const stagedArtwork = new Map();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let mime = 'text/plain';
  let corrupt = false;
  const worker = {
    async request(action, { path: file }) {
      assert.equal(action, 'stage_artwork');
      assert.deepEqual(fs.readFileSync(file), png);
      if (corrupt) throw new AppError('INVALID_ARTWORK', 'bad image');
      return { imageHash: crypto.createHash('sha256').update(png).digest('hex') };
    }
  };
  const { providerRequest } = require('../../src/main/services/provider-http');
  const stage = vm.runInNewContext(
    source.slice(source.indexOf('async function stageRemoteArtwork'), source.indexOf('\n}', source.indexOf('async function stageRemoteArtwork')) + 2)
      + '\nstageRemoteArtwork',
    { URL, AppError, Buffer, AbortSignal, path, fs, crypto, worker, stagedArtwork, dataDir: folder, privateDirectory: require('../../src/main/services/profile').privateDirectory,
      musicBrainz: {}, shutdownController: new AbortController(), MAX_ARTWORK_BYTES: 15 * 1024 * 1024,
      providerRequest: (provider, url, options) => providerRequest(provider, url, { ...options,
        fetchImpl: async () => new Response(png, { headers: { 'content-type': mime } }) }) }
  );
  const request = () => stage('https://coverartarchive.org/test', new AbortController().signal);
  await assert.rejects(request(), { code: 'INVALID_ARTWORK' });
  mime = 'image/png';
  corrupt = true;
  await assert.rejects(request(), { code: 'INVALID_ARTWORK' });
  assert.deepEqual(fs.readdirSync(path.join(folder, 'artwork-staging')), []);
  corrupt = false;
  const result = await request();
  assert.equal(stagedArtwork.get(result.token).imageHash, result.imageHash);
  assert.equal(stagedArtwork.get(result.token).temporary, true);
});
