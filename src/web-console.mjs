import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { AppError, fail, sha256 } from './common.mjs';
import { readJson } from './transport.mjs';

const TOKEN_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
]);
const RESPONSE_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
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

function remember(records, key, record, now, maxRecords) {
  for (const [id, saved] of records) {
    if (saved.expires <= now) records.delete(id);
  }
  if (records.size >= maxRecords) records.delete(records.keys().next().value);
  records.set(key, record);
}

export async function startWebConsole({ overview, conversation, now = Date.now }) {
  const tokens = new Map();
  const sessions = new Map();
  let url, host, closing;

  function issueToken() {
    const token = freshSecret(), time = now();
    remember(tokens, secretKey(token), { expires: time + TOKEN_TTL_MS }, time, 16);
    return token;
  }

  function authenticate(request) {
    const header = request.headers.authorization;
    const key = header?.startsWith('Bearer ') ? secretKey(header.slice(7)) : undefined;
    const session = sessions.get(key);
    if (!session || session.expires <= now()) fail('UNAUTHORIZED', 'Sign in to the Parler console', 401);
    return key;
  }

  async function login(request, response) {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
      fail('UNSUPPORTED_MEDIA_TYPE', 'Use a JSON sign-in request', 415);
    }
    const { token } = await readJson(request, 1024);
    const key = secretKey(token);
    const record = tokens.get(key);
    tokens.delete(key);
    const time = now();
    if (!record || record.expires <= time) fail('INVALID_TOKEN', 'Sign-in code is invalid or expired', 401);
    // The browser keeps this value in origin-scoped sessionStorage. Cookies also cross loopback ports.
    const session = freshSecret();
    remember(sessions, secretKey(session), { expires: time + SESSION_TTL_MS }, time, 32);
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
      if (method === 'GET' && route === '/api/overview') {
        authenticate(request);
        json(response, 200, await overview());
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
      tokens.clear();
      sessions.clear();
    });
    return closing;
  }

  return { url, issueToken, close };
}
