'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { gzipSync } = require('node:zlib');
const { once } = require('node:events');
const { test } = require('node:test');
const { providerRequest, publicAddress } = require('../../src/main/services/provider-http');

test('provider policy limits streamed and decoded responses before JSON parsing', async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/slow') return;
    if (request.url === '/gzip') {
      response.setHeader('content-encoding', 'gzip');
      response.end(gzipSync(JSON.stringify('x'.repeat(900))));
    } else if (request.url === '/oversized') {
      response.write('[' + ' '.repeat(300));
      response.end('0]');
    } else if (request.url === '/malformed') {
      response.end('{');
    } else {
      response.write('{"ok":');
      response.end('true}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (endpoint, signal) => providerRequest('lrclib', `https://lrclib.net${endpoint}`, {
    maxBytes: 64, signal,
    fetchImpl: (url, options) => fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, options)
  });
  const valid = await request('/valid');
  assert.equal(valid.headers.get('content-length'), null);
  assert.deepEqual(await valid.json(), { ok: true });
  await assert.rejects(async () => (await request('/oversized')).json(), { code: 'NETWORK_RESPONSE_TOO_LARGE' });
  await assert.rejects(async () => (await request('/gzip')).json(), { code: 'NETWORK_RESPONSE_TOO_LARGE' });
  await assert.rejects(async () => (await request('/malformed')).json(), { code: 'NETWORK_RESPONSE_INVALID' });
  await assert.rejects(request('/slow', AbortSignal.timeout(20)), { name: 'TimeoutError' });
});

test('archive redirects use HTTPS and no longer carry credentials across origins', async () => {
  const calls = [];
  const archive = '/download/mbid-aabbccdd/front.jpg';
  const cdn = '/4/items/mbid-aabbccdd/front.jpg';
  const fetchImpl = async (url, options) => {
    calls.push({ url, headers: options.headers, redirect: options.redirect });
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'http://archive.org' + archive } });
    if (calls.length === 2) return new Response(null, { status: 307, headers: { location: 'https://ia123.us.archive.org' + cdn } });
    return new Response('fixture');
  };
  const final = await providerRequest('artwork', 'https://coverartarchive.org/release/sample/front', {
    headers: { Authorization: 'Bearer TEST_MARKER', Cookie: 'TEST_MARKER', Accept: 'image/jpeg', 'X-Api-Key': 'TEST_MARKER' },
    fetchImpl
  });
  assert.equal((await final.bytes()).toString(), 'fixture');
  assert.equal(calls[0].headers.authorization, 'Bearer TEST_MARKER');
  assert.equal(calls[1].url, 'https://archive.org' + archive);
  assert.equal(calls[2].url, 'https://ia123.us.archive.org' + cdn);
  assert.deepEqual(calls.slice(1).map(({ headers }) => headers), [{ accept: 'image/jpeg' }, { accept: 'image/jpeg' }]);
  assert.ok(calls.every(({ redirect }) => redirect === 'manual'));
});

test('redirects and DNS address policy reject unauthorized destinations', async () => {
  for (const location of [
    'https://127.0.0.1/private', 'https://lrclib.net@other.example/path',
    'http://lrclib.net/plaintext', 'https://lrclib.net:8443/path', 'https://archive.org/download/mbid-a/art.jpg'
  ]) {
    let calls = 0;
    await assert.rejects(providerRequest('lrclib', 'https://lrclib.net/search', {
      fetchImpl: async () => {
        calls++;
        return new Response(null, { status: 302, headers: { location } });
      }
    }), { code: 'NETWORK_POLICY' });
    assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(providerRequest('deezer', 'https://api.deezer.com/search', {
    fetchImpl: async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location: '/same' } });
    }
  }), { code: 'NETWORK_POLICY' });
  assert.equal(calls, 5);
  assert.ok(['127.0.0.1', '100.64.0.1', '169.254.169.254', '10.0.0.1', '192.168.0.1',
    '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1'].every((address) => !publicAddress(address)));
  assert.ok(publicAddress('1.1.1.1'));
  assert.ok(publicAddress('2606:4700:4700::1111'));
});

test('the production stream adapter enforces received and decompressed byte caps', async (t) => {
  const https = require('node:https');
  const { Readable } = require('node:stream');
  const body = Buffer.from(JSON.stringify('a'.repeat(300)));
  let gzip = false;
  t.mock.method(https, 'get', (_url, _options, receive) => {
    const incoming = Readable.from([gzip ? gzipSync(body) : body]);
    incoming.headers = gzip ? { 'content-encoding': 'gzip' } : {};
    incoming.statusCode = 200;
    queueMicrotask(() => receive(incoming));
    return new (require('node:events').EventEmitter)();
  });
  const read = async () => (await providerRequest('lrclib', 'https://lrclib.net/api/search', { maxBytes: 64 })).json();
  await assert.rejects(read(), { code: 'NETWORK_RESPONSE_TOO_LARGE' });
  gzip = true;
  await assert.rejects(read(), { code: 'NETWORK_RESPONSE_TOO_LARGE' });
});
