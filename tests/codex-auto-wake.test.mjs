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

async function fixture(t, { records = [first], failFirstChild, failFirstMark = false, hang = false } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'parler-native-wake-'));
  const command = join(stateDir, 'codex');
  const log = join(stateDir, 'calls.ndjson');
  await writeFile(log, '');
  await writeFile(command, `#!/usr/bin/env node
const fs = require('node:fs');
const log = ${JSON.stringify(log)};
const args = process.argv.slice(2);
const previous = fs.readFileSync(log, 'utf8');
fs.appendFileSync(log, JSON.stringify({ args, pid: process.pid }) + '\\n');
if (args[2] === ${JSON.stringify(failFirstChild ?? null)} && !previous.includes(args[2])) {
  console.error('Private diagnostic text');
  process.exitCode = 1;
}
if (${hang}) setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const sessionRecords = new Map(records.map(record => [record.session_id, {
    client_kind: 'codex', coordinator_role: 'main', presence: 'online', token: 'private-session-token', ...record,
  }]));
  const mail = new Map(records.map(record => [record.session_id, [wakeId]]));
  const marks = [];
  let now = 0;
  const store = {
    listCodexWakeSessions: () => records.filter(record => mail.get(record.session_id).length),
    getSession: id => sessionRecords.get(id),
    pendingWakeIds: id => ({ wake_ids: mail.get(id) }),
    markWakeIds(id, ids) {
      marks.push({ id, ids });
      if (failFirstMark && marks.length === 1) throw new Error('Local write temporarily failed');
      mail.set(id, mail.get(id).filter(item => !ids.includes(item)));
    },
  };
  const worker = createCodexWakeWorker({ stateDir, store, command, now: () => now });
  t.after(async () => { await worker.close(); await rm(stateDir, { recursive: true, force: true }); });
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { worker, marks, mail, calls, advance: ms => { now += ms; } };
}

test('native worker queues one fixed notice for the enrolled main thread and leaves inbox mail unleased', async t => {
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
  assert.equal(worker.tick(), active, 'concurrent ticks share one child');
  await active;
  await worker.tick();
  const [call, extra] = await calls();
  assert.equal(extra, undefined);
  assert.equal(call.args.length, 5);
  assert.deepEqual(call.args.slice(0, 4), ['queue', '--thread', first.native_id, '--message']);
  assert.match(call.args[4], /Parler inbox once for direct messages and group chat messages/);
  assert.match(call.args[4], /--session 'node\/one' receive --limit 100/);
  assert.match(call.args[4], /identified by group\.id/);
  assert.match(call.args[4], /only work the user has already authorized/);
  assert.doesNotMatch(call.args[4], /private-session-token|b{64}/);
  assert.deepEqual(marks, [{ id: first.session_id, ids: [wakeId] }]);
  assert.deepEqual(mail.get('closed'), [wakeId]);
});

test('a failed native wake defers that thread while other threads progress', async t => {
  const { worker, marks, calls, advance } = await fixture(t, { records: [first, second], failFirstChild: first.native_id });
  await worker.tick();
  assert.deepEqual(marks, []);
  advance(1000);
  await worker.tick();
  assert.deepEqual(marks, [{ id: second.session_id, ids: [wakeId] }]);
  await worker.tick();
  assert.deepEqual((await calls()).map(call => call.args[2]), [first.native_id, second.native_id, first.native_id]);
  assert.deepEqual(marks, [{ id: second.session_id, ids: [wakeId] }, { id: first.session_id, ids: [wakeId] }]);
});

test('a confirmed native queue handoff retries only its Parler marker after a storage failure', async t => {
  const { worker, marks, calls, advance } = await fixture(t, { failFirstMark: true });
  await worker.tick();
  advance(1000);
  await worker.tick();
  assert.equal((await calls()).length, 1);
  assert.deepEqual(marks, [{ id: first.session_id, ids: [wakeId] }, { id: first.session_id, ids: [wakeId] }]);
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
