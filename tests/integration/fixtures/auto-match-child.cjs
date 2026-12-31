'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

if (require.main === module) {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', async (line) => {
    const { requestId, action, payload } = JSON.parse(line);
    fs.appendFileSync(process.env.AUTO_MATCH_WORKER_ACTIONS, action + '\n');
    let result = {};
    if (action === 'ping') {
      await delay(500);
      result = { workerVersion: 'fixture', mutagenAvailable: true };
    }
    else if (action === 'authorize_import') result = payload.paths;
    else if (action === 'scan') result = {
      records: payload.paths.map((absolutePath, index) => ({
        fileId: 'fixture-' + index,
        absolutePath,
        durationSeconds: 180,
        fileSize: fs.statSync(absolutePath).size,
        modifiedTimeNs: '123',
        metadata: index === 123 ? {
          title: 'Complete', artist: ['Artist'], album: 'Album', date: '2015/10/2'
        } : {
          title: index === 120 ? 'Different' : index > 120 ? 'Cancel' : 'Song',
          artist: ['Artist'], album: '', genre: ['Original genre'], comment: 'Keep this'
        },
        status: {}
      }))
    };
    else if (!['shutdown', 'authorize_import', 'reset_import'].includes(action)) throw new Error('Unexpected worker action: ' + action);
    process.stdout.write(JSON.stringify({ requestId, ok: true, result }) + '\n');
    if (action === 'shutdown') lines.close();
  });
} else {
  const spawn = childProcess.spawn;
  childProcess.spawn = (program, args, options) => spawn(program, [__filename, ...args], options);
  const http = require('../../../src/main/services/provider-http');
  const request = http.providerRequest;
  http.providerRequest = (provider, url, options) => request(provider, url, { ...options, fetchImpl: mockFetch });
  async function mockFetch(url) {
    const parsed = new URL(url);
    if (parsed.href.includes('Complete')) throw new Error('Complete tracks must not reach providers');
    if (parsed.hostname === 'itunes.apple.com') {
      const term = parsed.searchParams.get('term');
      return Response.json({ results: term.startsWith('Song ') ? [{
        trackId: 'winner', trackName: 'Song', artistName: 'Artist', collectionName: 'Fixture release',
        releaseDate: '2024-06-20T00:00:00Z', trackNumber: 2, trackCount: 8, discNumber: 1,
        discCount: 1, primaryGenreName: ' ', trackTimeMillis: 180000
      }] : [] });
    }
    if (parsed.hostname === 'api.deezer.com') return new Response(null, { status: 400 });
    if (parsed.hostname === 'musicbrainz.org') return Response.json({ recordings: [{ id: 'wrong', title: 'Different title' }] });
    throw new Error('Unexpected provider: ' + parsed.hostname);
  }
}
