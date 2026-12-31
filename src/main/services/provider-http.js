'use strict';

const dns = require('node:dns');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');
const { PassThrough, Transform, pipeline } = require('node:stream');
const { createGunzip, createInflate, createBrotliDecompress } = require('node:zlib');
const { AppError } = require('../../shared/schemas');

const JSON_LIMIT = 2 * 1024 * 1024;
const origins = {
  musicbrainz: 'musicbrainz.org',
  itunes: 'itunes.apple.com',
  deezer: 'api.deezer.com',
  discogs: 'api.discogs.com',
  lrclib: 'lrclib.net',
  artwork: 'coverartarchive.org'
};
const encodings = new Map([['gzip', createGunzip], ['deflate', createInflate], ['br', createBrotliDecompress]]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const privateNetworks = new BlockList();
for (const [subnet, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]
]) privateNetworks.addSubnet(subnet, prefix);
for (const [subnet, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  privateNetworks.addSubnet(subnet, prefix, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !privateNetworks.check(address);
  return family === 6 && globalV6.check(address, 'ipv6') && !privateNetworks.check(address, 'ipv6');
}

function lookupPublic(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (error, resolved) => {
    if (error) return callback(error);
    const addresses = resolved.filter(({ address }) => publicAddress(address));
    if (!addresses.length) return callback(policyError());
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

function policyError() {
  return new AppError('NETWORK_POLICY', 'The provider returned an unauthorized destination.');
}

function isArchive(host) {
  return host === 'archive.org' || host === 'www.archive.org' ||
    /^ia\d+(?:\.(?:us|eu))?\.archive\.org$/u.test(host);
}

function allowedUrl(provider, value, previous) {
  let url;
  try { url = new URL(value, previous); } catch { throw policyError(); }
  const archive = provider === 'artwork' && previous && isArchive(url.hostname);
  // Cover Art Archive documents redirects with HTTP Location values. Use HTTPS
  // for the known Archive CDN without issuing a plaintext request.
  if (archive && url.protocol === 'http:' && !url.port) url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      (url.hostname !== origins[provider] && !archive)) throw policyError();
  if (archive && !/^\/(?:download\/|(?:\d+\/)?items\/)mbid-[a-f\d-]+\//iu.test(url.pathname)) {
    throw policyError();
  }
  return url;
}

function byteLimit(max, error) {
  let size = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      done(size > max ? error : null, chunk);
    }
  });
}

function requestHttps(url, { headers, signal, maxBytes, tooLarge }) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { 'Accept-Encoding': 'gzip, deflate, br', ...headers }, signal,
      lookup: lookupPublic }, (incoming) => {
      const status = incoming.statusCode;
      const headers = new Headers(incoming.headers);
      const ok = status >= 200 && status < 300;
      if (!ok) {
        incoming.destroy();
        resolve({ ok, status, headers, body: null });
        return;
      }
      const compression = headers.get('content-encoding')?.trim().toLowerCase();
      const decoder = encodings.get(compression);
      if ((compression && compression !== 'identity' && !decoder) ||
          /^\d+$/u.test(headers.get('content-length') || '') && Number(headers.get('content-length')) > maxBytes) {
        incoming.destroy();
        reject(decoder || !compression || compression === 'identity' ? tooLarge :
          new AppError('NETWORK_RESPONSE_INVALID', 'The provider returned an unsupported response encoding.'));
        return;
      }

      const body = new PassThrough();
      const streams = [incoming, byteLimit(maxBytes, tooLarge)];
      if (decoder) streams.push(decoder());
      // pipeline bounds buffering and destroys the socket on a failed decoder.
      pipeline(...streams, body, () => {});
      resolve({ ok, status, headers, body });
    });
    request.once('error', (error) => reject(signal?.aborted ? signal.reason : error));
  });
}

function discard(response) {
  if (response.body?.destroy) response.body.destroy();
  else response.body?.cancel?.().catch(() => {});
}

async function providerRequest(provider, url, { headers = {}, signal, maxBytes = JSON_LIMIT,
  tooLarge = new AppError('NETWORK_RESPONSE_TOO_LARGE', 'The provider response exceeded its size limit.'),
  fetchImpl = requestHttps } = {}) {
  let target = allowedUrl(provider, url);
  let nextHeaders = new Headers(headers);
  for (let count = 0; ; count++) {
    signal?.throwIfAborted();
    const response = await fetchImpl(target.toString(), {
      redirect: 'manual', headers: Object.fromEntries(nextHeaders), signal, maxBytes, tooLarge
    });
    if (redirectStatuses.has(response.status)) {
      discard(response);
      const location = response.headers.get('location');
      if (!location || count >= 4) throw policyError();
      const destination = allowedUrl(provider, location, target);
      if (destination.origin !== target.origin) {
        nextHeaders = new Headers([...nextHeaders].filter(([name]) => ['accept', 'user-agent'].includes(name)));
      }
      target = destination;
    } else {
      const read = async () => {
        const chunks = [];
        let size = 0;
        try {
          for await (const chunk of response.body || []) {
            signal?.throwIfAborted();
            size += chunk.byteLength;
            if (size > maxBytes) throw tooLarge;
            chunks.push(chunk);
          }
          signal?.throwIfAborted();
        } catch (error) {
          discard(response);
          throw signal?.aborted ? signal.reason : error;
        }
        return Buffer.concat(chunks, size);
      };
      if (!response.ok) discard(response);
      return {
        ok: response.ok, status: response.status, headers: response.headers, discard: () => discard(response),
        bytes: read,
        async json() {
          const data = await read();
          try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
          catch { throw new AppError('NETWORK_RESPONSE_INVALID', 'The provider returned malformed JSON.'); }
        }
      };
    }
  }
}

module.exports = { providerRequest, publicAddress };
