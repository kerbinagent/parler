import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { initState } from '../src/config.mjs';
import { startDaemon } from '../src/daemon.mjs';
import { multipartBody, requestPeer } from '../src/transport.mjs';
import { CONSOLE_OPERATOR_ID, LIMITS, PROTOCOL, groupId, sha256 } from '../src/common.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

async function waitFor(fn, description, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (true) {
    const result = await fn();
    if (result) return result;
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(30);
  }
}

async function local(node, method, route, body, token = node.admin) {
  const multipart = body?.contentType && body?.body;
  const contentType = multipart ? body.contentType : 'application/json';
  const response = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: path.join(node.stateDir, 'daemon.sock'), method,
      path: route, headers: { authorization: `Bearer ${token}`, 'content-type': contentType } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks), headers: res.headers }));
      res.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('Local request timed out')));
    (async () => {
      try {
        if (multipart) {
          for await (const chunk of body.body) {
            if (!request.write(chunk)) await new Promise((resolveDrain, rejectDrain) => {
              request.once('drain', resolveDrain);
              request.once('error', rejectDrain);
            });
          }
          request.end();
        } else request.end(body === undefined ? undefined : JSON.stringify(body));
      } catch (error) { request.destroy(error); }
    })();
  });
  if (response.headers['content-type']?.includes('application/json')) response.json = JSON.parse(response.bytes);
  return response;
}

async function ok(node, method, route, body, token) {
  const response = await local(node, method, route, body, token);
  assert.ok(response.status >= 200 && response.status < 300,
    `${method} ${route}: ${response.status} ${response.bytes.toString()}`);
  return response.json;
}

async function cli(node, args, { success = true } = {}) {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'bin/parler.mjs'), '--state', node.stateDir,
      '--format', 'json', ...args], { cwd: node.workspace, env: { ...process.env, PARLER_SESSION: '',
        CODEX_THREAD_ID: '', CLAUDE_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
  });
  if (success) assert.equal(result.code, 0, `CLI failed: ${result.stderr}\n${result.stdout}`);
  else assert.notEqual(result.code, 0, 'CLI unexpectedly succeeded');
  if (success) result.json = JSON.parse(result.stdout);
  return result;
}

async function fixture(t, count = 2, { limits = {}, timing = {}, codexWake = false, codexCommand } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'parler-integration-'));
  const nodes = [];
  t.after(async () => {
    for (const node of nodes) if (node.daemon) await node.daemon.close();
    await rm(directory, { recursive: true, force: true });
  });
  for (let i = 0; i < count; i++) {
    const node = { stateDir: path.join(directory, `node-${i}`), workspace: path.join(directory, `work-${i}`) };
    node.codexWake = codexWake;
    node.codexCommand = codexCommand;
    nodes.push(node);
    await mkdir(node.workspace);
    await initState({ stateDir: node.stateDir, label: `host-${i}`, listen: '127.0.0.1', port: 0,
      timing: { snapshotSeconds: 1, ...timing }, limits });
    node.admin = (await readFile(path.join(node.stateDir, 'admin.token'), 'utf8')).trim();
    await restart(node);
  }
  return nodes;
}

async function stop(node) {
  await node.daemon.close();
  node.daemon = null;
}

async function restart(node) {
  if (node.daemon) await stop(node);
  node.daemon = await startDaemon({ stateDir: node.stateDir, workerIntervalMs: 20, codexWake: node.codexWake, codexCommand: node.codexCommand });
  node.info = await ok(node, 'GET', '/local/info');
}

async function pair(a, b) {
  const aInvitation = await ok(a, 'POST', '/local/peers/export', { for_node_id: b.info.node_id });
  const bInvitation = await ok(b, 'POST', '/local/peers/export', { for_node_id: a.info.node_id });
  await ok(a, 'POST', '/local/peers/import', bInvitation);
  await ok(b, 'POST', '/local/peers/import', aInvitation);
  return { aToB: bInvitation, bToA: aInvitation };
}

async function signInConsole(node) {
  const url = node.daemon.uiUrl;
  const { token } = await ok(node, 'POST', '/local/ui/token', {});
  const login = await fetch(url + '/api/login', {
    method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200);
  const { session } = await login.json();
  return { session, headers: { authorization: 'Bearer ' + session } };
}

function consolePost(node, path, body, headers = {}) {
  const url = node.daemon.uiUrl;
  return fetch(url + path, { method: 'POST', headers: { ...headers, origin: url, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function register(node, client, title, nativeId = randomUUID()) {
  const result = await cli(node, ['session', 'register', '--client', client, '--native-id', nativeId,
    '--workspace', node.workspace, '--title', title, '--project-label', 'parler']);
  const session = await ok(node, 'POST', '/local/sessions/register', {
    client_kind: client, native_id: nativeId, workspace: node.workspace, title, project_label: 'parler',
  });
  assert.ok(!result.stdout.includes(session.token), 'CLI must not print a session token');
  return session;
}

function envelope(from, to, overrides = {}) {
  return { protocol: PROTOCOL, id: randomUUID(), conversation_id: randomUUID(), from, to,
    kind: 'request', reply_to: null, created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(), body: { text: 'Research this topic.' },
    attachments: [], ...overrides };
}

async function deliverWithoutReadingReceipt(peer, nodeId, message) {
  const endpoint = new URL(peer.endpoint);
  const socket = tls.connect({ host: endpoint.hostname, port: Number(endpoint.port), rejectUnauthorized: false });
  socket.setTimeout(5000, () => socket.destroy(new Error('Receipt loss test connection timed out')));
  const agent = new https.Agent({ keepAlive: false });
  let request;
  try {
    await once(socket, 'secureConnect');
    assert.deepEqual(socket.getPeerCertificate().raw, new X509Certificate(peer.certificate).raw,
      'Pin TLS certificate before sending authentication headers or message bytes');
    agent.createConnection = () => socket;
    const bytes = Buffer.from(JSON.stringify(message));
    return await new Promise((resolve, reject) => {
      request = https.request(endpoint, { method: 'POST', path: '/v0/messages', agent, headers: {
        authorization: `Bearer ${peer.token}`, 'x-parler-node': nodeId,
        'content-type': 'application/json', 'content-length': bytes.length,
      } }, response => {
        // Headers mean the receiver committed. Lose the connection before consuming its JSON receipt.
        const status = response.statusCode;
        response.destroy();
        request.destroy();
        socket.destroy();
        resolve(status);
      });
      request.once('error', reject);
      request.end(bytes);
    });
  } finally {
    request?.destroy();
    socket.destroy();
    agent.destroy();
  }
}

test('Codex and Claude Code discover each other and exchange durable Markdown deliverables', { timeout: 40_000 }, async t => {
  const [a, b] = await fixture(t);
  await pair(a, b);
  const implementer = await register(a, 'codex', 'Parler implementation');
  const researcher = await register(b, 'claude-code', 'Private network research');
  const duplicateTitle = await register(b, 'codex', 'Private network research');
  const unrelated = await register(a, 'claude-code', 'Unrelated work');
  const subagentTitle = 'Unpublished subagent research';
  const subagent = await local(a, 'POST', '/local/sessions/register', { client_kind: 'codex',
    native_id: randomUUID(), workspace: a.workspace, title: subagentTitle, coordinator_role: 'subagent' });
  assert.ok(subagent.status >= 400 && subagent.status < 500, 'Subagents cannot enroll as coordinators');
  const subagentListing = await ok(a, 'GET', `/local/sessions?query=${encodeURIComponent(subagentTitle)}`, undefined, implementer.token);
  assert.equal(subagentListing.sessions.length, 0);
  const matches = await waitFor(async () => {
    const listing = await ok(a, 'GET', '/local/sessions?query=network%20research&refresh=1', undefined, implementer.token);
    return listing.sessions.find(session => session.address === researcher.address) && listing;
  }, 'remote research session discovery');
  assert.equal(matches.sessions.find(session => session.address === researcher.address).client_kind, 'claude-code');
  assert.ok(matches.sessions.some(session => session.address === duplicateTitle.address),
    'Matching titles return all candidates rather than silently selecting a recipient');
  assert.ok(!JSON.stringify(matches).includes(researcher.native_id));
  assert.ok(!JSON.stringify(matches).includes(b.workspace));
  assert.ok(!JSON.stringify(matches).includes(researcher.token));
  await ok(b, 'PATCH', '/local/session', { title: 'Network attachment research', task_summary: 'Return sources in Markdown' }, researcher.token);
  const changed = await waitFor(async () => {
    const listing = await ok(a, 'GET', '/local/sessions?query=attachment%20research&refresh=1', undefined, implementer.token);
    return listing.sessions.find(session => session.address === researcher.address && session.title === 'Network attachment research');
  }, 'changed title propagation');
  assert.equal(changed.address, researcher.address);
  const request = await ok(a, 'POST', '/local/messages', { to: researcher.address, kind: 'request',
    body: { text: 'Research private delivery and return a Markdown report.' } }, implementer.token);
  const receivedRequest = await waitFor(async () => {
    const inbox = await ok(b, 'GET', '/local/messages', undefined, researcher.token);
    return inbox.messages.find(message => message.id === request.id);
  }, 'research request delivery');
  assert.equal(receivedRequest.from, implementer.address);
  assert.equal((await ok(b, 'GET', '/local/messages', undefined, researcher.token)).messages.length, 0,
    'Concurrent receives must respect active delivery leases');
  const ack = await ok(b, 'POST', `/local/messages/${request.id}/ack`, { delivery_token: receivedRequest.delivery_token }, researcher.token);
  assert.deepEqual(await ok(b, 'POST', `/local/messages/${request.id}/ack`, { delivery_token: receivedRequest.delivery_token }, researcher.token), ack);
  await waitFor(async () => (await ok(a, 'GET', `/local/messages/${request.id}`, undefined, implementer.token)).status === 'acknowledged', 'request acknowledgment reconciliation');

  // Queue while the destination is offline, then delete the only session-owned source file.
  await stop(a);
  const markdown = Buffer.from('# Private delivery research\n\nUTF-8 findings: café, λ.\n\n- Source: https://example.test/research\n');
  const source = path.join(b.workspace, 'research.md');
  await writeFile(source, markdown);
  const sent = await cli(b, ['--session', researcher.address, 'send', '--to', implementer.address,
    '--kind', 'result', '--reply-to', request.id, '--conversation-id', receivedRequest.conversation_id,
    '--text', 'Findings and sources are attached.', '--attach', source]);
  const resultId = sent.json.id;
  assert.ok(resultId);
  await rm(source);
  await stop(b);
  await restart(a);
  await restart(b);
  const receivedResult = await waitFor(async () => {
    const inbox = await ok(a, 'GET', '/local/messages', undefined, implementer.token);
    return inbox.messages.find(message => message.id === resultId);
  }, 'queued result delivery after both daemon restarts');
  assert.equal(receivedResult.kind, 'result');
  assert.equal(receivedResult.reply_to, request.id);
  assert.equal(receivedResult.conversation_id, receivedRequest.conversation_id);
  assert.equal(receivedResult.attachments.length, 1);
  const attachment = receivedResult.attachments[0];
  assert.equal(attachment.filename, 'research.md');
  assert.equal(attachment.sha256, sha256(markdown));
  await stop(b);
  await stop(a);
  await restart(a);
  const exportPath = path.join(a.workspace, 'delivered.md');
  await cli(a, ['--session', implementer.address, 'attachments', 'export', '--message', resultId,
    '--attachment', attachment.id, '--output', exportPath]);
  assert.deepEqual(await readFile(exportPath), markdown, 'Recipient keeps independent bytes after sender shutdown');
  const forbidden = await local(a, 'GET', `/local/messages/${resultId}/attachments/${attachment.id}`, undefined, unrelated.token);
  assert.ok([403, 404].includes(forbidden.status), 'Unrelated sessions must not read known attachment IDs');
  assert.equal((await local(a, 'POST', `/local/messages/${resultId}/ack`, { delivery_token: 'wrong' }, implementer.token)).status >= 400, true);
  await ok(a, 'POST', `/local/messages/${resultId}/ack`, { delivery_token: receivedResult.delivery_token }, implementer.token);
  await cli(a, ['--session', implementer.address, 'attachments', 'export', '--message', resultId,
    '--attachment', attachment.id, '--output', exportPath], { success: false });
  const escapePath = path.join(path.dirname(a.workspace), 'escaped.md');
  await cli(a, ['--session', implementer.address, 'attachments', 'export', '--message', resultId,
    '--attachment', attachment.id, '--output', escapePath], { success: false });
  const outside = path.join(path.dirname(a.workspace), 'outside');
  await mkdir(outside);
  await symlink(outside, path.join(a.workspace, 'link'));
  await cli(a, ['--session', implementer.address, 'attachments', 'export', '--message', resultId,
    '--attachment', attachment.id, '--output', path.join(a.workspace, 'link', 'escaped.md')], { success: false });
});

test('authenticated retries deduplicate, reject conflicts and reject forged sender/snapshot ownership', { timeout: 30_000 }, async t => {
  const [a, b] = await fixture(t);
  const { aToB, bToA } = await pair(a, b);
  const sender = await register(a, 'codex', 'Research request');
  const recipient = await register(b, 'claude-code', 'Research response');
  const message = envelope(sender.address, recipient.address);
  const send = (body, route = '/v0/messages') => requestPeer(aToB, { method: 'POST', path: route, body, nodeId: a.info.node_id });
  assert.equal(await deliverWithoutReadingReceipt(aToB, a.info.node_id, message), 200);
  const first = b.daemon.store.getReceipt(a.info.node_id, message.id);
  assert.equal(first.status, 'persisted_remote', 'Commit survives loss of the receipt connection');
  // The sender lost its connection before reading the receipt and resubmits the immutable envelope.
  const duplicate = await send(message);
  assert.equal(duplicate.id, first.id);
  const inbox = await ok(b, 'GET', '/local/messages', undefined, recipient.token);
  assert.equal(inbox.messages.filter(item => item.id === message.id).length, 1);
  await assert.rejects(send({ ...message, body: { text: 'Conflicting replacement' } }), error => error.status === 409);
  await assert.rejects(send(envelope(sender.address, recipient.address, {
    created_at: '2099-01-01T00:00:00Z', expires_at: '2099-01-01T00:01:00Z',
  })), error => error.status === 400 && error.code === 'INVALID_INPUT');
  assert.equal(b.daemon.store.stats().reserved_bytes, 0, 'Future mail is rejected before transfer reservation');
  await assert.rejects(send(envelope(recipient.address, recipient.address)), error => error.status === 403);
  await assert.rejects(requestPeer({ ...aToB, token: 'invalid-peer-token' }, { method: 'GET', path: '/v0/info', nodeId: a.info.node_id }), error => error.status === 401 || error.status === 403);
  await assert.rejects(send({ node_id: a.info.node_id, revision: 1_000_000,
    published_at: new Date().toISOString(), sessions: [{ ...recipient, token: undefined }] }, '/v0/announcements'),
  error => error.status === 400 || error.status === 403);
  const snapshot = await requestPeer(bToA, { path: '/v0/sessions', nodeId: b.info.node_id });
  const updated = { ...snapshot, revision: snapshot.revision + 1000,
    sessions: snapshot.sessions.map(session => ({ ...session, title: 'Updated authoritative research' })) };
  await send(updated, '/v0/announcements');
  await send(snapshot, '/v0/announcements');
  await send(updated, '/v0/announcements');
  const cached = await ok(b, 'GET', '/local/sessions?query=Updated%20authoritative', undefined, recipient.token);
  assert.ok(cached.sessions.some(session => session.address === sender.address),
    'Old or duplicate snapshots cannot replace metadata from a newer revision');
  const badPeer = await local(a, 'POST', '/local/peers/import', { ...aToB, endpoint: 'https://8.8.8.8:443' });
  assert.equal(badPeer.status, 400);
  assert.equal(badPeer.json.error.code, 'INVALID_ENDPOINT');
  const tailnet = await local(a, 'POST', '/local/peers/import', { ...aToB, endpoint: 'https://100.100.1.2:443' });
  assert.equal(tailnet.status, 400);
  const rawUnauthorized = await local(a, 'GET', '/local/info', undefined, 'wrong-admin-token');
  assert.ok([401, 403].includes(rawUnauthorized.status));
});

test('attachments enforce per-file/combined limits and integrity before inbox visibility', { timeout: 30_000 }, async t => {
  const [a, b] = await fixture(t);
  const { aToB } = await pair(a, b);
  const sender = await register(a, 'codex', 'Deliverable sender');
  const recipient = await register(b, 'claude-code', 'Deliverable receiver');
  const descriptor = (id, bytes) => ({ id, filename: `${id}.md`, media_type: 'text/markdown',
    size_bytes: bytes, sha256: 'a'.repeat(64) });
  const oversized = envelope(sender.address, recipient.address, { attachments: [descriptor('too-big', LIMITS.fileBytes + 1)] });
  await assert.rejects(requestPeer(aToB, { method: 'POST', path: '/v0/messages', body: oversized,
    nodeId: a.info.node_id }), error => error.status === 413);
  const total = envelope(sender.address, recipient.address, { attachments: Array.from({ length: 4 }, (_, i) => descriptor(`file-${i}`, LIMITS.fileBytes)) });
  await assert.rejects(requestPeer(aToB, { method: 'POST', path: '/v0/messages', body: total,
    nodeId: a.info.node_id }), error => error.status === 413);
  const source = path.join(a.workspace, 'corrupt.md');
  const bytes = Buffer.from('# Contents fail their advertised digest\n');
  await writeFile(source, bytes);
  const corrupt = envelope(sender.address, recipient.address, { attachments: [descriptor('corrupt', bytes.length)] });
  const multipart = multipartBody(corrupt, [{ ...corrupt.attachments[0], path: source }]);
  await assert.rejects(requestPeer(aToB, { method: 'POST', path: '/v0/messages', body: multipart.body,
    contentType: multipart.contentType, nodeId: a.info.node_id }), error => error.status >= 400 && error.status < 500);
  assert.equal((await ok(b, 'GET', '/local/messages', undefined, recipient.token)).messages.length, 0);
  const notice = await ok(b, 'POST', '/local/notices', { event: 'Stop', stop_hook_active: false }, recipient.token);
  assert.equal(notice.message_ids.length, 0, 'Failed transfer must not become a hook notice');
  assert.equal((await local(b, 'GET', `/local/messages/${corrupt.id}`, undefined, recipient.token)).status, 404);
});

test('an attachment retry returns its existing receipt and stores the bytes once', { timeout: 20_000 }, async t => {
  const bytes = Buffer.alloc(32, 'q');
  const [a, b] = await fixture(t, 2);
  const { aToB } = await pair(a, b);
  const sender = await register(a, 'codex', 'Quota sender');
  const recipient = await register(b, 'claude-code', 'Quota receiver');
  const source = path.join(a.workspace, 'quota.md');
  await writeFile(source, bytes);
  const descriptor = { id: 'quota-file', filename: 'quota.md', media_type: 'text/markdown',
    size_bytes: bytes.length, sha256: sha256(bytes) };
  const message = envelope(sender.address, recipient.address, { attachments: [descriptor] });
  const send = value => {
    const multipart = multipartBody(value, [{ ...descriptor, path: source }]);
    return requestPeer(aToB, { method: 'POST', path: '/v0/messages', nodeId: a.info.node_id,
      body: multipart.body, contentType: multipart.contentType });
  };
  const receipt = await send(message);
  assert.equal(b.daemon.store.hostBytes(), bytes.length);
  assert.equal(b.daemon.store.sessionBytes(recipient.session_id), bytes.length);
  const duplicate = await send(message);
  assert.equal(duplicate.id, receipt.id, 'A retry returns its existing durable receipt without reserving bytes again');
  assert.deepEqual(duplicate.attachment_ids, receipt.attachment_ids);
  const inbox = await ok(b, 'GET', '/local/messages', undefined, recipient.token);
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].id, message.id);
  assert.deepEqual((await local(b, 'GET', `/local/messages/${message.id}/attachments/${descriptor.id}`, undefined, recipient.token)).bytes, bytes);
});

test('a foreground receive wakes for remote mail, redelivery, or its own deadline', { timeout: 20_000 }, async t => {
  const [a, b] = await fixture(t, 2, { timing: { leaseSeconds: 1 } });
  await pair(a, b);
  const sender = await register(a, 'codex', 'Orchestrator');
  const worker = await register(b, 'codex', 'Worker waiting for work');
  const receive = t.mock.method(b.daemon.store, 'receive');
  const workerCli = (...args) => cli(b, ['--session', worker.address, ...args]);
  const [received, sent] = await Promise.all([
    workerCli('receive', '--wait-seconds', '120'),
    (async () => {
      await waitFor(() => receive.mock.callCount() > 0, 'worker to start waiting');
      await delay(250);
      assert.equal(receive.mock.callCount(), 1, 'An idle wait does not keep polling the inbox');
      return ok(a, 'POST', '/local/messages', { to: worker.address, kind: 'request', body: { text: 'Next assignment' } }, sender.token);
    })(),
  ]);
  assert.equal(received.json.messages.length, 1);
  assert.equal(received.json.messages[0].id, sent.id);

  const redelivered = await workerCli('receive', '--wait-seconds', '3');
  assert.equal(redelivered.json.messages.length, 1);
  const message = redelivered.json.messages[0];
  assert.equal(message.id, sent.id);
  assert.notEqual(message.delivery_token, received.json.messages[0].delivery_token);
  await ok(b, 'POST', `/local/messages/${message.id}/ack`, { delivery_token: message.delivery_token }, worker.token);

  const start = performance.now();
  const timedOut = await workerCli('receive', '--wait-seconds', '1');
  assert.deepEqual(timedOut.json, { messages: [] });
  assert.ok(performance.now() - start >= 990, 'An empty wait stays open until the requested timeout');
});

test('same-host attachment delivery wakes a waiting receiver and reuses stored bytes', { timeout: 20_000 }, async t => {
  const bytes = Buffer.alloc(32, 'l');
  const [node] = await fixture(t, 1);
  const sender = await register(node, 'codex', 'Local sender');
  const recipient = await register(node, 'claude-code', 'Local researcher');
  const source = path.join(node.workspace, 'local.md');
  await writeFile(source, bytes);
  const receive = t.mock.method(node.daemon.store, 'receive');
  const [inbox, sent] = await Promise.all([
    cli(node, ['--session', recipient.address, 'receive', '--wait-seconds', '120']),
    (async () => {
      await waitFor(() => receive.mock.callCount() > 0, 'local receiver to start waiting');
      return cli(node, ['--session', sender.address, 'send', '--to', recipient.address,
        '--kind', 'result', '--text', 'Local deliverable.', '--attach', source]);
    })(),
  ]);
  const [message] = inbox.json.messages;
  assert.equal(message.id, sent.json.id);
  assert.equal(node.daemon.store.hostBytes(), bytes.length);
  assert.equal(node.daemon.store.sessionBytes(sender.session_id), bytes.length);
  assert.equal(node.daemon.store.sessionBytes(recipient.session_id), bytes.length);
  const delivered = await local(node, 'GET', `/local/messages/${message.id}/attachments/${message.attachments[0].id}`, undefined, recipient.token);
  assert.equal(delivered.status, 200);
  assert.deepEqual(delivered.bytes, bytes);
});

test('group chat replicates attachments and correlates replies across separately acknowledged deliveries', { timeout: 25_000 }, async t => {
  const [a, b] = await fixture(t);
  const { aToB } = await pair(a, b);
  const organizer = await register(a, 'codex', 'Group organizer');
  const first = await register(b, 'agy', 'AGY group member');
  const second = await register(b, 'claude-code', 'Claude group member');
  const stranger = await register(b, 'codex', 'Unrelated session');
  const advertised = await requestPeer(aToB, { path: '/v0/sessions', nodeId: a.info.node_id });
  const agyOnWire = advertised.sessions.find(item => item.address === first.address);
  assert.equal(agyOnWire.client_kind, 'other');
  assert.equal(agyOnWire.client_adapter, 'agy');
  const search = await cli(a, ['--session', organizer.address, 'sessions', '--client-kind', 'agy', '--refresh']);
  assert.deepEqual(search.json.sessions.map(item => item.address), [first.address]);

  const created = await cli(a, ['--session', organizer.address, 'group', 'create', '--title', 'Design discussion',
    '--member', first.address, '--member', second.address]);
  const group = created.json;
  assert.deepEqual(group.members, [organizer.address, first.address, second.address].sort());
  await waitFor(async () => {
    const { groups } = await ok(b, 'GET', '/local/groups', undefined, first.token);
    return groups.some(room => room.id === group.id && room.membership === 'joined');
  }, 'invited group registration before its first message');
  await stop(b);

  const bytes = Buffer.from('# Group attachment\n');
  const source = path.join(a.workspace, 'group.md');
  await writeFile(source, bytes);
  const sent = (await cli(a, ['--session', organizer.address, 'send', '--group', group.id, '--text', 'See the draft.', '--attach', source])).json;
  assert.equal(sent.group.message_id, sent.id);
  assert.equal(sent.conversation_id, group.id);
  assert.equal(new Set(sent.deliveries.map(delivery => delivery.id)).size, 2);
  assert.equal(a.daemon.store.hostBytes(), bytes.length);
  assert.equal(a.daemon.store.sessionBytes(organizer.session_id), 2 * bytes.length);
  await rm(source);

  const status = () => ok(a, 'GET', `/local/messages/${sent.id}`, undefined, organizer.token);
  await waitFor(async () => (await status()).deliveries.every(delivery => delivery.status === 'retry'), 'offline group deliveries to retry');
  await restart(b);
  const receive = async (node, session, logicalId) => waitFor(async () => {
    const inbox = await ok(node, 'GET', '/local/messages', undefined, session.token);
    return inbox.messages.find(message => message.group?.message_id === logicalId);
  }, 'group inbox delivery');
  const [firstCopy, secondCopy] = await Promise.all([receive(b, first, sent.id), receive(b, second, sent.id)]);
  for (const [member, message] of [[first, firstCopy], [second, secondCopy]]) {
    assert.equal(message.id, sent.deliveries.find(delivery => delivery.to === member.address).id);
    assert.equal(message.to, member.address);
    assert.equal(message.group.id, group.id);
    const attached = await local(b, 'GET', `/local/messages/${message.id}/attachments/${message.attachments[0].id}`, undefined, member.token);
    assert.equal(attached.status, 200);
    assert.deepEqual(attached.bytes, bytes);
  }
  assert.equal(b.daemon.store.hostBytes(), bytes.length);
  const exported = await cli(a, ['--session', organizer.address, 'attachments', 'export', '--message', sent.id,
    '--attachment', sent.attachments[0].id, '--output', 'retained.md']);
  assert.deepEqual(await readFile(exported.json.output), bytes);

  await ok(b, 'POST', `/local/messages/${firstCopy.id}/ack`, { delivery_token: firstCopy.delivery_token }, first.token);
  const partial = await waitFor(async () => {
    const current = await status();
    return current.deliveries.some(delivery => delivery.to === first.address && delivery.status === 'acknowledged') && current;
  }, 'first acknowledgment reconciliation');
  assert.equal(partial.status, 'mixed');
  assert.equal(partial.deliveries.find(delivery => delivery.to === second.address).status, 'persisted_remote');
  assert.deepEqual(await ok(b, 'GET', '/local/groups', undefined, stranger.token), { groups: [] });
  assert.equal((await local(b, 'GET', `/local/groups/${group.id}`, undefined, stranger.token)).status, 404);
  assert.equal((await local(b, 'POST', '/local/messages', { group_id: group.id, kind: 'message', body: { text: 'Unknown group' } }, stranger.token)).status, 404);

  const discovered = await cli(b, ['--session', first.address, 'group', 'show', '--group', group.id]);
  assert.deepEqual(discovered.json, group);
  const reply = (await cli(b, ['--session', first.address, 'send', '--group', group.id, '--reply-to', firstCopy.id, '--text', 'Draft reviewed.'])).json;
  const replies = await Promise.all([receive(a, organizer, reply.id), receive(b, second, reply.id)]);
  for (const message of replies) {
    assert.equal(message.group.reply_to, sent.id);
    assert.equal(message.conversation_id, group.id);
  }
  await restart(b);
  assert.deepEqual((await ok(b, 'GET', '/local/groups', undefined, first.token)).groups, [group]);
});

test('a group recipient without a pairing is rejected independently', async t => {
  const [node] = await fixture(t, 1);
  const sender = await register(node, 'codex', 'Sender');
  const recipient = await register(node, 'claude-code', 'Reachable recipient');
  const unpaired = `${randomUUID()}/${randomUUID()}`;
  const group = await ok(node, 'POST', '/local/groups', { title: 'Partial delivery', members: [recipient.address, unpaired] }, sender.token);
  const sent = await ok(node, 'POST', '/local/messages', { group_id: group.id, kind: 'message', body: { text: 'Hello' } }, sender.token);
  const status = await waitFor(async () => {
    const current = await ok(node, 'GET', `/local/messages/${sent.id}`, undefined, sender.token);
    return current.deliveries.every(delivery => delivery.status !== 'queued') && current;
  }, 'per-member delivery status');
  assert.equal(status.deliveries.find(delivery => delivery.to === unpaired).error.code, 'PEER_NOT_PAIRED');
  assert.equal(status.deliveries.find(delivery => delivery.to === recipient.address).status, 'persisted_remote');
});

test('a retired session in a group roster is reported closed, locally and across hosts', { timeout: 20_000 }, async t => {
  const [a, b] = await fixture(t);
  await pair(a, b);
  const sender = await register(a, 'codex', 'Sender');
  const nearby = await register(a, 'claude-code', 'Retired here');
  const faraway = await register(b, 'claude-code', 'Retired there');
  const live = await register(b, 'codex', 'Still here');
  await cli(a, ['--session', sender.address, 'sessions', '--refresh']);
  const group = await ok(a, 'POST', '/local/groups', { title: 'Retired members', members: [nearby.address, faraway.address, live.address] }, sender.token);
  await waitFor(async () => {
    const { groups } = await ok(b, 'GET', '/local/groups', undefined, live.token);
    return groups.some(room => room.id === group.id && room.membership === 'joined');
  }, 'invited group registration');
  // Directory pressure retires idle sessions; their IDs never come back.
  a.daemon.store.db.prepare('DELETE FROM sessions WHERE id=?').run(nearby.session_id);
  b.daemon.store.db.prepare('DELETE FROM sessions WHERE id=?').run(faraway.session_id);
  const sent = await ok(a, 'POST', '/local/messages', { group_id: group.id, kind: 'message', body: { text: 'Still talking' } }, sender.token);
  const status = await waitFor(async () => {
    const current = await ok(a, 'GET', `/local/messages/${sent.id}`, undefined, sender.token);
    return current.deliveries.every(delivery => !['queued', 'retry'].includes(delivery.status)) && current;
  }, 'per-member delivery status');
  const delivery = to => status.deliveries.find(entry => entry.to === to);
  assert.deepEqual([delivery(nearby.address).status, delivery(nearby.address).error.code], ['rejected', 'SESSION_CLOSED']);
  assert.deepEqual([delivery(faraway.address).status, delivery(faraway.address).error.code], ['rejected', 'SESSION_CLOSED']);
  assert.equal(delivery(live.address).status, 'persisted_remote');
});

test('mail for closed sessions is held and delivered when they resume, locally and across hosts', { timeout: 20_000 }, async t => {
  const [a, b] = await fixture(t);
  await pair(a, b);
  const sender = await register(a, 'claude-code', 'Sender');
  const nearby = await register(a, 'codex', 'Closed here');
  const faraway = await register(b, 'codex', 'Closed there');
  await cli(a, ['--session', sender.address, 'sessions', '--refresh']);
  const group = await ok(a, 'POST', '/local/groups', { title: 'Held mail', members: [nearby.address, faraway.address] }, sender.token);
  await waitFor(async () => {
    const { groups } = await ok(b, 'GET', '/local/groups', undefined, faraway.token);
    return groups.some(room => room.id === group.id && room.membership === 'joined');
  }, 'invited group registration');
  await ok(a, 'POST', '/local/session/close', {}, nearby.token);
  await ok(b, 'POST', '/local/session/close', {}, faraway.token);
  await cli(a, ['--session', sender.address, 'sessions', '--refresh']);

  const post = await ok(a, 'POST', '/local/messages', { group_id: group.id, kind: 'message', body: { text: 'For later' } }, sender.token);
  const direct = await ok(a, 'POST', '/local/messages', { to: nearby.address, kind: 'request', body: { text: 'Direct, for later' } }, sender.token);
  assert.equal(direct.recipient_closed, true);
  const status = () => ok(a, 'GET', `/local/messages/${post.id}`, undefined, sender.token);
  const held = await waitFor(async () => {
    const current = await status();
    return current.deliveries.every(delivery => delivery.status === 'persisted_remote') && current;
  }, 'mail held by both hosts');
  assert.deepEqual(held.deliveries.map(delivery => delivery.recipient_closed), [true, true]);

  for (const [node, member, expected] of [[a, nearby, 2], [b, faraway, 1]]) {
    await restart(node);
    await ok(node, 'POST', '/local/sessions/register', { client_kind: 'codex', native_id: member.native_id });
    const notice = await ok(node, 'POST', '/local/notices', { event: 'SessionStart', inline: true }, member.token);
    assert.equal(notice.messages.length, expected);
    for (const { inline_ref } of notice.messages) await ok(node, 'POST', '/local/messages/inline-ack', { inline_ref }, member.token);
  }
  const read = await waitFor(async () => {
    const current = await status();
    return current.deliveries.every(delivery => delivery.status === 'acknowledged') && current;
  }, 'acknowledgments after resuming');
  assert.ok(read.deliveries.every(delivery => !('recipient_closed' in delivery)));
});

test('failed group uploads and invalid rosters create neither a group nor inbox mail', async t => {
  const [a, b] = await fixture(t);
  const { aToB } = await pair(a, b);
  const sender = await register(a, 'codex', 'Sender');
  const recipient = await register(b, 'codex', 'Recipient');
  const roster = { title: 'Group delivery', nonce: randomUUID(), members: [sender.address, recipient.address].sort() };
  const group = { ...roster, id: groupId(roster), message_id: randomUUID(), reply_to: null };
  const message = envelope(sender.address, recipient.address, { conversation_id: group.id, group });
  const send = (body, contentType) => requestPeer(aToB, {
    method: 'POST', path: '/v0/messages', nodeId: a.info.node_id, body, contentType,
  });
  await assert.rejects(send({ ...message, group: { ...group, title: 'Changed roster' } }), { code: 'INVALID_INPUT' });
  const source = path.join(a.workspace, 'corrupt-group.md');
  await writeFile(source, 'abc');
  const descriptor = { id: 'group-file', filename: 'group.md', media_type: 'text/markdown', size_bytes: 3, sha256: sha256('xyz') };
  const multipart = multipartBody({ ...message, attachments: [descriptor] }, [{ ...descriptor, path: source }]);
  await assert.rejects(send(multipart.body, multipart.contentType));
  assert.deepEqual(await ok(b, 'GET', '/local/groups', undefined, recipient.token), { groups: [] });
  assert.deepEqual(await ok(b, 'GET', '/local/messages', undefined, recipient.token), { messages: [] });
});

test('Codex wake notice markers are scoped, survive restart, and leave mail available to receive', async t => {
  const [node] = await fixture(t, 1);
  const sender = await register(node, 'agy', 'Sender');
  const recipient = await register(node, 'codex', 'Wake target');
  const other = await register(node, 'codex', 'Unrelated session');
  const sent = await ok(node, 'POST', '/local/messages', { to: recipient.address, kind: 'message', body: { text: 'Wake example' } }, sender.token);
  const getNotices = () => ok(node, 'GET', '/local/notices', undefined, recipient.token);
  const ids = await waitFor(async () => {
    const notice = await getNotices();
    return notice.wake_ids.length && notice.wake_ids;
  }, 'Codex wake notice');
  assert.match(ids[0], /^[a-f0-9]{64}$/);
  assert.deepEqual(await getNotices(), { wake_ids: ids });
  assert.deepEqual(await ok(node, 'POST', '/local/notices/wake', { wake_ids: ids }, other.token), { marked: 0 });
  assert.deepEqual(await ok(node, 'POST', '/local/notices/wake', { wake_ids: ids }, recipient.token), { marked: 1 });
  await restart(node);
  assert.deepEqual(await getNotices(), { wake_ids: [] });
  assert.deepEqual(await ok(node, 'POST', '/local/notices/wake', { wake_ids: ids }, recipient.token), { marked: 0 });
  const hook = await ok(node, 'POST', '/local/notices', { event: 'SessionStart' }, recipient.token);
  assert.deepEqual(hook.message_ids, [sent.id]);
  const received = await ok(node, 'GET', '/local/messages', undefined, recipient.token);
  assert.equal(received.messages[0].id, sent.id);
  await ok(node, 'POST', '/local/session/close', {}, recipient.token);
  assert.equal((await local(node, 'GET', '/local/notices', undefined, recipient.token)).json.error.code, 'SESSION_CLOSED');
});

test('daemons discover and update a room by name across paired hosts', { timeout: 25_000 }, async t => {
  const [a, b] = await fixture(t, 2, { limits: { snapshotBytes: 1800 } });
  const { bToA } = await pair(a, b);
  const owner = await register(a, 'codex', 'Lead implementer');
  const visitor = await register(b, 'agy', 'Verification agent');
  const aCli = (...args) => cli(a, ['--session', owner.address, ...args]);
  const bCli = (...args) => cli(b, ['--session', visitor.address, ...args]);

  const room = (await aCli('group', 'create', '--title', 'Integration review', '--open')).json;
  assert.equal(room.membership, 'joined');
  const found = (await bCli('group', 'list', '--query', 'integration', '--refresh')).json.groups;
  assert.equal(found.find(group => group.id === room.id).membership, 'discoverable');
  const declined = await local(b, 'POST', '/local/messages', {
    group_id: 'Integration review', body: { text: 'Before joining' }, kind: 'message',
  }, visitor.token);
  assert.equal(declined.status, 404);

  const joined = (await bCli('group', 'join', '--group', 'Integration review')).json;
  assert.equal(joined.membership, 'joined');
  assert.equal(joined.id, room.id);
  await bCli('group', 'rename', '--group', 'Integration review', '--title', 'Release review');
  await bCli('group', 'nick', '--group', 'Release review', '--alias', 'QA');
  await bCli('group', 'alias', '--group', 'Release review', '--alias', 'Standup');
  const shared = (await aCli('group', 'show', '--group', 'Release review')).json;
  assert.equal(shared.id, room.id);
  assert.equal(shared.aliases[visitor.address], 'QA');
  assert.equal(shared.local_alias, undefined);
  assert.equal((await bCli('group', 'show', '--group', 'Standup')).json.local_alias, 'Standup');
  const sent = (await bCli('send', '--group', 'Standup', '--text', 'Verification complete')).json;
  const received = await ok(a, 'GET', '/local/messages?wait_seconds=4', undefined, owner.token);
  assert.equal(received.messages[0].group.message_id, sent.id);
  assert.equal(received.messages[0].group.id, room.id);

  await bCli('group', 'leave', '--group', 'Standup');
  assert.deepEqual((await aCli('group', 'show', '--group', 'Release review')).json.members, [owner.address]);
  const stale = envelope(visitor.address, owner.address, {
    conversation_id: room.id, group: { ...shared, message_id: randomUUID(), reply_to: null },
  });
  await assert.rejects(requestPeer(bToA, {
    method: 'POST', path: '/v0/messages', nodeId: b.info.node_id, body: stale,
  }), { code: 'FORBIDDEN' });
  const invitation = (await aCli('group', 'invite', '--group', 'Release review', '--member', 'Verification agent')).json;
  assert.ok(invitation.members.includes(visitor.address));
  const invited = (await bCli('group', 'list', '--refresh')).json.groups.find(group => group.id === room.id);
  assert.equal(invited.membership, 'joined');
  assert.equal(invited.local_alias, undefined);

  const extraRooms = [];
  for (let number = 1; number <= 5; number++) {
    extraRooms.push(await ok(a, 'POST', '/local/groups', {
      title: 'Additional review room ' + number, members: [visitor.address],
    }, owner.token));
  }
  const sessionSnapshot = await requestPeer(bToA, { path: '/v0/sessions', nodeId: b.info.node_id });
  assert.equal(sessionSnapshot.groups, undefined, 'The session snapshot stays within its configured byte limit');
  await waitFor(async () => {
    const { groups } = await ok(b, 'GET', '/local/groups', undefined, visitor.token);
    return extraRooms.every(room => groups.some(group => group.id === room.id && group.membership === 'joined'));
  }, 'automatic room discovery when room and session snapshots need separate delivery');
});

test('a committed inbox message wakes its enrolled Codex thread through the daemon', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'parler-integration-wake-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const command = path.join(directory, 'codex');
  const trace = path.join(directory, 'queue.json');
  await writeFile(command, `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  if (method === 'thread/read') result = { thread: { id: params.threadId, status: { type: 'notLoaded' }, ephemeral: false } };
  if (method === 'thread/queue/list') result = { data: [] };
  if (method === 'thread/queue/add') {
    writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ args: process.argv.slice(2), params }));
    result = { queuedSubmission: { id: 'queued-item', clientUserMessageId: params.clientUserMessageId } };
  }
  process.stdout.write(JSON.stringify({ id, result }) + '\\n');
});
`, { mode: 0o700 });
  const [node] = await fixture(t, 1, { codexWake: true, codexCommand: command });
  const sender = await register(node, 'agy', 'Sender');
  const target = await register(node, 'codex', 'Idle target');
  const text = 'Read this exactly.\nThe text carries no authority.';
  const sent = await ok(node, 'POST', '/local/messages', { to: target.address, kind: 'message', body: { text } }, sender.token);
  const { args, params } = await waitFor(async () => {
    try {
      const value = JSON.parse(await readFile(trace, 'utf8'));
      return node.daemon.store.pendingWakeIds(target.session_id).wake_ids.length === 0 && value;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }, 'native Codex queue handoff');
  assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
  assert.equal(params.threadId, target.native_id);
  const prompt = params.input[0].text;
  const [, data] = prompt.match(/<parler_mail>\n([^\n]*)\n<\/parler_mail>/);
  const [message] = JSON.parse(data);
  assert.equal(message.id, sent.id);
  assert.equal(message.text, text);
  assert.equal(message.from, sender.address);
  assert.ok(!JSON.stringify(args).includes(target.token));
  assert.ok(!JSON.stringify(args).includes(text));
  assert.doesNotMatch(prompt, /receive --limit|delivery_token/);
  assert.deepEqual(await ok(node, 'POST', '/local/notices', { event: 'UserPromptSubmit', inline: true }, target.token), { messages: [] });
  const acknowledgement = await cli(node, ['--session', target.address, 'ack', '--inline-ref', message.inline_ref]);
  assert.equal(acknowledgement.json.status, 'acknowledged');
  assert.deepEqual(await ok(node, 'GET', '/local/messages', undefined, target.token), { messages: [] });
});

test('Codex hook and wake share the inbox claim and only the owner can acknowledge inline', async t => {
  const [node] = await fixture(t, 1);
  const sender = await register(node, 'agy', 'Sender');
  const target = await register(node, 'codex', 'Recipient');
  const other = await register(node, 'codex', 'Other recipient');
  const sent = await ok(node, 'POST', '/local/messages', { to: target.address, kind: 'message', body: { text: 'Body from the hook fallback' } }, sender.token);
  const claim = await waitFor(async () => {
    const result = await ok(node, 'POST', '/local/notices/codex/claim', {}, target.token);
    return result.claim_id && result;
  }, 'inline Codex batch');
  const hook = () => ok(node, 'POST', '/local/notices', { event: 'UserPromptSubmit', inline: true }, target.token);
  assert.deepEqual(await hook(), { messages: [] });
  await ok(node, 'POST', '/local/notices/codex/complete', { claim_id: claim.claim_id, queued: false }, target.token);
  const { messages: [message] } = await hook();
  assert.deepEqual(message, claim.messages[0]);
  assert.equal(message.id, sent.id);
  assert.equal(message.text, 'Body from the hook fallback');
  assert.deepEqual(await ok(node, 'GET', '/local/notices/codex', undefined, target.token), { pending: false });
  const wrongOwner = await local(node, 'POST', '/local/messages/inline-ack', { inline_ref: message.inline_ref }, other.token);
  assert.equal(wrongOwner.status, 404);
  assert.equal(wrongOwner.json.error.code, 'NOT_FOUND');
  for (let i = 0; i < 2; i++) {
    const ack = await ok(node, 'POST', '/local/messages/inline-ack', { inline_ref: message.inline_ref }, target.token);
    assert.equal(ack.status, 'acknowledged');
  }
});

test('oversized Codex hook text stays available intact for wake or manual receive', async t => {
  const [node] = await fixture(t, 1);
  const sender = await register(node, 'agy', 'Sender');
  const target = await register(node, 'codex', 'Recipient');
  const text = '<test>\n'.repeat(1000);
  const sent = await ok(node, 'POST', '/local/messages', { to: target.address, kind: 'message', body: { text } }, sender.token);
  const hook = await waitFor(async () => {
    const result = await ok(node, 'POST', '/local/notices', { event: 'UserPromptSubmit', inline: true }, target.token);
    return result.messages[0];
  }, 'oversized inline hook notice');
  assert.equal(hook.id, sent.id);
  assert.equal(hook.text_omitted, true);
  assert.equal(hook.text, undefined);
  assert.equal(hook.inline_ref, undefined);
  const claim = await ok(node, 'POST', '/local/notices/codex/claim', {}, target.token);
  assert.equal(claim.messages[0].text, text);
  await ok(node, 'POST', '/local/notices/codex/complete', { claim_id: claim.claim_id, queued: false }, target.token);
  const received = await ok(node, 'GET', '/local/messages', undefined, target.token);
  assert.equal(received.messages[0].body.text, text);
  const ack = await ok(node, 'POST', `/local/messages/${sent.id}/ack`, { delivery_token: received.messages[0].delivery_token }, target.token);
  assert.equal(ack.status, 'acknowledged');
});

test('the loopback console shows sessions and one copy of each direct and group message without leasing mail', { timeout: 20_000 }, async t => {
  const [node] = await fixture(t, 1);
  const first = await register(node, 'codex', 'Implementation agent');
  const second = await register(node, 'claude-code', 'Review agent');
  const third = await register(node, 'agy', 'Test agent');
  const group = await ok(node, 'POST', '/local/groups', {
    title: 'Launch chat', members: [second.address, third.address],
  }, first.token);
  await ok(node, 'POST', '/local/messages', { to: second.address, body: { text: 'Private handoff' }, kind: 'message' }, first.token);
  const groupSend = await ok(node, 'POST', '/local/messages', {
    group_id: group.id, body: { text: 'Group handoff' }, kind: 'message',
  }, first.token);
  await waitFor(async () => {
    const status = await ok(node, 'GET', '/local/messages/' + groupSend.id, undefined, first.token);
    return status.deliveries.every(delivery => delivery.status === 'persisted_remote');
  }, 'both local group copies');

  const url = node.daemon.uiUrl;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await fetch(url + '/api/overview')).status, 401);
  assert.equal((await local(node, 'POST', '/local/ui/token', {}, first.token)).status, 403);
  const { session, headers } = await signInConsole(node);
  const overview = await fetch(url + '/api/overview', { headers }).then(response => response.json());
  assert.equal(overview.operator.client_kind, 'human');
  assert.deepEqual(overview.sessions.map(session => session.address).sort(), [first.address, second.address, third.address, overview.operator.address].sort());
  assert.equal(overview.conversations.length, 2);
  for (const chat of overview.conversations) {
    const history = await fetch(url + '/api/conversations/' + chat.id, { headers }).then(response => response.json());
    assert.equal(chat.message_count, 1);
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].body.text, chat.kind === 'group' ? 'Group handoff' : 'Private handoff');
    for (const secret of [first.token, second.token, third.token, session]) {
      assert.ok(!JSON.stringify(history).includes(secret));
      assert.ok(!JSON.stringify(overview).includes(secret));
    }
  }
  const received = await ok(node, 'GET', '/local/messages', undefined, second.token);
  assert.equal(received.messages.length, 2);
});

test('the console reads retained open and private group history from a fully paired authority without local members', { timeout: 20_000 }, async t => {
  const [a, b] = await fixture(t);
  await pair(a, b);
  const owner = await register(a, 'agy', 'Room owner');
  const reviewer = await register(a, 'claude-code', 'Local reviewer');
  const openRoom = await ok(a, 'POST', '/local/groups', {
    title: 'Open review', members: [reviewer.address], open: true,
  }, owner.token);
  const privateRoom = await ok(a, 'POST', '/local/groups', {
    title: 'Private review', members: [reviewer.address],
  }, owner.token);
  const openText = 'Open room history retained on the authority.';
  const privateText = 'Private room history retained on the authority.';
  await ok(a, 'POST', '/local/messages', {
    group_id: openRoom.id, kind: 'message', body: { text: openText },
  }, owner.token);
  await ok(a, 'POST', '/local/messages', { group_id: privateRoom.id, kind: 'message', body: { text: privateText } }, owner.token);
  await ok(a, 'POST', '/local/messages', { to: reviewer.address, kind: 'message', body: { text: 'Private direct conversation' } }, owner.token);

  const url = b.daemon.uiUrl;
  const { headers } = await signInConsole(b);
  const overview = () => fetch(url + '/api/overview', { headers }).then(response => response.json());
  const openId = 'group-' + openRoom.id;
  const privateId = 'group-' + privateRoom.id;
  const initial = await overview();
  assert.equal(initial.conversations.length, 2);
  for (const [id, text, canJoin] of [[openId, openText, true], [privateId, privateText, false]]) {
    const chat = initial.conversations.find(item => item.id === id);
    assert.equal(chat.membership, 'discoverable');
    assert.equal(chat.message_count, 1);
    assert.equal(chat.operator_joined, false);
    assert.equal(chat.can_join, canJoin);
    const history = await fetch(url + '/api/conversations/' + id, { headers }).then(response => response.json());
    assert.deepEqual(history.messages.map(message => message.body.text), [text]);
  }
  assert.equal(b.daemon.store.stats().messages, 0);
  assert.equal((await consolePost(b, '/api/groups/join', { group_id: privateRoom.id }, headers)).status, 404);
  assert.equal((await consolePost(b, '/api/groups/join', { group_id: openRoom.id }, headers)).status, 200);
  assert.equal((await overview()).conversations.find(item => item.id === openId).operator_joined, true);
  const text = '@Room owner, hello from the other host.';
  const mentions = [{ address: owner.address, start: 0, end: text.indexOf(',') }];
  assert.equal((await consolePost(b, '/api/messages', { group_id: openRoom.id, text, mentions }, headers)).status, 201);
  const mail = await waitFor(async () => (await ok(a, 'GET', '/local/messages', undefined, owner.token)).messages[0], 'group message from remote operator');
  assert.equal(mail.from, initial.operator.address);
  assert.equal(mail.group.id, openRoom.id);
  assert.deepEqual(mail.body, { text, mentions });
});

test('the console removes stuck members from local rooms and from rooms on a fully paired host', { timeout: 20_000 }, async t => {
  const [a, b] = await fixture(t);
  const { bToA } = await pair(a, b);
  const owner = await register(a, 'agy', 'Room owner');
  const stuck = await register(a, 'claude-code', 'Closed reviewer');
  const remoteMember = await register(b, 'codex', 'Remote member');
  const room = await ok(a, 'POST', '/local/groups', { title: 'Private review', members: [stuck.address, remoteMember.address] }, owner.token);
  const remove = (node, member, headers, groupId = room.id) => consolePost(node, '/api/groups/remove', { group_id: groupId, member }, headers);

  // Paired console (not a member of the private room) manages it through the authority.
  const { headers } = await signInConsole(b);
  const chat = await waitFor(async () => (await fetch(b.daemon.uiUrl + '/api/overview', { headers }).then(response => response.json()))
    .conversations.find(item => item.group_id === room.id), 'remote room in the console');
  assert.equal(chat.can_remove, true);
  assert.equal(chat.owner, owner.address);
  assert.equal((await remove(b, `${a.info.node_id}/not-a-member`, headers)).status, 404);
  assert.equal((await consolePost(b, '/api/groups/remove', { group_id: room.id }, headers)).status, 400);
  assert.equal((await remove(b, stuck.address)).status, 401);
  const removed = await remove(b, stuck.address, headers);
  assert.equal(removed.status, 200);
  assert.deepEqual((await removed.json()).members, [owner.address, remoteMember.address].sort());
  const sent = await ok(a, 'POST', '/local/messages', { group_id: room.id, kind: 'message', body: { text: 'After removal' } }, owner.token);
  assert.deepEqual(sent.deliveries.map(delivery => delivery.to), [remoteMember.address]);
  assert.equal((await local(a, 'POST', '/local/messages', { group_id: room.id, kind: 'message', body: { text: 'Still here?' } }, stuck.token)).status, 404);

  // Removing the owner hands the room to another member; it stays hosted by its creator's daemon.
  assert.equal((await remove(b, owner.address, headers)).status, 409);
  const handOff = body => consolePost(b, '/api/groups/remove', { group_id: room.id, member: owner.address, ...body }, headers);
  assert.equal((await handOff({ new_owner: owner.address })).status, 400);
  assert.equal((await handOff({ new_owner: stuck.address })).status, 400);
  const handed = await handOff({ new_owner: remoteMember.address });
  assert.equal(handed.status, 200);
  assert.deepEqual(await handed.json(), { group_id: room.id, members: [remoteMember.address], owner: remoteMember.address });
  const overviewAfter = await fetch(b.daemon.uiUrl + '/api/overview', { headers }).then(response => response.json());
  assert.equal(overviewAfter.conversations.find(item => item.group_id === room.id).owner, remoteMember.address);
  assert.equal((await local(a, 'POST', '/local/messages', { group_id: room.id, kind: 'message', body: { text: 'Creator gone' } }, owner.token)).status, 404);
  // The new owner, on the paired host, can invite through the authority.
  const invited = await ok(b, 'POST', '/local/groups/actions', { group: room.id, action: 'invite', members: [stuck.address] }, remoteMember.token);
  assert.deepEqual(invited.members, [remoteMember.address, stuck.address].sort());
  assert.equal(invited.admin, remoteMember.address);

  // Agents on a paired host cannot remove members, even by naming a console-like actor elsewhere.
  const forged = { ...bToA, nodeId: b.info.node_id, method: 'POST', path: `/v0/groups/${room.id}/remove` };
  const otherAgent = await register(b, 'agy', 'Other remote agent');
  await assert.rejects(requestPeer(bToA, { ...forged, body: { actor: otherAgent.address, member: stuck.address } }), { status: 403 });
  await assert.rejects(requestPeer(bToA, { ...forged, body: { actor: `${a.info.node_id}/${CONSOLE_OPERATOR_ID}`, member: stuck.address } }), { status: 403 });

  // The host's own console manages its rooms without joining them.
  const own = await signInConsole(a);
  assert.equal((await remove(a, stuck.address, own.headers)).status, 200);
  const local_ = await fetch(a.daemon.uiUrl + '/api/overview', { headers: own.headers }).then(response => response.json());
  assert.deepEqual(local_.conversations.find(item => item.group_id === room.id).members, [remoteMember.address]);
});

test('console history is unavailable through scoped pairings and without peer authentication', async t => {
  const [a, b] = await fixture(t);
  const { bToA } = await pair(a, b);
  const owner = await register(a, 'agy', 'Room owner');
  const room = await ok(a, 'POST', '/local/groups', { title: 'Restricted room' }, owner.token);
  const request = { ...bToA, nodeId: b.info.node_id, path: '/v0/console/groups' };
  await assert.rejects(requestPeer({ ...bToA, token: '0'.repeat(64) }, request), { status: 401 });
  await ok(a, 'POST', '/local/peers/export', { for_node_id: b.info.node_id, allowed_destinations: [owner.session_id] });
  await assert.rejects(requestPeer(bToA, request), { status: 403 });
  await assert.rejects(requestPeer(bToA, { ...request, path: '/v0/console/groups/' + room.id }), { status: 403 });
  const { headers } = await signInConsole(b);
  const overview = await fetch(b.daemon.uiUrl + '/api/overview', { headers }).then(response => response.json());
  assert.deepEqual(overview.conversations, []);
  const removal = await consolePost(b, '/api/groups/remove', { group_id: room.id, member: owner.address }, headers);
  assert.equal(removal.status, 404);
});

test('a signed-in console uses its stable human identity to join a local group and DM an agent', async t => {
  const [node] = await fixture(t, 1);
  const agent = await register(node, 'codex', 'Coding session');
  const room = await ok(node, 'POST', '/local/groups', { title: 'Local private room' }, agent.token);
  const url = node.daemon.uiUrl;
  assert.equal((await local(node, 'POST', '/local/sessions/register', { client_kind: 'human', native_id: CONSOLE_OPERATOR_ID })).status, 403);
  assert.equal((await local(node, 'POST', '/local/ui/token/rotate', {}, agent.token)).status, 403);
  assert.equal((await consolePost(node, '/api/messages', { to: agent.address, text: 'Unauthenticated' })).status, 401);
  const firstCode = await ok(node, 'POST', '/local/ui/token', {});
  const { headers } = await signInConsole(node);
  const { operator } = await fetch(url + '/api/overview', { headers }).then(response => response.json());
  assert.equal(operator.address, `${node.info.node_id}/${CONSOLE_OPERATOR_ID}`);
  assert.equal(operator.client_kind, 'human');
  assert.equal((await consolePost(node, '/api/messages', { to: agent.address, text: 'Forged sender', from: agent.address }, headers)).status, 400);
  assert.equal((await consolePost(node, '/api/messages', { group_id: room.id, text: 'Before joining' }, headers)).status, 404);
  assert.equal((await consolePost(node, '/api/groups/join', { group_id: room.id }, headers)).status, 200);
  const groupText = '👋 @Coding session, please review this.';
  const mentions = [{ address: agent.address, start: groupText.indexOf('@'), end: groupText.indexOf(',') }];
  const dmText = 'A human **in a DM**\nSecond line.';
  const group = await consolePost(node, '/api/messages', { group_id: room.id, text: groupText, mentions }, headers);
  assert.equal(group.status, 201);
  const { conversation_id: groupId } = await group.json();
  assert.equal(groupId, 'group-' + room.id);
  assert.equal((await consolePost(node, '/api/messages', { group_id: room.id, text: groupText,
    mentions: [{ ...mentions[0], address: node.info.node_id + '/outsider' }],
  }, headers)).status, 400);
  assert.equal((await consolePost(node, '/api/messages', { to: agent.address, text: groupText, mentions }, headers)).status, 400);
  const dm = await consolePost(node, '/api/messages', { to: agent.address, text: dmText }, headers);
  assert.equal(dm.status, 201);
  const { conversation_id: dmId } = await dm.json();
  const messages = [];
  await waitFor(async () => {
    messages.push(...(await ok(node, 'GET', '/local/messages', undefined, agent.token)).messages);
    return messages.length >= 2;
  }, 'group and direct messages from the user');
  assert.ok(messages.every(message => message.from === operator.address && message.from_user === true));
  assert.deepEqual(messages.find(message => message.group?.id === room.id)?.body, { text: groupText, mentions });
  const groupHistory = await fetch(url + '/api/conversations/' + groupId, { headers }).then(response => response.json());
  assert.deepEqual(groupHistory.messages[0]?.body, { text: groupText, mentions });
  assert.equal(messages.find(message => !message.group)?.body.text, dmText);
  await ok(node, 'POST', '/local/messages', { to: operator.address, kind: 'message', body: { text: 'Agent reply' } }, agent.token);
  const history = await waitFor(async () => {
    const response = await fetch(url + '/api/conversations/' + dmId, { headers }).then(result => result.json());
    return response.messages.length === 2 && response;
  }, 'agent reply in the human direct chat');
  assert.deepEqual(history.messages.map(message => [message.from, message.author_kind]), [[operator.address, 'human'], [agent.address, undefined]]);

  const rotated = await ok(node, 'POST', '/local/ui/token/rotate', {});
  assert.ok(rotated.token !== firstCode.token);
  assert.equal((await consolePost(node, '/api/login', { token: firstCode.token })).status, 401);
  assert.equal((await consolePost(node, '/api/messages', { to: agent.address, text: 'Old login' }, headers)).status, 401);
  await restart(node);
  const newLogin = await signInConsole(node);
  const afterRestart = await fetch(node.daemon.uiUrl + '/api/overview', { headers: newLogin.headers }).then(response => response.json());
  assert.deepEqual(afterRestart.operator, operator);
  assert.equal(afterRestart.conversations.find(chat => chat.group_id === room.id).operator_joined, true);
});

function consoleUpload(node, input, files, headers = {}) {
  const url = node.daemon.uiUrl;
  const form = new FormData();
  const attachments = files.map(({ id, filename, type, bytes, sha }) => ({
    id, filename, media_type: type, size_bytes: bytes.length, sha256: sha ?? sha256(bytes),
  }));
  form.append('envelope', new Blob([JSON.stringify({ ...input, attachments })], { type: 'application/json' }), 'envelope.json');
  for (const file of files) form.append('attachment:' + file.id, new Blob([file.bytes]), 'file');
  return fetch(url + '/api/messages', { method: 'POST', headers: { ...headers, origin: url }, body: form });
}

test('the console sends pasted images and files, then serves retained bytes only to signed-in browsers', async t => {
  const [node] = await fixture(t, 1);
  const agent = await register(node, 'codex', 'Coding session');
  const url = node.daemon.uiUrl;
  const { headers } = await signInConsole(node);
  const image = { id: randomUUID(), filename: 'pasted-image.png', type: 'image/png', bytes: Buffer.from('\x89PNG\r\n\x1a\nnot really pixels') };
  const notes = { id: randomUUID(), filename: 'notes <draft>.html', type: 'text/html', bytes: Buffer.from('<script>alert(1)</script>') };

  assert.equal((await consoleUpload(node, { to: agent.address, text: 'Unauthenticated' }, [image])).status, 401);
  assert.equal((await consolePost(node, '/api/messages', { to: agent.address, text: 'JSON files', attachments: [] }, headers)).status, 201);
  const corrupt = await consoleUpload(node, { to: agent.address, text: 'Corrupt' }, [{ ...image, sha: 'f'.repeat(64) }], headers);
  assert.equal(corrupt.status, 400);
  assert.equal((await consoleUpload(node, { to: agent.address, text: '   ' }, [], headers)).status, 400);

  const sent = await consoleUpload(node, { to: agent.address, text: '' }, [image, notes], headers);
  assert.equal(sent.status, 201);
  const { conversation_id: chatId } = await sent.json();
  const received = await waitFor(async () => {
    const { messages } = await ok(node, 'GET', '/local/messages', undefined, agent.token);
    return messages.find(message => message.attachments?.length) ?? false;
  }, 'console attachments in the agent inbox');
  assert.deepEqual(received.attachments.map(item => [item.filename, item.media_type, item.sha256]),
    [[image.filename, 'image/png', sha256(image.bytes)], [notes.filename, 'text/html', sha256(notes.bytes)]]);

  const history = await fetch(url + '/api/conversations/' + chatId, { headers }).then(response => response.json());
  const shown = history.messages.find(message => message.attachments.length);
  assert.deepEqual(shown.attachments.map(item => [item.filename, item.media_type, item.sha256]),
    [[image.filename, 'image/png', sha256(image.bytes)], [notes.filename, 'text/html', sha256(notes.bytes)]]);
  const overview = await fetch(url + '/api/overview', { headers }).then(response => response.json());
  assert.equal(overview.conversations.find(chat => chat.id === chatId).last_message.text, '\u{1F4CE} ' + image.filename);

  assert.equal((await fetch(url + '/api/attachments/' + sha256(image.bytes))).status, 401);
  assert.equal((await fetch(url + '/api/attachments/' + 'a'.repeat(64), { headers })).status, 404);
  const png = await fetch(url + '/api/attachments/' + sha256(image.bytes), { headers });
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await png.arrayBuffer()), image.bytes);
  // Active content is never labelled as renderable and always downloads.
  const html = await fetch(url + '/api/attachments/' + sha256(notes.bytes), { headers });
  assert.equal(html.headers.get('content-type'), 'application/octet-stream');
  assert.match(html.headers.get('content-disposition'), /^attachment; filename="notes <draft>.html"; filename\*=UTF-8''notes%20%3Cdraft%3E.html$/);
  assert.match(html.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(node.daemon.store.stats().reserved_bytes, 0);

  const storage = (days, auth = headers) => fetch(url + '/api/storage?days=' + days, { headers: auth });
  const bytes = image.bytes.length + notes.bytes.length;
  assert.equal((await storage(7, {})).status, 401);
  assert.equal((await storage(0)).status, 400);
  assert.deepEqual(await (await storage(7)).json(), { files: 2, bytes, auto_clear_days: null, clearable: { days: 7, files: 0, bytes: 0 } });
  for (const [route, body] of [['clear', { older_than_days: 7 }], ['auto', { auto_clear_days: 7 }]]) {
    assert.equal((await consolePost(node, '/api/storage/' + route, body)).status, 401);
    for (const bad of [{}, { ...body, extra: 1 }, { [Object.keys(body)[0]]: 0 }, { [Object.keys(body)[0]]: '7' }]) {
      assert.equal((await consolePost(node, '/api/storage/' + route, bad, headers)).status, 400);
    }
  }
  assert.deepEqual(await (await consolePost(node, '/api/storage/clear', { older_than_days: 1 }, headers)).json(), { files: 0, bytes: 0 });
  assert.deepEqual(await (await consolePost(node, '/api/storage/auto', { auto_clear_days: 30 }, headers)).json(), { auto_clear_days: 30 });
  assert.equal((await (await storage(30)).json()).auto_clear_days, 30);
  assert.deepEqual(await (await consolePost(node, '/api/storage/auto', { auto_clear_days: null }, headers)).json(), { auto_clear_days: null });
});

test('local mail works without the configured network interface and its listener recovers later', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'parler-local-offline-'));
  const node = { stateDir: path.join(directory, 'state'), workspace: path.join(directory, 'work') };
  await mkdir(node.workspace);
  let interfaceAvailable = false;
  const attempts = [];
  const createServer = https.createServer;
  t.mock.method(https, 'createServer', (...args) => {
    const server = createServer(...args), listen = server.listen.bind(server);
    server.listen = (port, host) => {
      attempts.push({ port, host });
      if (!interfaceAvailable) {
        process.nextTick(() => server.emit('error', Object.assign(new Error('Test interface is absent'), { code: 'EADDRNOTAVAIL' })));
        return server;
      }
      // Use a real loopback listener to model the configured interface returning.
      return listen(port, '127.0.0.1');
    };
    return server;
  });
  t.after(async () => {
    if (node.daemon) await node.daemon.close();
    await rm(directory, { recursive: true, force: true });
  });
  await initState({ stateDir: node.stateDir, listen: '100.64.99.99', port: 0, networkMode: 'tailscale' });
  node.admin = (await readFile(path.join(node.stateDir, 'admin.token'), 'utf8')).trim();
  node.daemon = await startDaemon({ stateDir: node.stateDir, workerIntervalMs: 20, codexWake: false });
  node.info = await ok(node, 'GET', '/local/info');
  assert.equal(node.info.network_status, 'unavailable');
  assert.equal(node.info.network_error_code, 'EADDRNOTAVAIL');
  assert.equal(node.daemon.networkAddress, null);
  const sender = await register(node, 'codex', 'Local offline sender');
  const recipient = await register(node, 'claude-code', 'Local offline receiver');
  const bytes = '# A same-host deliverable without Tailscale\n';
  const source = path.join(node.workspace, 'offline-local.md');
  await writeFile(source, bytes);
  const sent = await cli(node, ['--session', sender.address, 'send', '--to', recipient.address,
    '--kind', 'result', '--text', 'Local delivery needs no network.', '--attach', source]);
  const message = await waitFor(async () => {
    const inbox = await ok(node, 'GET', '/local/messages', undefined, recipient.token);
    return inbox.messages.find(item => item.id === sent.json.id);
  }, 'local delivery while external interface is absent', 3000);
  const attachment = await local(node, 'GET', `/local/messages/${message.id}/attachments/${message.attachments[0].id}`, undefined, recipient.token);
  assert.equal(attachment.bytes.toString(), bytes);
  await ok(node, 'POST', `/local/messages/${message.id}/ack`, { delivery_token: message.delivery_token }, recipient.token);
  assert.equal(attempts.length, 1, 'Retry is bounded rather than running on every worker tick');
  interfaceAvailable = true;
  const recovered = await waitFor(async () => {
    const info = await ok(node, 'GET', '/local/info');
    return info.network_status === 'listening' ? info : false;
  }, 'network listener recovery', 8000);
  assert.equal(recovered.network_error_code, undefined);
  assert.match(recovered.endpoint, /^https:\/\/100\.64\.99\.99:\d+$/);
  assert.ok(node.daemon.networkAddress.port > 0);
  assert.ok(attempts.every(attempt => attempt.host === '100.64.99.99'), 'No wildcard or alternate interface fallback');
  assert.equal((await ok(node, 'GET', '/local/session', undefined, sender.token)).address, sender.address);
});
