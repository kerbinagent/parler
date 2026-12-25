import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { PROTOCOL, sha256 } from '../src/common.mjs';

function setup(t, options = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'parler-store-'));
  let time = Date.parse('2026-10-01T12:00:00Z');
  let store = new Store({ stateDir, nodeId: 'host-a', now: () => time, ...options });
  t.after(() => { try { store.close(); } catch {} rmSync(stateDir, { recursive: true, force: true }); });
  return { get store() { return store; }, stateDir, advance(ms) { time += ms; }, restart() { store.close(); store = new Store({ stateDir, nodeId: 'host-a', now: () => time, ...options }); }, get time() { return time; } };
}
function session(store, native = randomUUID(), metadata = {}) {
  return store.registerSession({ client_kind: 'codex', native_id: native, workspace: '/private/work', ...metadata });
}
function envelope(ctx, from, to, attachments = [], fields = {}) {
  return { protocol: PROTOCOL, id: randomUUID(), conversation_id: randomUUID(), from, to, kind: 'result', body: { text: 'Research complete' }, created_at: new Date(ctx.time).toISOString(), expires_at: new Date(ctx.time + 60000).toISOString(), attachments, ...fields };
}
function stage(store, text, id = randomUUID()) {
  const bytes = Buffer.from(text), descriptor = { id, filename: 'research.md', media_type: 'text/markdown; charset=utf-8', size_bytes: bytes.length, sha256: sha256(bytes) };
  const path = join(store.stagingDir, randomUUID());
  writeFileSync(path, bytes, { mode: 0o600 });
  return { descriptor, staged: { ...descriptor, path } };
}
function inbox(ctx, recipient, fields = {}) {
  const e = envelope(ctx, 'host-b/researcher', recipient.address, [], fields);
  ctx.store.putMessage({ direction: 'inbox', envelope: e });
  return e;
}

test('sessions persist stable native bindings, tokens, safe advertisements and roles', t => {
  const ctx = setup(t), first = session(ctx.store, 'native-1', { title: 'Migration research', visible_peers: ['host-b'] });
  assert.equal(session(ctx.store, 'native-1').session_id, first.session_id);
  assert.equal(ctx.store.authenticateSession(first.token).native_id, 'native-1');
  assert.throws(() => ctx.store.authenticateSession('bad'), { status: 401 });
  assert.equal(ctx.store.listLocalSessions('host-c').length, 0);
  const publicRecord = ctx.store.listLocalSessions('host-b')[0];
  for (const key of ['token', 'native_id', 'workspace', 'visible_peers']) assert.equal(key in publicRecord, false);
  assert.equal(publicRecord.coordinator_role, 'main');
  assert.throws(() => ctx.store.registerSession({ client_kind: 'codex', native_id: 'sub', role: 'subagent' }), { code: 'INVALID_INPUT' });
  ctx.advance(121000);
  assert.equal(ctx.store.listLocalSessions()[0].presence, 'stale');
  ctx.store.touchSession(first.session_id, 'PostToolUse');
  assert.equal(ctx.store.listLocalSessions()[0].activity, 'working');
  const before = ctx.store.createSnapshot('host-b');
  ctx.restart();
  assert.equal(ctx.store.authenticateSession(first.token).session_id, first.session_id);
  assert.ok(ctx.store.createSnapshot('host-b').revision > before.revision);
  ctx.store.closeSession(first.session_id);
  assert.equal(ctx.store.listLocalSessions()[0].presence, 'closed');
  assert.equal(statSync(ctx.stateDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(ctx.stateDir, 'store.sqlite')).mode & 0o777, 0o600);
});

test('the session directory has no limit; discovery advertises the most recently active sessions', t => {
  const ctx = setup(t, { limits: { snapshotSessions: 3 }, timing: { retentionSeconds: 1 } });
  const oldest = session(ctx.store, 'oldest');
  ctx.advance(1000);
  const closed = session(ctx.store, 'closed');
  ctx.store.closeSession(closed.session_id);
  const enrolled = [];
  for (let i = 0; i < 6; i++) { ctx.advance(1000); enrolled.push(session(ctx.store, `later-${i}`)); }
  ctx.advance(61001);
  ctx.store.maintenance();
  // Nothing is retired: every token and address still works.
  assert.equal(ctx.store.stats().sessions, 8);
  for (const record of [oldest, closed, ...enrolled]) assert.equal(ctx.store.authenticateSession(record.token).session_id, record.session_id);
  // Peers accept a bounded snapshot: open sessions by last activity, then closed ones.
  ctx.store.touchSession(oldest.session_id, 'PostToolUse');
  assert.deepEqual(ctx.store.createSnapshot().sessions.map(record => record.session_id),
    [oldest.session_id, enrolled[5].session_id, enrolled[4].session_id]);
  const roomy = setup(t, { limits: { snapshotSessions: 10 } });
  const open = session(roomy.store, 'open');
  const ended = session(roomy.store, 'ended');
  roomy.store.closeSession(ended.session_id);
  assert.deepEqual(roomy.store.createSnapshot().sessions.map(record => record.session_id), [open.session_id, ended.session_id]);
});

test('a snapshot stops at the byte limit instead of failing', t => {
  const ctx = setup(t, { limits: { snapshotBytes: 2500 } });
  for (let i = 0; i < 6; i++) { session(ctx.store, `native-${i}`, { title: `Session ${i}`, task_summary: 'x'.repeat(200) }); ctx.advance(1000); }
  const snapshot = ctx.store.createSnapshot();
  assert.ok(snapshot.sessions.length > 0 && snapshot.sessions.length < 6);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 2500);
  assert.equal(snapshot.sessions[0].title, 'Session 5');
});

test('new messages reject future clocks and expiry beyond the configured delivery window', t => {
  const ctx = setup(t, { timing: { maxTtlSeconds: 120 } }), recipient = session(ctx.store);
  assert.throws(() => inbox(ctx, recipient, { created_at: '2099-01-01T00:00:00Z', expires_at: '2099-01-01T00:01:00Z' }), { code: 'INVALID_INPUT' });
  assert.throws(() => inbox(ctx, recipient, { expires_at: new Date(ctx.time + 181000).toISOString() }), { code: 'INVALID_INPUT' });
  inbox(ctx, recipient, { created_at: new Date(ctx.time + 59000).toISOString(), expires_at: new Date(ctx.time + 119000).toISOString() });
  assert.equal(ctx.store.receive(recipient.session_id).messages.length, 1);
  assert.equal(ctx.store.stats().messages, 1);
});

test('only mail from this host\'s console operator is marked as written by the user', t => {
  const ctx = setup(t), recipient = session(ctx.store);
  const operator = ctx.store.registerSession({ client_kind: 'human', native_id: 'console-operator', title: 'Host user' });
  const mine = envelope(ctx, operator.address, recipient.address);
  // A sender can add unknown envelope fields, including a claim to be the user.
  const remoteOperator = envelope(ctx, 'host-b/console-operator', recipient.address, [], { from_user: true });
  const peer = envelope(ctx, 'host-b/researcher', recipient.address, [], { from_user: true });
  for (const e of [mine, remoteOperator, peer]) ctx.store.putMessage({ direction: 'inbox', envelope: e });

  const notice = ctx.store.codexNoticeRows(recipient.session_id).map(entry => entry.message);
  assert.deepEqual(notice.map(message => message.sender), [
    { kind: 'user', name: 'Host user' }, { kind: 'human', name: 'Host operator' }, undefined,
  ]);
  const received = ctx.store.receive(recipient.session_id).messages;
  assert.deepEqual(received.map(message => [message.id, message.from_user]), [[mine.id, true], [remoteOperator.id, undefined], [peer.id, undefined]]);
  assert.ok(received.slice(1).every(message => !('from_user' in message)));
});

test('complete attachments are immutable, durable, authorized, deduplicated and conflict checked', t => {
  const ctx = setup(t), sender = session(ctx.store), recipient = session(ctx.store), stranger = session(ctx.store);
  const { descriptor, staged } = stage(ctx.store, '# Results\nA researched answer.');
  const e = envelope(ctx, sender.address, recipient.address, [descriptor]);
  const out = ctx.store.putMessage({ direction: 'outbox', envelope: e, stagedAttachments: [staged] });
  assert.equal(out.status, 'queued');
  assert.equal(readdirSync(ctx.store.stagingDir).length, 0);
  const original = ctx.store.attachment(sender.session_id, e.id, descriptor.id);
  assert.equal(readFileSync(original.path, 'utf8'), '# Results\nA researched answer.');
  assert.throws(() => ctx.store.attachment(stranger.session_id, e.id, descriptor.id), { status: 404 });
  ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [original] });
  assert.equal(ctx.store.stats().blob_bytes, descriptor.size_bytes);
  assert.equal(ctx.store.sessionBytes(sender.session_id), descriptor.size_bytes);
  assert.equal(ctx.store.sessionBytes(recipient.session_id), descriptor.size_bytes);
  ctx.restart();
  assert.equal(readFileSync(ctx.store.attachment(recipient.session_id, e.id, descriptor.id).path, 'utf8'), '# Results\nA researched answer.');
  assert.equal(ctx.store.putMessage({ direction: 'inbox', envelope: e }).status, 'persisted_remote');
  assert.throws(() => ctx.store.putMessage({ direction: 'inbox', envelope: { ...e, body: { text: 'Changed' } } }), { status: 409 });
  assert.equal(ctx.store.receive(recipient.session_id).messages.length, 1);
  assert.equal(ctx.store.receive(recipient.session_id).messages.length, 0);
});

test('corrupt and missing attachments remain invisible and path traversal/symlinks fail', t => {
  const ctx = setup(t), recipient = session(ctx.store);
  const { descriptor, staged } = stage(ctx.store, 'correct');
  const e = envelope(ctx, 'host-b/researcher', recipient.address, [descriptor]);
  assert.throws(() => ctx.store.putMessage({ direction: 'inbox', envelope: e }), { code: 'INCOMPLETE_MESSAGE' });
  writeFileSync(staged.path, 'corrupt');
  assert.throws(() => ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [staged] }), { code: 'INTEGRITY_ERROR' });
  assert.equal(ctx.store.receive(recipient.session_id).messages.length, 0);
  const outside = join(ctx.stateDir, 'outside'); writeFileSync(outside, 'correct');
  assert.throws(() => ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [{ ...staged, path: outside }] }), { code: 'UNSAFE_PATH' });
  const link = join(ctx.store.stagingDir, 'link'); symlinkSync(outside, link);
  assert.throws(() => ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [{ ...staged, path: link }] }), { code: 'UNSAFE_PATH' });
  assert.equal(ctx.store.stats().messages, 0);
});

test('attachment storage has no quota and reservations settle with their message', t => {
  const ctx = setup(t), a = session(ctx.store), b = session(ctx.store);
  // Far more than the 256 MiB per session and 1 GiB per host allowed before.
  const held = Array.from({ length: 40 }, () => ctx.store.reserveBytes(a.session_id, 32 * 1024 ** 2));
  assert.equal(ctx.store.stats().reserved_bytes, 40 * 32 * 1024 ** 2);
  for (const id of held) ctx.store.releaseReservation(id);
  const first = stage(ctx.store, '12345678'), e = envelope(ctx, a.address, b.address, [first.descriptor]);
  const reserve = ctx.store.reserveBytes(a.session_id, 8);
  ctx.store.putMessage({ direction: 'outbox', envelope: e, stagedAttachments: [first.staged], reservationId: reserve });
  assert.equal(ctx.store.stats().reserved_bytes, 0);
  ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [ctx.store.attachment(a.session_id, e.id, first.descriptor.id)] });
  assert.equal(ctx.store.stats().blob_bytes, 8);
  assert.equal(ctx.store.checkDuplicate('inbox', e).status, 'persisted_remote');
  assert.throws(() => ctx.store.checkDuplicate('inbox', { ...e, kind: 'error' }), { code: 'CONFLICT' });
  assert.equal(ctx.store.checkDuplicate('inbox', { ...e, id: randomUUID() }), null);
});

const DAY = 86400000;
test('files outlive their messages until cleared by age, and mail in progress keeps its files', t => {
  const ctx = setup(t), sender = session(ctx.store), recipient = session(ctx.store);
  const send = (direction, text, fields) => {
    const item = stage(ctx.store, text);
    const e = envelope(ctx, direction === 'inbox' ? 'host-b/researcher' : sender.address, direction === 'inbox' ? recipient.address : 'host-b/researcher', [item.descriptor], fields);
    ctx.store.putMessage({ direction, envelope: e, stagedAttachments: [item.staged] });
    return { hash: item.descriptor.sha256, id: e.id, file: item.descriptor.id };
  };
  const old = send('inbox', 'old');
  ctx.advance(20 * DAY); ctx.store.maintenance(); ctx.restart();
  assert.equal(ctx.store.stats().messages, 0, 'The message itself is archived');
  assert.equal(readFileSync(ctx.store.attachmentBlob(old.hash).path, 'utf8'), 'old', 'Its file stays through maintenance and restart');

  const week = { expires_at: new Date(ctx.time + 6 * DAY).toISOString() };
  const read = send('inbox', 'read', week), unread = send('inbox', 'unread!', week), queued = send('outbox', 'queued', week);
  const token = ctx.store.receive(recipient.session_id).messages.find(message => message.id === read.id).delivery_token;
  ctx.store.ack(recipient.session_id, read.id, token);
  ctx.advance(3 * DAY);
  const recent = send('inbox', 'recent');
  assert.deepEqual(ctx.store.attachmentUsage(2), { files: 5, bytes: 26, auto_clear_days: null, clearable: { days: 2, files: 2, bytes: 7 } });
  assert.deepEqual(ctx.store.clearAttachments(2), { files: 2, bytes: 7 });
  for (const gone of [old, read]) assert.throws(() => ctx.store.attachmentBlob(gone.hash), { status: 404 });
  for (const kept of [unread, queued, recent]) assert.ok(ctx.store.attachmentBlob(kept.hash));
  assert.throws(() => ctx.store.attachment(recipient.session_id, read.id, read.file), { code: 'ATTACHMENT_CLEARED' });
  assert.equal(ctx.store.messageStatus(recipient.session_id, read.id).attachments[0].filename, 'research.md');
  ctx.restart();
  assert.equal(ctx.store.attachmentUsage(2).files, 3, 'A restart does not list cleared files again');
  // The same bytes can arrive again after they were cleared.
  const again = send('inbox', 'old');
  assert.equal(readFileSync(ctx.store.attachmentBlob(again.hash).path, 'utf8'), 'old');
  for (const days of [0, -1, 1.5, '7', null, 3651, NaN]) assert.throws(() => ctx.store.clearAttachments(days), { code: 'INVALID_INPUT' });
});

test('automatic clearing is off by default, survives restart, and can be turned off', t => {
  const ctx = setup(t), recipient = session(ctx.store);
  const add = text => {
    const item = stage(ctx.store, text), e = envelope(ctx, 'host-b/researcher', recipient.address, [item.descriptor]);
    ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [item.staged] });
  };
  add('one');
  ctx.advance(400 * DAY); ctx.store.maintenance();
  assert.equal(ctx.store.attachmentUsage(7).files, 1);
  assert.throws(() => ctx.store.setAutoClearDays(0), { code: 'INVALID_INPUT' });
  ctx.store.setAutoClearDays(5);
  ctx.store.maintenance();
  assert.equal(ctx.store.attachmentUsage(7).files, 0);
  add('two');
  ctx.restart();
  assert.equal(ctx.store.attachmentUsage(7).auto_clear_days, 5);
  ctx.advance(4 * DAY); ctx.store.maintenance();
  assert.equal(ctx.store.attachmentUsage(7).files, 1);
  ctx.advance(DAY); ctx.store.maintenance();
  assert.equal(ctx.store.attachmentUsage(7).files, 0);
  ctx.store.setAutoClearDays(null);
  add('three');
  ctx.advance(30 * DAY); ctx.store.maintenance();
  assert.equal(ctx.store.attachmentUsage(7).files, 1);
});

test('upgrading lists the files that existing messages already hold', t => {
  const ctx = setup(t), recipient = session(ctx.store);
  const item = stage(ctx.store, 'report'), e = envelope(ctx, 'host-b/researcher', recipient.address, [item.descriptor]);
  ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [item.staged] });
  ctx.store.db.exec('DROP TABLE attachment_files');
  ctx.advance(3 * DAY);
  ctx.restart();
  assert.equal(readFileSync(ctx.store.attachmentBlob(item.descriptor.sha256).path, 'utf8'), 'report');
  assert.equal(ctx.store.attachmentUsage(3).clearable.files, 1, 'Its age counts from the message, not the upgrade');
  assert.equal(ctx.store.attachmentUsage(4).clearable.files, 0);
});

test('leases reissue after expiry, reject stale tokens, and acknowledgments persist through restart', t => {
  const ctx = setup(t), recipient = session(ctx.store), e = inbox(ctx, recipient);
  const first = ctx.store.receive(recipient.session_id, { leaseSeconds: 1 }).messages[0];
  assert.throws(() => ctx.store.ack(recipient.session_id, e.id, 'bad'), { code: 'INVALID_DELIVERY_TOKEN' });
  ctx.advance(1001);
  assert.throws(() => ctx.store.ack(recipient.session_id, e.id, first.delivery_token), { code: 'LEASE_EXPIRED' });
  const second = ctx.store.receive(recipient.session_id).messages[0];
  assert.notEqual(first.delivery_token, second.delivery_token);
  assert.throws(() => ctx.store.ack(recipient.session_id, e.id, first.delivery_token), { code: 'INVALID_DELIVERY_TOKEN' });
  const receipt = ctx.store.ack(recipient.session_id, e.id, second.delivery_token);
  assert.equal(receipt.status, 'acknowledged');
  ctx.restart();
  assert.deepEqual(ctx.store.ack(recipient.session_id, e.id, second.delivery_token), receipt);
  assert.equal(ctx.store.getReceipt('host-b', e.id).status, 'acknowledged');
  assert.throws(() => ctx.store.getReceipt('host-c', e.id), { status: 404 });
  assert.equal(ctx.store.receive(recipient.session_id).messages.length, 0);
});

test('expiry and grace retention end session access to a file and reject retransmission', t => {
  const ctx = setup(t, { timing: { retentionSeconds: 2 } }), recipient = session(ctx.store);
  const item = stage(ctx.store, 'report'), e = envelope(ctx, 'host-b/researcher', recipient.address, [item.descriptor]);
  ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [item.staged] });
  ctx.advance(60001); ctx.store.maintenance();
  assert.equal(ctx.store.messageStatus(recipient.session_id, e.id).status, 'expired');
  assert.equal(ctx.store.receive(recipient.session_id).messages.length, 0);
  assert.equal(readFileSync(ctx.store.attachment(recipient.session_id, e.id, item.descriptor.id).path, 'utf8'), 'report');
  ctx.advance(2000); ctx.store.maintenance();
  assert.equal(ctx.store.stats().blob_bytes, 6, 'The file stays on this host until the user clears it');
  assert.throws(() => ctx.store.attachment(recipient.session_id, e.id, item.descriptor.id), { status: 404 });
  // A retransmission is answered from the tombstone and stores nothing anew.
  assert.equal(ctx.store.putMessage({ direction: 'inbox', envelope: e }).status, 'expired');
  assert.equal(ctx.store.stats().messages, 0);
});

test('notices are throttled, never contain bodies, and Stop continuation is bounded until a new prompt', t => {
  const ctx = setup(t), recipient = session(ctx.store);
  const first = inbox(ctx, recipient);
  assert.deepEqual(ctx.store.pendingNotice(recipient.session_id, { event: 'PostToolUse' }), { message_ids: [first.id], attachment_count: 0 });
  const second = inbox(ctx, recipient);
  assert.equal(ctx.store.pendingNotice(recipient.session_id, { event: 'PostToolUse' }).message_ids.length, 0);
  assert.deepEqual(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop' }).message_ids, [second.id]);
  const third = inbox(ctx, recipient);
  assert.equal(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop', stop_hook_active: true }).message_ids.length, 0);
  ctx.store.touchSession(recipient.session_id, 'PostToolUse');
  assert.equal(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop' }).message_ids.length, 0);
  ctx.store.touchSession(recipient.session_id, 'UserPromptSubmit');
  assert.deepEqual(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop' }).message_ids, [first.id, second.id, third.id]);
  assert.equal(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop' }).message_ids.length, 0);
});

test('an existing mailbox gains wake notices on upgrade and leased messages remain unavailable', t => {
  const ctx = setup(t), recipient = session(ctx.store);
  const existing = inbox(ctx, recipient);
  ctx.store.db.exec('ALTER TABLE messages DROP COLUMN wake_notified');
  ctx.restart();
  const notice = ctx.store.pendingWakeIds(recipient.session_id);
  assert.equal(notice.wake_ids.length, 1);
  const [leased] = ctx.store.receive(recipient.session_id, { leaseSeconds: 1 }).messages;
  assert.equal(leased.id, existing.id);
  assert.deepEqual(ctx.store.pendingWakeIds(recipient.session_id), { wake_ids: [] });
  ctx.advance(1001);
  assert.deepEqual(ctx.store.pendingWakeIds(recipient.session_id), notice);
});

test('discovery checks ownership, replaces complete snapshots, ignores old revisions and exposes stale records', t => {
  const ctx = setup(t), local = session(ctx.store, 'migration', { title: 'Migration research', tags: ['database'] });
  const record = ctx.store.listLocalSessions()[0];
  const remote = { ...record, session_id: 'researcher', address: 'host-b/researcher', client_kind: 'claude-code', title: 'Migration research', token: 'must-not-leak', native_id: 'must-not-leak', workspace: '/private/must-not-leak' };
  const snapshot = { node_id: 'host-b', revision: 1, published_at: new Date(ctx.time).toISOString(), sessions: [remote] };
  assert.equal(ctx.store.applySnapshot('host-b', snapshot).applied, true);
  let matches = ctx.store.listSessions({ query: 'migration' });
  assert.equal(matches.sessions.length, 2);
  assert.equal(matches.sessions.some(record => record.address === local.address), true);
  const advertised = matches.sessions.find(record => record.node_id === 'host-b');
  assert.equal(advertised.client_kind, 'claude-code');
  for (const key of ['token', 'native_id', 'workspace']) assert.equal(key in advertised, false);
  assert.throws(() => ctx.store.applySnapshot('host-b', { ...snapshot, revision: 2, sessions: [{ ...remote, address: 'host-c/researcher' }] }), { code: 'INVALID_SNAPSHOT' });
  assert.throws(() => ctx.store.applySnapshot('host-b', { ...snapshot, revision: 2, sessions: [{ ...remote, coordinator_role: 'subagent' }] }), { code: 'INVALID_SNAPSHOT' });
  ctx.advance(121000);
  assert.equal(ctx.store.applySnapshot('host-b', { ...snapshot, published_at: new Date(ctx.time).toISOString() }).applied, false);
  matches = ctx.store.listSessions({ peer: 'host-b' });
  assert.equal(matches.sessions[0].directory_fresh, false);
  assert.equal(matches.sessions[0].presence, 'stale');
  ctx.restart();
  assert.equal(ctx.store.listSessions({ peer: 'host-b' }).sessions[0].title, 'Migration research');
  assert.equal(ctx.store.applySnapshot('host-b', { ...snapshot, revision: 2, sessions: [] }).applied, true);
  assert.equal(ctx.store.listSessions({ peer: 'host-b' }).sessions.length, 0);
});

test('outbox retries persist scheduling and remote receipts reconcile to acknowledged', t => {
  const ctx = setup(t), sender = session(ctx.store);
  const e = envelope(ctx, sender.address, 'host-b/researcher');
  ctx.store.putMessage({ direction: 'outbox', envelope: e });
  assert.equal(ctx.store.dueOutbox()[0].id, e.id);
  ctx.store.setDeliveryResult(e.id, { status: 'retry', error: { code: 'UNAVAILABLE', message: 'Peer offline', retryable: true } });
  assert.equal(ctx.store.dueOutbox().length, 0);
  ctx.advance(1000); ctx.restart();
  assert.equal(ctx.store.dueOutbox()[0].attempts, 1);
  ctx.store.setDeliveryResult(e.id, { status: 'persisted_remote' });
  ctx.advance(30000);
  assert.equal(ctx.store.dueOutbox()[0].status, 'persisted_remote');
  ctx.store.setDeliveryResult(e.id, { status: 'acknowledged' });
  assert.equal(ctx.store.dueOutbox().length, 0);
  assert.equal(ctx.store.messageStatus(sender.session_id, e.id).status, 'acknowledged');
});


test('leased work is not announced again until its lease expires; new turns recover unseen handling', t => {
  const ctx = setup(t), recipient = session(ctx.store), e = inbox(ctx, recipient);
  const leased = ctx.store.receive(recipient.session_id, { leaseSeconds: 1 }).messages[0];
  ctx.store.touchSession(recipient.session_id, 'UserPromptSubmit');
  assert.equal(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop' }).message_ids.length, 0);
  ctx.advance(1001); ctx.store.maintenance();
  assert.deepEqual(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop' }).message_ids, [e.id]);
  assert.equal(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop' }).message_ids.length, 0);
  assert.throws(() => ctx.store.ack(recipient.session_id, e.id, leased.delivery_token), { code: 'INVALID_DELIVERY_TOKEN' });
  ctx.store.touchSession(recipient.session_id, 'SessionStart');
  assert.deepEqual(ctx.store.pendingNotice(recipient.session_id, { event: 'Stop' }).message_ids, [e.id]);
});

test('restart reclaims abandoned transfer reservations, staging and orphan blobs without losing committed files', t => {
  const ctx = setup(t), recipient = session(ctx.store);
  const kept = stage(ctx.store, 'keep'), e = envelope(ctx, 'host-b/researcher', recipient.address, [kept.descriptor]);
  ctx.store.putMessage({ direction: 'inbox', envelope: e, stagedAttachments: [kept.staged] });
  ctx.store.reserveBytes(recipient.session_id, 12);
  stage(ctx.store, 'abandoned');
  writeFileSync(join(ctx.store.blobDir, sha256('orphan')), 'orphan');
  ctx.restart();
  assert.equal(ctx.store.stats().reserved_bytes, 0);
  assert.equal(ctx.store.stats().blob_bytes, 4);
  assert.equal(readdirSync(ctx.store.stagingDir).length, 0);
  assert.equal(readFileSync(ctx.store.attachment(recipient.session_id, e.id, kept.descriptor.id).path, 'utf8'), 'keep');
});

test('receipt inquiry expires pending logical status without deleting active staging', t => {
  const ctx = setup(t), recipient = session(ctx.store), e = inbox(ctx, recipient);
  const pending = stage(ctx.store, 'active transfer');
  ctx.advance(60001);
  assert.equal(ctx.store.getReceipt('host-b', e.id).status, 'expired');
  assert.equal(readFileSync(pending.staged.path, 'utf8'), 'active transfer');
});

test('settled mail leaves the queue for compressed history with no message count cap', t => {
  const ctx = setup(t, { timing: { retentionSeconds: 60 } }), recipient = session(ctx.store);
  const text = 'Findings: the cache is warm. '.repeat(200);
  const sent = [];
  for (let i = 0; i < 25; i++) sent.push(inbox(ctx, recipient, { body: { text: `${i} ${text}` } }));
  const pending = inbox(ctx, recipient);
  while (true) {
    const messages = ctx.store.receive(recipient.session_id, { limit: 20 }).messages.filter(message => message.id !== pending.id);
    if (!messages.length) break;
    for (const message of messages) ctx.store.ack(recipient.session_id, message.id, message.delivery_token);
  }
  ctx.advance(61000);
  ctx.store.maintenance();
  const stats = ctx.store.stats();
  assert.equal('retainedMessages' in stats.limits, false);
  // The unacknowledged message expired in place; everything settled is archived.
  assert.equal(stats.history.messages, 25);
  assert.ok(stats.history.compressed_bytes < Buffer.byteLength(text) * 25 / 10, 'Archived envelopes are compressed');
  assert.throws(() => ctx.store.messageStatus(recipient.session_id, sent[0].id), { code: 'NOT_FOUND' });
  // Receipt polls and retransmissions still settle from the tombstone.
  assert.equal(ctx.store.getReceipt('host-b', sent[0].id).status, 'acknowledged');
  assert.equal(ctx.store.putMessage({ direction: 'inbox', envelope: sent[0] }).status, 'acknowledged');
  assert.equal(ctx.store.stats().history.messages, 25);
  // Retiring the remaining copy archives it once; restarts keep history.
  ctx.advance(61000);
  ctx.store.maintenance();
  ctx.restart();
  assert.equal(ctx.store.stats().messages, 0);
  assert.equal(ctx.store.stats().history.messages, 26);
});

