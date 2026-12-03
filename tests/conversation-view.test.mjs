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
  return { view, session, room, send, delivered, known, advance: ms => { now += ms; } };
}

function peerRequests(host) {
  return async (_peer, { path, maxResponseBytes, timeoutMs }) => {
    const target = new URL(path, 'https://127.0.0.1');
    assert.ok(timeoutMs > 0 && timeoutMs <= 3000);
    assert.ok(maxResponseBytes > 0 && maxResponseBytes < 4000000);
    if (target.pathname === '/v0/console/groups') return host.view.peerOverview();
    const roomId = /^\/v0\/console\/groups\/([a-f0-9]{64})$/.exec(target.pathname)?.[1];
    assert.ok(roomId, 'Only authority group endpoints are called');
    return host.view.peerConversation(roomId, target.searchParams.get('before') ?? undefined);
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
  assert.deepEqual(await console.view.conversation(groupConversationId(openRoom.id)), { messages: [] });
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
