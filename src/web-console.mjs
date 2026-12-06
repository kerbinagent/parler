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

export async function startWebConsole({ overview, conversation, joinGroup, removeMember, sendMessage, sendUpload, attachment, envelopeBytes = LIMITS.envelopeBytes }) {
  const sessions = new Set();
  const writes = new Map([
    ['/api/groups/join', { handle: joinGroup, status: 200 }],
    ['/api/groups/remove', { handle: removeMember, status: 200 }],
    ['/api/messages', { handle: sendMessage, status: 201 }],
  ]);
  let token = freshSecret(), tokenKey = secretKey(token);
  let url, host, closing;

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

  const server = http.createServer({
    maxHeaderSize: 8192,
    requestTimeout: 5000,
    headersTimeout: 5000,
    keepAliveTimeout: 1000,
    connectionsCheckingInterval: 1000,
  }, async (request, response) => {
    try {
      // Matching the expected Host keeps a DNS rebinding request off the local console.
      if (request.headers.host !== host) fail('INVALID_HOST', 'Use the displayed console URL', 403);
      const { method } = request;
      if ((method === 'POST' || request.headers.origin !== undefined) && request.headers.origin !== url) {
        fail('INVALID_ORIGIN', 'Open the console at its local URL', 403);
      }
      const target = new URL(request.url, url);
      if (!request.url.startsWith('/') || target.origin !== url) fail('INVALID_INPUT', 'Invalid console request');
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
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = `127.0.0.1:${server.address().port}`;
  url = `http://${host}`;

  function close() {
    closing ??= new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
      sessions.clear();
    });
    return closing;
  }

  return { url, issueToken, rotateToken, close };
}
