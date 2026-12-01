import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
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
  for (const [route, type] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/app.css', 'text/css']]) {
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

test('a sign-in code succeeds once and logout revokes the origin-specific session', async t => {
  const app = await consoleFixture(t), other = await consoleFixture(t);
  const token = app.issueToken();
  const attempts = await Promise.all([login(app, token), login(app, token)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 401]);
  const { session } = await attempts.find(response => response.ok).json();
  assert.equal((await getOverview(other, session)).status, 401);
  assert.equal((await getOverview(app, session)).status, 200);
  const logout = await fetch(`${app.url}/api/logout`, {
    method: 'POST', headers: { origin: app.url, authorization: `Bearer ${session}` },
  });
  assert.equal(logout.status, 204);
  assert.equal((await getOverview(app, session)).status, 401);
});

test('the console rejects forged hosts and origins without consuming a sign-in code', async t => {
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

test('expired bootstrap codes and browser sessions stop authenticating', async t => {
  let now = Date.now();
  const app = await consoleFixture(t, { now: () => now });
  const expired = app.issueToken();
  now += 16 * 60 * 1000;
  assert.equal((await login(app, expired)).status, 401);
  const session = await acceptedSession(app);
  now += 13 * 60 * 60 * 1000;
  assert.equal((await getOverview(app, session)).status, 401);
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
