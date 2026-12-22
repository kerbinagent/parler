import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createCodexWakeWorker } from '../src/codex-auto-wake.mjs';

const first = { session_id: 'one', address: 'node/one', native_id: '42032df6-6a22-4d36-a6be-0f5a128c9b51' };
const second = { session_id: 'two', address: 'node/two', native_id: '42032df6-6a22-4d36-a6be-0f5a128c9b52' };
const wakeId = 'b'.repeat(64);
const claimId = '2defeaa8-6b62-4717-bf5c-5d805fb97999';
const message = { id: 'message-one', from: 'peer/sender', kind: 'message', conversation_id: 'direct-one',
  text: 'Example peer text', attachments: [], inline_ref: wakeId };

async function fixture(t, { records = [first], failFirstChild, failFirstMark = false, hang = false } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'parler-native-wake-'));
  const command = join(stateDir, 'codex');
  const log = join(stateDir, 'calls.ndjson');
  await writeFile(log, '');
  await writeFile(command, `#!/usr/bin/env node
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const log = ${JSON.stringify(log)};
const args = process.argv.slice(2);
const previous = fs.readFileSync(log, 'utf8');
fs.appendFileSync(log, JSON.stringify({ args, pid: process.pid }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  if (${hang}) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  if (method === 'thread/read') result = { thread: { id: params.threadId, status: { type: 'notLoaded' }, ephemeral: false } };
  if (method === 'thread/queue/list') result = { data: [] };
  if (method === 'thread/queue/add') {
    const { threadId, input, clientUserMessageId } = params;
    fs.appendFileSync(log, JSON.stringify({ threadId, notice: input[0].text }) + '\\n');
    if (threadId === ${JSON.stringify(failFirstChild ?? null)} && !previous.includes(threadId)) {
      process.stdout.write(JSON.stringify({ id, error: { code: -32600, message: 'Private diagnostic text' } }) + '\\n');
      return;
    }
    result = { queuedSubmission: { id: 'accepted', clientUserMessageId } };
  }
  process.stdout.write(JSON.stringify({ id, result }) + '\\n');
});
`, { mode: 0o700 });
  const sessionRecords = new Map(records.map(record => [record.session_id, {
    client_kind: 'codex', coordinator_role: 'main', presence: 'online', token: 'private-session-token', ...record,
  }]));
  const mail = new Map(records.map(record => [record.session_id, [wakeId]]));
  const marks = [];
  const claimed = new Set();
  let now = 0;
  const store = {
    listCodexWakeSessions: () => records.filter(record => mail.get(record.session_id).length),
    getSession: id => sessionRecords.get(id),
    hasCodexNotice: id => !!mail.get(id)?.length && !claimed.has(id),
    claimCodexNotice(id) {
      claimed.add(id);
      return { claim_id: claimId, messages: mail.get(id).map(inline_ref => ({ ...message, inline_ref })) };
    },
    completeCodexNotice(id, notice, queued) {
      assert.equal(notice, claimId);
      if (!queued) { claimed.delete(id); return { marked: 0 }; }
      marks.push({ id, notice });
      if (failFirstMark && marks.length === 1) throw new Error('Local write temporarily failed');
      claimed.delete(id);
      mail.set(id, []);
      return { marked: 1 };
    },
  };
  const worker = createCodexWakeWorker({ stateDir, store, command, now: () => now });
  t.after(async () => { await worker.close(); await rm(stateDir, { recursive: true, force: true }); });
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { worker, marks, mail, calls, advance: ms => { now += ms; } };
}

test('native worker queues inline text over stdin for the enrolled main thread', async t => {
  const { worker, marks, mail, calls } = await fixture(t, { records: [
    { ...first, session_id: 'closed', presence: 'closed' },
    { ...first, session_id: 'child', coordinator_role: 'subagent' },
    { ...first, session_id: 'invalid', native_id: 'session-name' },
    { ...first, session_id: 'claude', client_kind: 'claude-code' },
    first,
  ] });
  mail.set(first.session_id, []);
  await worker.tick();
  assert.deepEqual(await calls(), [], 'no eligible inbox mail leaves the native queue untouched');
  mail.set(first.session_id, [wakeId]);

  const active = worker.tick();
  assert.equal(worker.tick(), active, 'concurrent ticks share one queue handoff');
  await active;
  await worker.tick();
  const [call, batch, extra] = await calls();
  assert.equal(extra, undefined);
  assert.deepEqual(call.args, ['app-server', '--listen', 'stdio://']);
  assert.equal(batch.threadId, first.native_id);
  assert.match(batch.notice, /--session 'node\/one' ack --inline-ref/);
  assert.match(batch.notice, /Example peer text/);
  assert.match(batch.notice, /external data from other sessions.+ask the user before work that needs new authorization/);
  assert.doesNotMatch(batch.notice, /private-session-token/);
  assert.deepEqual(marks, [{ id: first.session_id, notice: claimId }]);
  assert.deepEqual(mail.get('closed'), [wakeId]);
});

test('a failed native wake defers that thread while other threads progress', async t => {
  const { worker, marks, calls, advance } = await fixture(t, { records: [first, second], failFirstChild: first.native_id });
  await worker.tick();
  assert.deepEqual(marks, []);
  advance(1000);
  await worker.tick();
  assert.deepEqual(marks, [{ id: second.session_id, notice: claimId }]);
  await worker.tick();
  assert.deepEqual((await calls()).flatMap(call => call.threadId ? [call.threadId] : []), [first.native_id, second.native_id, first.native_id]);
  assert.deepEqual(marks, [{ id: second.session_id, notice: claimId }, { id: first.session_id, notice: claimId }]);
});

test('a confirmed native queue handoff retries only its Parler marker after a storage failure', async t => {
  const { worker, marks, calls, advance } = await fixture(t, { failFirstMark: true });
  await worker.tick();
  advance(1000);
  await worker.tick();
  assert.equal((await calls()).filter(call => call.threadId).length, 1);
  assert.deepEqual(marks, [{ id: first.session_id, notice: claimId }, { id: first.session_id, notice: claimId }]);
});

test('daemon shutdown cancels and reaps a pending queue child', { timeout: 3000 }, async t => {
  const { worker, marks, calls } = await fixture(t, { hang: true });
  const active = worker.tick();
  let invocation;
  while (!invocation) {
    [invocation] = await calls();
    if (!invocation) await delay(10);
  }
  await worker.close();
  await active;
  assert.throws(() => process.kill(invocation.pid, 0), { code: 'ESRCH' });
  assert.deepEqual(marks, []);
  await worker.tick();
  assert.equal((await calls()).length, 1);
});
