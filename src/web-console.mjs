import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { AppError, LIMITS, equalSecret, fail, sha256 } from './common.mjs';
import { readJson } from './transport.mjs';

const MAX_BROWSER_SESSIONS = 32;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);
// Only inert raster formats are labelled as images; everything else downloads.
const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const RESPONSE_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function send(response, status, body, headers = {}) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { ...RESPONSE_HEADERS, ...headers });
  response.end(body);
}

function json(response, status, value) {
  send(response, status, JSON.stringify(value), { 'content-type': 'application/json; charset=utf-8' });
}

function freshSecret() { return randomBytes(32).toString('base64url'); }

function secretKey(value) {
  if (typeof value === 'string' && SECRET_PATTERN.test(value)) return sha256(value);
}

function readConsoleJson(request, maxBytes) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    fail('UNSUPPORTED_MEDIA_TYPE', 'Use a JSON console request', 415);
  }
  return readJson(request, maxBytes);
}

function downloadName(name) {
  const fallback = String(name ?? 'attachment').replace(/[^\x20-\x7e]|["\\]/g, '_') || 'attachment';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name ?? 'attachment')}`;
}

// The console always listens on loopback. With `tailnet` ({ address, port,
// names }), it also listens on this host's Tailscale address so a phone on the
// same tailnet can open it. Each listener accepts only its own Host names, which
// keeps DNS rebinding requests out, and only same-origin writes.
export async function startWebConsole({ overview, conversation, joinGroup, removeMember, sendMessage, sendUpload, attachment, storage, clearStorage, setAutoClear, envelopeBytes = LIMITS.envelopeBytes, tailnet }) {
  const sessions = new Set();
  const writes = new Map([
    ['/api/groups/join', { handle: joinGroup, status: 200 }],
    ['/api/groups/remove', { handle: removeMember, status: 200 }],
    ['/api/storage/clear', { handle: clearStorage, status: 200 }],
    ['/api/storage/auto', { handle: setAutoClear, status: 200 }],
    ['/api/messages', { handle: sendMessage, status: 201 }],
  ]);
  let token = freshSecret(), tokenKey = secretKey(token);
  let url, tailnetUrl, closing;
  const servers = [];

  function issueToken() { return token; }

  function rotateToken() {
    token = freshSecret();
    tokenKey = secretKey(token);
    sessions.clear();
    return token;
  }

  function authenticate(request) {
    const header = request.headers.authorization;
    const key = header?.startsWith('Bearer ') ? secretKey(header.slice(7)) : undefined;
    if (!sessions.has(key)) fail('UNAUTHORIZED', 'Sign in to the Parler console', 401);
    return key;
  }

  async function login(request, response) {
    const input = await readConsoleJson(request, 1024);
    if (!equalSecret(secretKey(input.token), tokenKey)) fail('INVALID_TOKEN', 'Sign-in code is invalid', 401);
    // The browser keeps this value in origin-scoped sessionStorage. Cookies also cross loopback ports.
    const session = freshSecret();
    if (sessions.size >= MAX_BROWSER_SESSIONS) sessions.delete(sessions.values().next().value);
    sessions.add(secretKey(session));
    json(response, 200, { session });
  }

  async function handle(hosts, request, response) {
    try {
      // Matching the expected Host keeps a DNS rebinding request off the console.
      if (!hosts.has(request.headers.host)) fail('INVALID_HOST', 'Use the displayed console URL', 403);
      const origin = 'http://' + request.headers.host;
      const { method } = request;
      if ((method === 'POST' || request.headers.origin !== undefined) && request.headers.origin !== origin) {
        fail('INVALID_ORIGIN', 'Open the console at its displayed URL', 403);
      }
      const target = new URL(request.url, origin);
      if (!request.url.startsWith('/') || target.origin !== origin) fail('INVALID_INPUT', 'Invalid console request');
      const route = target.pathname;
      const asset = ASSETS.get(route);
      if (method === 'GET' && asset) {
        const [name, type] = asset;
        const bytes = await readFile(new URL(`../web/${name}`, import.meta.url));
        send(response, 200, bytes, { 'content-type': type });
        return;
      }
      if (method === 'POST' && route === '/api/login') {
        await login(request, response);
        return;
      }
      if (method === 'POST' && route === '/api/logout') {
        sessions.delete(authenticate(request));
        send(response, 204);
        return;
      }
      if (method === 'POST' && route === '/api/messages' && sendUpload && /^multipart\/form-data(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
        authenticate(request);
        json(response, 201, await sendUpload(request, { authorize: () => authenticate(request) }));
        return;
      }
      const write = method === 'POST' ? writes.get(route) : undefined;
      if (write?.handle) {
        authenticate(request);
        const input = await readConsoleJson(request, envelopeBytes);
        // A rotation can revoke this session while the browser is uploading the request.
        authenticate(request);
        json(response, write.status, await write.handle(input));
        return;
      }
      if (method === 'GET' && route === '/api/overview') {
        authenticate(request);
        json(response, 200, await overview());
        return;
      }
      if (method === 'GET' && route === '/api/storage' && storage) {
        authenticate(request);
        json(response, 200, await storage(Number(target.searchParams.get('days') ?? 7)));
        return;
      }
      const blob = /^\/api\/attachments\/([a-f0-9]{64})$/.exec(route);
      if (method === 'GET' && blob && attachment) {
        authenticate(request);
        const item = await attachment(blob[1]);
        const type = INLINE_IMAGES.has(String(item.media_type).split(';')[0].trim().toLowerCase())
          ? String(item.media_type).split(';')[0].trim().toLowerCase() : 'application/octet-stream';
        response.writeHead(200, { ...RESPONSE_HEADERS, 'content-type': type, 'content-length': item.size_bytes,
          'content-disposition': downloadName(item.filename) });
        await pipeline(createReadStream(item.path), response);
        return;
      }
      const match = /^\/api\/conversations\/([A-Za-z0-9_-]{1,160})$/.exec(route);
      if (method === 'GET' && match) {
        authenticate(request);
        json(response, 200, await conversation(match[1], target.searchParams.get('before') ?? undefined));
        return;
      }
      fail('NOT_FOUND', 'Console route not found', 404);
    } catch (error) {
      const known = error instanceof AppError;
      json(response, known ? error.status : 500, { error: {
        code: known ? error.code : 'INTERNAL_ERROR',
        message: known ? error.message : 'Console request failed',
      } });
    }
  }

  async function listen(address, port, names) {
    const hosts = new Set();
    const server = http.createServer({
      maxHeaderSize: 8192,
      requestTimeout: 5000,
      headersTimeout: 5000,
      keepAliveTimeout: 1000,
      connectionsCheckingInterval: 1000,
    }, (request, response) => handle(hosts, request, response));
    server.on('clientError', (_error, socket) => socket.destroy());
    server.listen(port, address);
    await Promise.race([once(server, 'listening'), once(server, 'error').then(([error]) => { throw error; })]);
    servers.push(server);
    const actual = server.address().port;
    for (const name of names) {
      hosts.add(`${name}:${actual}`);
      if (actual === 80) hosts.add(name);
    }
    return `http://${names[0]}:${actual}`;
  }

  function close() {
    closing ??= Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }))).then(() => { sessions.clear(); });
    return closing;
  }

  url = await listen('127.0.0.1', 0, ['127.0.0.1']);
  if (tailnet) {
    try {
      tailnetUrl = await listen(tailnet.address, tailnet.port, [...new Set([...(tailnet.names ?? []), tailnet.address])]);
    } catch (error) {
      await close();
      fail('UI_LISTEN_FAILED', `Cannot serve the console on ${tailnet.address}:${tailnet.port} (${error.code ?? 'error'})`, 503);
    }
  }

  return { url, tailnetUrl, issueToken, rotateToken, close };
}
