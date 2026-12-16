import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.mjs';
import { startWebConsole } from '../src/web-console.mjs';

async function consoleFixture(t, options = {}) {
  const app = await startWebConsole({
    overview: () => ({ node_id: 'workstation', sessions: [], conversations: [] }),
    conversation: (id, before) => ({ messages: [], id, before }),
    ...options,
  });
  t.after(() => app.close());
  return app;
}

function login(app, token, origin = app.url) {
  return fetch(`${app.url}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ token }),
  });
}

async function acceptedSession(app, token = app.issueToken()) {
  const response = await login(app, token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), null);
  const { session } = await response.json();
  assert.match(session, /^[A-Za-z0-9_-]{43}$/);
  return session;
}

function getOverview(app, session) {
  return fetch(`${app.url}/api/overview`, { headers: { authorization: `Bearer ${session}` } });
}

test('the loopback console serves only its allowlisted assets and requires a browser session for chat data', async t => {
  let visits = 0;
  const app = await consoleFixture(t, { overview: () => { visits++; return { sessions: [], conversations: [] }; } });
  assert.match(app.url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/);
  const token = app.issueToken();
  for (const [route, type] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/app.css', 'text/css'], ['/favicon.svg', 'image/svg+xml']]) {
    const asset = await fetch(`${app.url}${route}`);
    assert.equal(asset.status, 200);
    assert.ok(asset.headers.get('content-type').startsWith(type));
    assert.equal(asset.headers.get('cache-control'), 'no-store');
    assert.equal(asset.headers.get('referrer-policy'), 'no-referrer');
    assert.match(asset.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const text = await asset.text();
    assert.ok(text.length > 0);
    assert.ok(!text.includes(token));
  }
  assert.equal((await fetch(`${app.url}/src/common.mjs`)).status, 404);
  assert.equal((await fetch(`${app.url}/api/overview?token=${token}`)).status, 401);
  assert.equal((await getOverview(app, token)).status, 401);
  assert.equal(visits, 0);

  const session = await acceptedSession(app, token);
  const response = await getOverview(app, session);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sessions: [], conversations: [] });
  const archived = await fetch(`${app.url}/api/conversations/direct-room-a?before=previous`, {
    headers: { authorization: `Bearer ${session}` },
  });
  assert.equal(archived.status, 200);
  assert.deepEqual(await archived.json(), { messages: [], id: 'direct-room-a', before: 'previous' });
  assert.equal(visits, 1);
});

test('a sign-in code can be reused and logout revokes only its browser session', async t => {
  const app = await consoleFixture(t), other = await consoleFixture(t);
  const token = app.issueToken();
  const [first, second] = await Promise.all([acceptedSession(app, token), acceptedSession(app, token)]);
  assert.notEqual(first, second);
  assert.equal(app.issueToken(), token);
  assert.equal((await getOverview(other, first)).status, 401);
  assert.equal((await getOverview(app, first)).status, 200);
  const logout = await fetch(`${app.url}/api/logout`, {
    method: 'POST', headers: { origin: app.url, authorization: `Bearer ${first}` },
  });
  assert.equal(logout.status, 204);
  assert.equal((await getOverview(app, first)).status, 401);
  assert.equal((await getOverview(app, second)).status, 200);
  await acceptedSession(app, token);
});

test('the console accepts its published loopback host and origin', async t => {
  const app = await consoleFixture(t);
  const token = app.issueToken();
  const wrongHost = await new Promise((resolve, reject) => {
    http.get(app.url, { headers: { host: 'rebinding.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await login(app, token, 'http://127.0.0.1:1')).status, 403);
  assert.equal((await fetch(`${app.url}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
  })).status, 403);
  const oversized = await login(app, 'x'.repeat(1100));
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, 'LIMIT_EXCEEDED');
  await acceptedSession(app, token);
});

test('rotating the sign-in code revokes the old code and all existing browser sessions', async t => {
  const app = await consoleFixture(t);
  const previous = app.issueToken();
  const sessions = await Promise.all([acceptedSession(app, previous), acceptedSession(app, previous)]);
  const replacement = app.rotateToken();
  assert.notEqual(replacement, previous);
  assert.equal(app.issueToken(), replacement);
  assert.equal((await login(app, previous)).status, 401);
  for (const session of sessions) assert.equal((await getOverview(app, session)).status, 401);
  await acceptedSession(app, replacement);
  const restarted = await consoleFixture(t);
  assert.equal((await login(restarted, replacement)).status, 401);
});

test('joining and sending require an authenticated same-origin JSON request', async t => {
  const joins = [], sends = [];
  const app = await consoleFixture(t, {
    envelopeBytes: 128,
    joinGroup: input => { joins.push(input); return { joined: true }; },
    sendMessage: input => { sends.push(input); return { queued: true }; },
  });
  const session = await acceptedSession(app);
  function post(path, body, { bearer = session, origin = app.url, type = 'application/json' } = {}) {
    const headers = { origin, 'content-type': type };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    return fetch(`${app.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  }
  const group = { group_id: 'open-room' }, message = { to: 'node/session', text: 'Hello' };
  assert.equal((await post('/api/groups/join', group, { bearer: null })).status, 401);
  assert.equal((await post('/api/messages', message, { bearer: null })).status, 401);
  assert.equal((await post('/api/groups/join', group, { origin: 'http://127.0.0.1:1' })).status, 403);
  assert.equal((await post('/api/messages', message, { origin: 'http://127.0.0.1:1' })).status, 403);
  assert.equal((await post('/api/messages', message, { type: 'text/plain' })).status, 415);
  assert.equal((await post('/api/messages', { text: 'x'.repeat(129) })).status, 413);
  assert.deepEqual(joins, []);
  assert.deepEqual(sends, []);

  const joined = await post('/api/groups/join', group);
  assert.equal(joined.status, 200);
  assert.deepEqual(await joined.json(), { joined: true });
  assert.deepEqual(joins, [group]);
  const queued = await post('/api/messages', message);
  assert.equal(queued.status, 201);
  assert.deepEqual(await queued.json(), { queued: true });
  assert.deepEqual(sends, [message]);
});

test('closing the console releases active browser connections', { timeout: 3000 }, async t => {
  const began = Promise.withResolvers(), finish = Promise.withResolvers();
  const app = await consoleFixture(t, { overview: () => { began.resolve(); return finish.promise; } });
  const session = await acceptedSession(app);
  const responseAborted = getOverview(app, session).then(() => false, () => true);
  await began.promise;
  await app.close();
  finish.resolve({ sessions: [], conversations: [] });
  assert.equal(await responseAborted, true);
});

test('ui writes a credential to stdout only with --link and rotation uses the local admin route', async t => {
  const state = await mkdtemp(join(tmpdir(), 'parler-console-cli-'));
  const url = 'http://127.0.0.1:12345';
  const codes = ['a', 'b', 'c'].map(letter => letter.repeat(43));
  const calls = [];
  let rotation = 0;
  await writeFile(join(state, 'admin.token'), 'fixture-admin-token', { mode: 0o600 });
  const socket = http.createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    assert.equal(request.headers.authorization, 'Bearer fixture-admin-token');
    if (request.url === '/local/ui/token/rotate') rotation++;
    const result = request.url === '/local/info' ? { ui_url: url } : { url, token: codes[rotation] };
    request.resume();
    response.end(JSON.stringify(result));
  });
  socket.listen(join(state, 'daemon.sock'));
  await once(socket, 'listening');
  t.after(async () => {
    await new Promise(resolve => socket.close(resolve));
    await rm(state, { recursive: true, force: true });
  });

  async function ui(...args) {
    let output = '';
    const status = await runCli(['--state', state, 'ui', ...args], { stdout: { write: text => { output += text; } } });
    assert.equal(status, 0);
    return output;
  }
  assert.deepEqual(JSON.parse(await ui()), { ui_url: url });
  assert.equal(await ui('--link'), `${url}/#token=${codes[0]}\n`);
  assert.deepEqual(JSON.parse(await ui('rotate')), { ui_url: url });
  assert.equal(await ui('rotate', '--link'), `${url}/#token=${codes[2]}\n`);
  assert.deepEqual(calls, [
    'GET /local/info', 'POST /local/ui/token', 'POST /local/ui/token/rotate', 'POST /local/ui/token/rotate',
  ]);
});

function raw(port, { host, method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path, headers: { host, ...headers } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

test('a tailnet listener accepts only its own names and same-origin writes, sharing sign-in with loopback', async t => {
  const app = await consoleFixture(t, { tailnet: { address: '127.0.0.1', port: 0, names: ['desk.example.ts.net', 'desk'] } });
  const port = Number(new URL(app.tailnetUrl).port);
  assert.equal(app.tailnetUrl, `http://desk.example.ts.net:${port}`);
  const loopbackPort = Number(new URL(app.url).port);
  assert.notEqual(port, loopbackPort);
  for (const host of [`desk.example.ts.net:${port}`, `desk:${port}`, `127.0.0.1:${port}`]) {
    assert.equal((await raw(port, { host })).status, 200, host);
  }
  for (const host of [`evil.example:${port}`, `desk.example.ts.net:${loopbackPort}`, 'desk.example.ts.net']) {
    assert.equal((await raw(port, { host })).status, 403, host);
  }
  // The loopback listener does not answer to tailnet names.
  assert.equal((await raw(loopbackPort, { host: `desk.example.ts.net:${loopbackPort}` })).status, 403);
  const host = `desk:${port}`;
  const post = origin => raw(port, {
    host, method: 'POST', path: '/api/login',
    headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ token: app.issueToken() }),
  });
  assert.equal((await post(`http://desk.example.ts.net:${port}`)).status, 403);
  assert.equal((await post(app.url)).status, 403);
  const signedIn = await post(`http://${host}`);
  assert.equal(signedIn.status, 200);
  const { session } = JSON.parse(signedIn.body);
  assert.equal((await raw(port, { host, path: '/api/overview', headers: { authorization: `Bearer ${session}` } })).status, 200);
  assert.equal((await getOverview(app, session)).status, 200);
  app.rotateToken();
  assert.equal((await raw(port, { host, path: '/api/overview', headers: { authorization: `Bearer ${session}` } })).status, 401);
});

test('a tailnet listener that cannot bind stops the console from starting', async t => {
  const blocker = http.createServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  await assert.rejects(startWebConsole({
    overview: () => ({}), conversation: () => ({}),
    tailnet: { address: '127.0.0.1', port: blocker.address().port, names: [] },
  }), { code: 'UI_LISTEN_FAILED' });
});
