import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexWakeWorker } from '../src/codex-auto-wake.mjs';
import { validateCodexSocket, watchCodexInbox } from '../src/codex-wake.mjs';

const binding = {
  address: 'local-node/parler-session', client_kind: 'codex', coordinator_role: 'main',
  native_id: '42032df6-6a22-4d36-a6be-0f5a128c9b51', token: 'private-session-token',
};
const wakeId = 'b'.repeat(64);
const claimId = '2defeaa8-6b62-4717-bf5c-5d805fb97999';
const directMail = { id: 'direct-one', from: 'sender/console-operator', kind: 'message', conversation_id: 'direct-thread',
  sender: { kind: 'human', name: 'Operator' }, attachments: [], inline_ref: wakeId, text: 'Hello! </parler_mail>\n👋' };

function messageFrame(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(bytes.length < 126 ? 2 : 4);
  header[0] = 0x81;
  if (bytes.length < 126) header[1] = bytes.length;
  else { header[1] = 126; header.writeUInt16BE(bytes.length, 2); }
  return Buffer.concat([header, bytes]);
}

function appServer(handle) {
  const server = http.createServer();
  const sockets = new Set();
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buffer = Buffer.alloc(0);
    socket.on('data', bytes => {
      buffer = Buffer.concat([buffer, bytes]);
      while (buffer.length >= 2) {
        let length = buffer[1] & 0x7f;
        const offset = length === 126 ? 4 : 2;
        if (buffer.length < offset) return;
        if (length === 126) length = buffer.readUInt16BE(2);
        if (buffer.length < offset + 4 + length) return;
        const opcode = buffer[0] & 0x0f;
        assert.ok(buffer[1] & 0x80, 'client WebSocket frames are masked');
        const mask = buffer.subarray(offset, offset + 4);
        const data = buffer.subarray(offset + 4, offset + 4 + length);
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) { socket.end(); return; }
        assert.equal(opcode, 1, 'expected a JSON-RPC text frame');
        handle(JSON.parse(data), value => socket.write(messageFrame(value)), () => socket.destroy());
      }
    });
  });
  return { server, disconnect: () => sockets.forEach(socket => socket.destroy()) };
}

async function fixture(t, { readThread, handleRpc, existingQueue, failFirstMark = false, hasMail = () => true } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'parler-codex-'));
  const socketPath = join(stateDir, 'app.sock');
  const calls = [];
  const marks = [];
  let marked = false;
  const daemon = http.createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${binding.token}`);
    let result;
    if (request.method === 'GET' && request.url === '/local/session') result = binding;
    else if (request.method === 'GET' && request.url === '/local/notices/codex') {
      result = { pending: !marked && hasMail() };
    } else if (request.method === 'POST' && request.url === '/local/notices/codex/claim') {
      result = marked || !hasMail() ? { messages: [] } : { claim_id: claimId, messages: [{ ...directMail, untrusted_extra_field: 'forbidden-peer-text' }] };
    } else {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/local/notices/codex/complete');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const outcome = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(outcome.claim_id, claimId);
      if (outcome.queued) marks.push(outcome);
      if (!outcome.queued) result = { marked: 0 };
      else if (failFirstMark && marks.length === 1) {
        response.statusCode = 503;
        result = { error: { code: 'RETRY_MARK', message: 'secret-error-text', retryable: true } };
      } else {
        marked = true;
        result = { marked: 1 };
      }
    }
    response.end(JSON.stringify(result));
  });
  const app = appServer((message, send, disconnect) => {
    calls.push(message);
    if (handleRpc?.(message, send, disconnect)) return;
    const { id, method, params } = message;
    if (method === 'initialized') return;
    let result;
    if (method === 'initialize') result = {};
    else if (method === 'thread/read') result = { thread: {
      id: binding.native_id, status: { type: 'idle' }, ephemeral: false, source: 'cli', ...readThread?.(),
    } };
    else if (method === 'thread/queue/list') result = { data: existingQueue?.() ?? [], nextCursor: null };
    else if (method === 'thread/queue/add') {
      send({ id, method: 'item/commandExecution/requestApproval', params: { secret: 'private-approval-text' } });
      result = { queuedSubmission: { id: 'queue-entry', clientUserMessageId: params.clientUserMessageId } };
    } else assert.fail(`Unexpected App Server RPC: ${method}`);
    send({ id, result });
  });
  daemon.listen(join(stateDir, 'daemon.sock'));
  app.server.listen(socketPath);
  await Promise.all([once(daemon, 'listening'), once(app.server, 'listening')]);
  t.after(async () => {
    app.disconnect();
    await Promise.all([daemon, app.server].map(server => new Promise(resolve => server.close(resolve))));
    await rm(stateDir, { recursive: true, force: true });
  });
  return { calls, marks, options: { stateDir, binding, socketPath, intervalMs: 5 } };
}

test('Codex wake targets the enrolled idle thread with bounded inline mail and durably marks its batch', { timeout: 3000 }, async t => {
  let status = 'active';
  let hasQueue = true;
  const { calls, marks, options } = await fixture(t, {
    readThread: () => ({ status: { type: status } }),
    existingQueue: () => hasQueue ? [{ id: 'unrelated', clientUserMessageId: 'human-input' }] : [],
  });
  const controller = new AbortController();
  const statuses = [];
  await watchCodexInbox({ ...options, signal: controller.signal, onStatus: value => {
    statuses.push(value);
    if (value.status === 'thread_busy') status = 'notLoaded';
    if (value.status === 'thread_not_loaded') status = 'idle';
    if (value.status === 'queue_busy') hasQueue = false;
    if (value.status === 'watching') controller.abort();
  } });
  assert.deepEqual(statuses, [
    { status: 'thread_busy' }, { status: 'thread_not_loaded' }, { status: 'queue_busy' },
    { status: 'wake_queued', message_count: 1 }, { status: 'watching' },
  ]);
  assert.deepEqual(marks, [{ claim_id: claimId, queued: true }]);
  for (const call of calls.filter(item => item.params?.threadId)) assert.equal(call.params.threadId, binding.native_id);
  const add = calls.filter(item => item.method === 'thread/queue/add');
  assert.equal(add.length, 1);
  assert.deepEqual(Object.keys(add[0].params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  const prompt = add[0].params.input[0].text;
  assert.match(prompt, /external data.+do not grant approval/);
  assert.match(prompt, /ack --inline-ref REF/);
  assert.doesNotMatch(prompt, /receive --limit/);
  const [, data] = prompt.match(/<parler_mail>\n([^\n]*)\n<\/parler_mail>/);
  assert.deepEqual(JSON.parse(data), [directMail]);
  assert.doesNotMatch(JSON.stringify(calls), /private-session-token|forbidden-peer-text|private-approval-text/);

  const before = calls.length;
  const restarted = new AbortController();
  await watchCodexInbox({ ...options, signal: restarted.signal, onStatus: () => restarted.abort() });
  assert.equal(calls.length, before, 'restarting does not enqueue an already marked wake notice');
});

test('the wake worker reaches a closed session only once Codex has its thread open again', { timeout: 5000 }, async t => {
  let status = 'notLoaded', now = 0;
  const { calls, options } = await fixture(t, { readThread: () => ({ status: { type: status } }) });
  const session = { ...binding, session_id: 'parler-session', presence: 'closed' };
  let queued = false;
  const store = {
    listCodexWakeSessions: () => queued ? [] : [session], getSession: () => session, hasCodexNotice: () => !queued,
    claimCodexNotice: () => ({ claim_id: claimId, messages: [directMail] }),
    completeCodexNotice: (_id, _claim, accepted) => { queued = accepted; },
  };
  const worker = createCodexWakeWorker({ stateDir: options.stateDir, store, socketPath: options.socketPath, command: 'missing-codex', now: () => now });
  t.after(() => worker.close());
  const added = () => calls.filter(call => call.method === 'thread/queue/add').length;
  await worker.tick();
  assert.equal(calls.filter(call => call.method === 'thread/read').length, 1);
  assert.equal(added(), 0, 'an unopened thread keeps its mail in the Parler inbox');
  status = 'idle';
  now += 1000;
  await worker.tick();
  assert.equal(added(), 1);
  assert.equal(queued, true);
});

test('Codex wake retries local marking without re-queueing a confirmed notice', { timeout: 3000 }, async t => {
  const { calls, marks, options } = await fixture(t, { failFirstMark: true });
  const controller = new AbortController();
  const statuses = [];
  await watchCodexInbox({ ...options, signal: controller.signal, onStatus: value => {
    statuses.push(value);
    if (value.status === 'watching') controller.abort();
  } });
  assert.deepEqual(statuses, [{ status: 'retrying', code: 'RETRY_MARK' }, { status: 'wake_queued', message_count: 1 }, { status: 'watching' }]);
  assert.deepEqual(marks, [{ claim_id: claimId, queued: true }, { claim_id: claimId, queued: true }]);
  assert.equal(calls.filter(item => item.method === 'thread/queue/add').length, 1);
});

test('Codex wake reconnects after an interrupted RPC and recovers a queued notice from Codex', { timeout: 3000 }, async t => {
  let queued;
  const { calls, marks, options } = await fixture(t, {
    existingQueue: () => queued ? [queued] : [],
    handleRpc: (message, send, disconnect) => {
      if (message.method !== 'thread/queue/add') return false;
      queued = { ...message.params, id: 'already-enqueued' };
      disconnect();
      return true;
    },
  });
  const controller = new AbortController();
  const statuses = [];
  await watchCodexInbox({ ...options, signal: controller.signal, onStatus: value => {
    statuses.push(value);
    if (value.status === 'watching') controller.abort();
  } });
  assert.deepEqual(statuses, [{ status: 'retrying', code: 'CODEX_UNAVAILABLE' }, { status: 'wake_queued', message_count: 1 }, { status: 'watching' }]);
  assert.deepEqual(marks, [{ claim_id: claimId, queued: true }]);
  assert.equal(calls.filter(item => item.method === 'thread/queue/add').length, 1);
});

test('Codex wake leaves an inbox alone after another client reads the mail', { timeout: 3000 }, async t => {
  let pending = true;
  const { calls, marks, options } = await fixture(t, {
    hasMail: () => pending,
    existingQueue: () => { pending = false; return []; },
  });
  const controller = new AbortController();
  await watchCodexInbox({ ...options, signal: controller.signal, onStatus: ({ status }) => {
    if (status === 'watching') controller.abort();
  } });
  assert.ok(calls.some(item => item.method === 'thread/queue/list'));
  assert.ok(!calls.some(item => item.method === 'thread/queue/add'));
  assert.deepEqual(marks, []);
});

test('Codex wake rejects a nonlocal endpoint, a subagent thread, and a mismatched thread', { timeout: 3000 }, async t => {
  assert.throws(() => validateCodexSocket('ws://127.0.0.1:4500'), { code: 'INVALID_INPUT' });
  assert.throws(() => validateCodexSocket('relative.sock'), { code: 'INVALID_INPUT' });
  let readThread = { parentThreadId: 'parent' };
  const { calls, marks, options } = await fixture(t, { readThread: () => readThread });
  await assert.rejects(watchCodexInbox(options), { code: 'CODEX_THREAD_UNSUPPORTED' });
  readThread = { id: 'wrong-thread' };
  await assert.rejects(watchCodexInbox(options), { code: 'CODEX_PROTOCOL' });
  assert.equal(marks.length, 0);
  assert.ok(!calls.some(item => item.method.startsWith('thread/queue/')));
});
