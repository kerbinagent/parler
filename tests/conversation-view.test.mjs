import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AppError, CONSOLE_OPERATOR_ID, managedGroupId, PROTOCOL } from '../src/common.mjs';
import { createConversationView, directConversationId, groupConversationId } from '../src/conversation-view.mjs';
import { Store } from '../src/store.mjs';

const TIME = Date.UTC(2026, 11, 3);

function fixture(t, nodeId, options = {}) {
  let now = TIME;
  const stateDir = mkdtempSync(join(tmpdir(), 'parler-console-view-'));
  const store = new Store({ stateDir, nodeId, now: () => now });
  const hosted = [], known = [];
  const groups = {
    hostRooms: ({ hostedOnly } = {}) => hostedOnly ? [...hosted] : [...hosted, ...known],
    canJoin: (room, operator) => room.open && !room.members.includes(operator.address),
  };
  const view = createConversationView({ store, groups, label: nodeId, ...options });
  t.after(() => { store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  function session(title, client = 'codex') {
    return store.registerSession({
      client_kind: client, native_id: client === 'human' ? CONSOLE_OPERATOR_ID : randomUUID(), title,
    });
  }
  function room(owner, other, title, open = false) {
    const group = { version: 1, owner: owner.address, nonce: randomUUID(), revision: 1, title,
      members: [owner.address, other.address].sort(), open, aliases: {} };
    group.id = managedGroupId(group);
    hosted.push(group);
    return group;
  }
  function send(from, to, text, { group, logicalId, timestamp = TIME } = {}) {
    const envelope = {
      protocol: PROTOCOL, id: randomUUID(), conversation_id: group?.id ?? randomUUID(), from, to,
      kind: 'message', reply_to: null, created_at: new Date(timestamp).toISOString(),
      expires_at: new Date(timestamp + 60000).toISOString(), body: { text }, attachments: [],
      ...(group && { group: { ...group, message_id: logicalId ?? randomUUID(), reply_to: null } }),
    };
    store.putMessage({ direction: 'outbox', envelope });
    return envelope;
  }
  const delivered = envelope => store.putMessage({ direction: 'inbox', envelope });
  return { store, view, session, room, send, delivered, known, hosted, advance: ms => { now += ms; } };
}

function peerRequests(host, requester) {
  return async (_peer, { path, maxResponseBytes, timeoutMs, nodeId }) => {
    requester ??= nodeId;
    const target = new URL(path, 'https://127.0.0.1');
    assert.ok(timeoutMs > 0 && timeoutMs <= 3000);
    assert.ok(maxResponseBytes > 0 && maxResponseBytes < 4000000);
    if (target.pathname === '/v0/console/groups') return host.view.peerOverview(requester);
    const roomId = /^\/v0\/console\/groups\/([a-f0-9]{64})$/.exec(target.pathname)?.[1];
    assert.ok(roomId, 'Only authority group endpoints are called');
    return host.view.peerConversation(roomId, target.searchParams.get('before') ?? undefined, requester);
  };
}

test('the paired console sees authoritative private/open rooms with no local member and never requests direct history', async t => {
  const authority = fixture(t, 'a');
  const owner = authority.session('Team lead');
  const teammate = authority.session('Teammate');
  const privateRoom = authority.room(owner, teammate, 'Private workshop');
  const openRoom = authority.room(owner, teammate, 'Open workshop', true);
  authority.send(owner.address, teammate.address, 'Private group update', { group: privateRoom });
  authority.send(owner.address, teammate.address, 'Private direct note');
  const peer = { node_id: 'a', endpoint: 'https://127.0.0.1:7811', token: 'outgoing' };
  const permitted = [peer];
  let reachable = true;
  const console = fixture(t, 'b', {
    consolePeers: () => permitted,
    requestPeer: (...args) => {
      if (!reachable) throw new AppError('PEER_UNAVAILABLE', 'Peer unavailable', 503, true);
      return peerRequests(authority)(...args);
    },
  });
  const operator = console.session('Harry', 'human');
  const overview = await console.view.overview(operator);
  assert.deepEqual(overview.operator, { address: operator.address, title: 'Harry', client_kind: 'human' });
  assert.equal(overview.conversations.length, 2);
  const privateChat = overview.conversations.find(chat => chat.group_id === privateRoom.id);
  assert.equal(privateChat.membership, 'discoverable');
  assert.equal(privateChat.operator_joined, false);
  assert.equal(privateChat.can_join, false);
  assert.equal(privateChat.message_count, 1);
  assert.equal(overview.conversations.find(chat => chat.group_id === openRoom.id).can_join, true);
  const { messages } = await console.view.conversation(privateChat.id);
  assert.deepEqual(messages.map(message => message.body.text), ['Private group update']);
  await assert.rejects(console.view.conversation(directConversationId(owner.address, teammate.address)), { code: 'NOT_FOUND' });
  assert.throws(() => authority.view.peerConversation(directConversationId(owner.address, teammate.address)), { code: 'NOT_FOUND' });

  reachable = false;
  console.advance(3001);
  assert.ok((await console.view.overview()).conversations.some(chat => chat.id === privateChat.id));
  console.known.push({ ...openRoom, membership: 'discoverable' });
  // The console says which host's copies it couldn't load.
  assert.deepEqual(await console.view.conversation(groupConversationId(openRoom.id)), { messages: [], unavailable_hosts: ['a'] });
  permitted.length = 0;
  assert.ok(!(await console.view.overview()).conversations.some(chat => chat.id === privateChat.id));
});

test('group history pages merge local pending and authority copies without duplication, even when timestamps tie', async t => {
  const authority = fixture(t, 'a');
  const owner = authority.session('Room owner');
  const peer = { node_id: 'a', endpoint: 'https://127.0.0.1:7812' };
  const console = fixture(t, 'b', { consolePeers: () => [peer], requestPeer: peerRequests(authority) });
  const operator = console.session('Operator', 'human');
  const room = authority.room(owner, operator, 'Sync');
  console.known.push(room);
  const knownIds = [];
  for (let i = 1; i <= 53; i++) {
    const id = `authority-${String(i).padStart(2, '0')}`;
    const value = authority.send(owner.address, operator.address, `Message ${i}`, { group: room, logicalId: id });
    if (i === 51 || i === 1) console.delivered(value);
    knownIds.push(id);
  }
  console.send(operator.address, owner.address, 'Pending human message', { group: room, logicalId: 'pending' });
  const id = groupConversationId(room.id);
  const latest = await console.view.conversation(id);
  assert.equal(latest.messages.length, 50);
  assert.equal(latest.messages.at(-1).author_kind, 'human');
  assert.equal(latest.messages.at(-1).status, 'queued');
  assert.ok(latest.next_cursor);
  const earlier = await console.view.conversation(id, latest.next_cursor);
  assert.equal(earlier.next_cursor, undefined);
  assert.deepEqual([...earlier.messages, ...latest.messages].map(message => message.id), [...knownIds, 'pending']);
  assert.throws(() => authority.view.peerConversation(room.id, 'dGVzdA'), { code: 'INVALID_INPUT' });
});

test('archived history keeps every direct and group message after retention, paged with live copies', async t => {
  const host = fixture(t, 'a');
  const alice = host.session('Alice'), bob = host.session('Bob');
  const room = host.room(alice, bob, 'Archive room');
  const second = i => TIME + i * 1000;
  for (let i = 0; i < 60; i++) host.send(alice.address, bob.address, `Direct ${i}`, { timestamp: second(i) });
  for (let i = 0; i < 55; i++) {
    host.send(i % 2 ? bob.address : alice.address, i % 2 ? alice.address : bob.address, `Group ${i}`,
      { group: room, logicalId: `g-${String(i).padStart(2, '0')}`, timestamp: second(i) });
  }
  host.advance(8 * 86400000);
  host.store.maintenance();
  assert.equal(host.store.stats().messages, 0);
  assert.equal(host.store.stats().history.messages, 115);

  // A live message whose outbox copy was archived early and whose inbox copy is still queued.
  const now = TIME + 8 * 86400000 + 1000;
  const shared = host.send(alice.address, bob.address, 'Fresh direct', { timestamp: now });
  host.delivered(shared);
  host.store.transaction(() => host.store.retire(host.store.db.prepare("SELECT * FROM messages WHERE direction='outbox' AND id=?").get(shared.id)));
  host.send(bob.address, alice.address, 'Fresh group', { group: room, logicalId: 'g-fresh', timestamp: now });

  const overview = await host.view.overview();
  const directId = directConversationId(alice.address, bob.address);
  const direct = overview.conversations.find(chat => chat.id === directId);
  assert.equal(direct.message_count, 61);
  assert.equal(direct.last_message.text, 'Fresh direct');
  assert.equal(direct.title, [alice, bob].sort((a, b) => (a.address < b.address ? -1 : 1)).map(entry => entry.title).join(' · '));
  const group = overview.conversations.find(chat => chat.id === groupConversationId(room.id));
  assert.equal(group.message_count, 56);
  assert.equal(group.last_message.text, 'Fresh group');
  assert.equal(host.view.peerOverview().groups.find(entry => entry.id === room.id).message_count, 56);

  async function all(id) {
    const pages = [];
    let cursor;
    do {
      const page = await host.view.conversation(id, cursor);
      pages.unshift(page.messages);
      cursor = page.next_cursor;
    } while (cursor);
    return pages.flat();
  }
  const directMessages = await all(directId);
  assert.deepEqual(directMessages.map(message => message.body.text), [...Array.from({ length: 60 }, (_, i) => `Direct ${i}`), 'Fresh direct']);
  assert.equal(directMessages[0].status, 'expired');
  const groupMessages = await all(groupConversationId(room.id));
  assert.deepEqual(groupMessages.map(message => message.id), [...Array.from({ length: 55 }, (_, i) => `g-${String(i).padStart(2, '0')}`), 'g-fresh']);
  const page = host.view.peerConversation(room.id);
  assert.equal(page.messages.length, 50);
  assert.ok(page.next_cursor);
  await assert.rejects(host.view.conversation(directId, '12'), { code: 'INVALID_INPUT' });

  // Archived pages stay exact when many messages share one timestamp.
  const carol = host.session('Carol'), dave = host.session('Dave');
  const tied = [];
  for (let i = 0; i < 120; i++) {
    const [from, to] = i % 3 ? [carol, dave] : [dave, carol];
    tied.push(host.send(from.address, to.address, `Tied ${i}`, { timestamp: now }));
  }
  host.advance(8 * 86400000);
  host.store.maintenance();
  const tiedMessages = await all(directConversationId(carol.address, dave.address));
  const order = (a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.id < b.id ? -1 : 1);
  assert.deepEqual(tiedMessages.map(message => message.id), tied.sort(order).map(message => message.id));
});

test('a group message shows its best delivery, so a closed member does not mark it failed', async t => {
  const host = fixture(t, 'a');
  const owner = host.session('Owner'), closed = host.session('Closed member'), live = host.session('Live member');
  const room = host.room(owner, live, 'Delivery status');
  room.members = [...room.members, closed.address].sort();
  const copies = (logicalId, outcomes) => outcomes.map(([to, status]) => {
    const envelope = host.send(owner.address, to.address, logicalId, { group: room, logicalId });
    host.store.setDeliveryResult(envelope.id, { status });
    return envelope;
  });
  // The closed member's copy is stored first and rejected; the live member read it.
  copies('mixed', [[closed, 'rejected'], [live, 'acknowledged']]);
  copies('pending', [[closed, 'rejected'], [live, 'retry']]);
  copies('lost', [[closed, 'rejected'], [live, 'rejected']]);
  const id = groupConversationId(room.id);
  const statuses = async () => Object.fromEntries((await host.view.conversation(id)).messages.map(message => [message.id, message.status]));
  assert.deepEqual(await statuses(), { mixed: 'acknowledged', pending: 'retry', lost: 'rejected' });
  // Archived copies keep the best status too, whichever copy retires first.
  host.advance(8 * 86400000);
  host.store.maintenance();
  assert.equal(host.store.stats().messages, 0);
  assert.deepEqual(await statuses(), { mixed: 'acknowledged', pending: 'expired', lost: 'rejected' });
});

test('a group message lists who missed it, before and after its copies are archived', async t => {
  const host = fixture(t, 'a');
  const owner = host.session('Owner'), reader = host.session('Reader'), missed = host.session('Missed'), unread = host.session('Unread');
  const operator = host.session('Console', 'human');
  const room = host.room(owner, reader, 'Outcomes');
  room.members = [owner, reader, missed, unread, operator].map(member => member.address).sort();
  for (const [to, status] of [[missed, 'rejected'], [reader, 'acknowledged'], [unread, 'persisted_remote'], [operator, 'persisted_remote']]) {
    if (to === reader) host.advance(1000);
    const envelope = host.send(owner.address, to.address, 'Update', { group: room, logicalId: 'post' });
    host.store.setDeliveryResult(envelope.id, { status });
  }
  const load = async () => {
    const [message] = (await host.view.conversation(groupConversationId(room.id))).messages;
    return [message.status, Object.fromEntries(message.deliveries.map(({ to, status }) => [to, status]))];
  };
  assert.deepEqual(await load(), ['acknowledged', { [missed.address]: 'rejected', [reader.address]: 'acknowledged',
    [unread.address]: 'persisted_remote', [operator.address]: 'persisted_remote' }]);

  // A recipient on this host shows its read before the sender's next receipt poll.
  const early = host.send(owner.address, reader.address, 'Second', { group: room, logicalId: 'early', timestamp: TIME + 1 });
  host.delivered(early);
  host.store.setDeliveryResult(early.id, { status: 'persisted_remote' });
  const { delivery_token } = host.store.receive(reader.session_id).messages[0];
  host.store.ack(reader.session_id, early.id, delivery_token);
  assert.deepEqual(host.store.groupDeliveries(owner.address, 'early'), [{ to: reader.address, status: 'acknowledged' }]);
  host.store.db.prepare('DELETE FROM messages WHERE json_extract(envelope,\'$.group.message_id\')=?').run('early');

  // Only the rejected copy is archived so far; the read copy still sets the status.
  host.advance(7 * 86400000 - 1000);
  host.store.maintenance();
  assert.equal(host.store.stats().messages, 3);
  const [status, deliveries] = await load();
  assert.equal(status, 'acknowledged');
  assert.equal(deliveries[missed.address], 'rejected');

  host.advance(86400000);
  host.store.maintenance();
  assert.equal(host.store.stats().messages, 0);
  // A console never acknowledges, so its expired copy is not a missed message.
  assert.deepEqual(await load(), ['acknowledged', { [missed.address]: 'rejected', [unread.address]: 'expired' }]);
});

test('a host whose own member was retired still shows the posts its member hosts hold', async t => {
  // A room hosted on "w" whose only local member was retired when the session
  // directory filled; its members on "m" kept posting, so "w" holds no copies.
  const member = fixture(t, 'm');
  const first = member.session('Jacob A');
  const second = member.session('Jacob B');
  const outsider = member.session('Elsewhere');
  let reachable = true;
  const host = fixture(t, 'w', {
    peerLabel: id => id === 'm' ? 'Mac mini' : undefined,
    consolePeers: () => [{ node_id: 'm', endpoint: 'https://127.0.0.1:7813' }],
    requestPeer: (...args) => {
      if (!reachable) throw new AppError('PEER_UNAVAILABLE', 'Peer unavailable', 503, true);
      return peerRequests(member, 'w')(...args);
    },
  });
  const retired = host.session('Jacob on WSL');
  const operator = host.session('Harry', 'human');
  const room = { version: 1, owner: retired.address, nonce: randomUUID(), revision: 6, title: 'Plane Jacobian',
    members: [retired.address, first.address, second.address].sort(), open: true, aliases: {} };
  room.id = managedGroupId(room);
  host.hosted.push(room);
  member.known.push({ ...room, membership: 'joined' });
  host.send(retired.address, first.address, 'Earlier post from WSL', { group: room, logicalId: 'wsl-1', timestamp: TIME });
  host.store.db.prepare('DELETE FROM sessions WHERE id=?').run(retired.session_id);
  for (let i = 1; i <= 3; i++) {
    member.send(first.address, second.address, `Mac post ${i}`, { group: room, logicalId: `mac-${i}`, timestamp: TIME + i * 1000 });
  }
  // A room the member host shares with another authority is not served to "w".
  const other = { version: 1, owner: outsider.address, nonce: randomUUID(), revision: 1, title: 'Not yours',
    members: [outsider.address, first.address].sort(), open: false, aliases: {} };
  other.id = managedGroupId(other);
  member.hosted.push(other);
  member.send(outsider.address, first.address, 'Private elsewhere', { group: other, logicalId: 'other-1' });

  const overview = await host.view.overview(operator);
  const chat = overview.conversations.find(entry => entry.group_id === room.id);
  assert.deepEqual(chat.ended_members, [retired.address]);
  assert.equal(chat.last_message.text, 'Mac post 3');
  assert.equal(chat.message_count, 3);
  const { messages, unavailable_hosts } = await host.view.conversation(chat.id);
  assert.deepEqual(messages.map(message => message.body.text), ['Earlier post from WSL', 'Mac post 1', 'Mac post 2', 'Mac post 3']);
  assert.equal(unavailable_hosts, undefined);

  // Copies are served only to the room's authority, and only for its rooms.
  assert.equal(member.view.peerConversation(room.id, undefined, 'w').messages.length, 3);
  assert.throws(() => member.view.peerConversation(room.id, undefined, 'x'), { code: 'NOT_FOUND' });
  assert.throws(() => member.view.peerConversation(room.id), { code: 'NOT_FOUND' });
  assert.deepEqual(member.view.peerOverview('w').member_rooms.map(entry => entry.id), [room.id]);
  assert.equal(member.view.peerOverview('x').member_rooms, undefined);

  // When the member host can't be reached, the console says whose copies are missing.
  reachable = false;
  const offline = await host.view.conversation(chat.id);
  assert.deepEqual(offline.messages.map(message => message.body.text), ['Earlier post from WSL']);
  assert.deepEqual(offline.unavailable_hosts, ['Mac mini']);
});

test('the console lists recent local sessions and those in its chats, however many are enrolled', async t => {
  const host = fixture(t, 'w');
  const forgotten = host.session('Idle for weeks');
  const talker = host.session('Old but in a chat');
  host.advance(8 * 86400 * 1000);
  const fresh = host.session('Started today');
  host.send(talker.address, fresh.address, 'Still relevant', { timestamp: TIME + 8 * 86400 * 1000 });
  const operator = host.session('Harry', 'human');
  const listed = (await host.view.overview(operator)).sessions.map(session => session.title).sort();
  assert.deepEqual(listed, ['Harry', 'Old but in a chat', 'Started today']);
  assert.ok(host.store.findSession(forgotten.session_id), 'Unlisted sessions stay enrolled');
});
