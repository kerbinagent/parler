import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { groupRoster, managedGroupId, PROTOCOL, validateEnvelope } from '../src/common.mjs';
import { Groups } from '../src/groups.mjs';
import { Store } from '../src/store.mjs';

function host(t, nodeId, { peerFor = () => undefined, requestPeer } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'parler-groups-'));
  const store = new Store({ stateDir, nodeId });
  t.after(() => { store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  let changes = 0;
  const groups = new Groups({ store, nodeId, peerFor, requestPeer, onChange: () => { changes++; } });
  const session = title => store.registerSession({ client_kind: 'codex', native_id: randomUUID(), title, workspace: stateDir });
  return { groups, session, store, get changes() { return changes; } };
}

test('managed rooms register invited sessions by name, support rename and membership changes, and preserve identity', async t => {
  const { groups, session } = host(t, 'local');
  const owner = session('Owner');
  const engineer = session('Engineer');
  const stranger = session('Stranger');
  const created = groups.create(owner, { title: 'Sprint' });
  assert.equal(created.version, 1);
  assert.equal(created.id, managedGroupId(created));
  assert.deepEqual(created.members, [owner.address]);
  assert.equal(created.membership, 'joined');
  assert.deepEqual(groups.list(engineer), { groups: [] });

  const invited = await groups.operate(owner, 'Sprint', 'invite', { members: ['engineer'] });
  assert.equal(invited.revision, 2);
  assert.equal(groups.find(engineer, 'SPRINT').membership, 'joined');
  assert.equal(groups.list(stranger).groups.length, 0);
  await assert.rejects(groups.operate(engineer, 'Sprint', 'invite', { members: ['Stranger'] }), { code: 'FORBIDDEN' });

  await groups.operate(engineer, 'Sprint', 'alias', { alias: 'My work' });
  await groups.operate(engineer, 'My work', 'nick', { alias: 'Ada' });
  const renamed = await groups.operate(engineer, 'My work', 'rename', { title: 'Build team' });
  assert.equal(renamed.id, created.id);
  assert.equal(renamed.revision, 4);
  assert.equal(groups.find(engineer, 'My work').title, 'Build team');
  assert.equal(groups.find(owner, 'Build team').aliases[engineer.address], 'Ada');
  assert.equal(groups.find(owner, 'Build team').local_alias, undefined);
  assert.equal(groups.hostRooms()[0].local_alias, undefined);
  assert.deepEqual(await groups.current(renamed, owner), groupRoster(renamed));

  await groups.operate(engineer, 'My work', 'leave');
  assert.deepEqual(groups.list(engineer), { groups: [] });
  assert.deepEqual(groups.find(owner, 'Build team').aliases, {});
  await assert.rejects(groups.current(invited, engineer), { code: 'FORBIDDEN' });
  await assert.rejects(groups.operate(owner, 'Build team', 'leave'), { code: 'FORBIDDEN' });
});

test('only unique group names and enrolled session names resolve, and legacy group lookup stays readable', async t => {
  const { groups, session, store } = host(t, 'local');
  const owner = session('Owner');
  const reader = session('Reader');
  const duplicate = session('Reader');
  assert.throws(() => groups.create(owner, { title: 'Blocked', members: ['Reader'] }), { code: 'AMBIGUOUS_SESSION' });
  const first = groups.create(owner, { title: 'Design room', open: true });
  groups.create(owner, { title: 'Design room', open: true });
  assert.equal(groups.list(reader, 'design').groups.length, 2);
  assert.throws(() => groups.find(reader, 'Design room'), { code: 'AMBIGUOUS_GROUP' });
  assert.equal(groups.find(reader, first.id).membership, 'discoverable');
  assert.throws(() => groups.find(reader, first.id, { memberOnly: true }), { code: 'NOT_FOUND' });
  await groups.operate(reader, first.id, 'join');
  assert.equal(groups.find(reader, first.id, { memberOnly: true }).membership, 'joined');

  const legacy = store.createGroup(reader.session_id, { title: 'Legacy room', members: [duplicate.address] });
  assert.equal(groups.find(reader, 'Legacy room').id, legacy.id);
  assert.deepEqual(await groups.current(legacy, reader), legacy);
  await assert.rejects(groups.operate(reader, 'Legacy room', 'rename', { title: 'New title' }), { code: 'IMMUTABLE_GROUP' });
  assert.deepEqual(await groups.operate(reader, 'Legacy room', 'forget'), { id: legacy.id, forgotten: true });
});

test('room snapshots honor pairing visibility and replicate only newer authenticated authority state', async t => {
  const toA = { node_id: 'a', token: 'paired', endpoint: 'https://127.0.0.1:10000' };
  const fromB = { node_id: 'b', token: 'paired', endpoint: 'https://127.0.0.1:10001' };
  const authority = host(t, 'a');
  const replica = host(t, 'b', {
    peerFor: node => node === 'a' ? toA : undefined,
    requestPeer: async (peer, { path, method, body }) => {
      assert.equal(peer, toA);
      const route = new URL(path, 'https://127.0.0.1');
      const [, , , id, action] = route.pathname.split('/');
      return method === 'POST' ? authority.groups.changePeer(fromB, id, action, body)
        : authority.groups.readPeer(fromB, id, route.searchParams.get('actor'));
    },
  });
  const owner = authority.session('Owner');
  const invited = replica.session('Invited');
  const guest = replica.session('Guest');
  const privateRoom = authority.groups.create(owner, { title: 'Private review', members: [invited.address] });
  const openRoom = authority.groups.create(owner, { title: 'Public review', open: true });
  assert.deepEqual(authority.groups.advertisements({ ...fromB, allowed_destinations: ['someone-else'] }), []);
  assert.deepEqual(authority.groups.advertisements({ ...fromB, allowed_sources: [guest.session_id] }).map(room => room.id), [openRoom.id]);
  const original = authority.groups.advertisements(fromB);
  replica.groups.applyAdvertisements(toA, 1, original);
  assert.equal(replica.groups.find(invited, 'Private review').membership, 'joined');
  assert.equal(replica.groups.find(guest, 'Public review').membership, 'discoverable');
  assert.throws(() => replica.groups.find(guest, 'Private review'), { code: 'NOT_FOUND' });
  assert.deepEqual(Object.fromEntries(replica.groups.hostRooms().map(room => [room.id, room.membership])), {
    [privateRoom.id]: 'joined',
    [openRoom.id]: 'discoverable',
  });
  assert.throws(() => authority.groups.readPeer(fromB, privateRoom.id, owner.address), { code: 'FORBIDDEN' });
  assert.throws(() => authority.groups.readPeer(fromB, privateRoom.id, guest.address), { code: 'NOT_FOUND' });

  const renamed = await replica.groups.operate(invited, 'Private review', 'rename', { title: 'Updated review' });
  assert.equal(renamed.revision, 2);
  replica.groups.applyAdvertisements(toA, 2, original);
  assert.equal(replica.groups.find(invited, privateRoom.id).title, 'Updated review');
  assert.equal((await replica.groups.current(privateRoom, invited)).title, 'Updated review');
  assert.equal(authority.groups.find(owner, privateRoom.id).title, 'Updated review');
  const joined = await replica.groups.operate(guest, 'Public review', 'join');
  assert.ok(joined.members.includes(guest.address));
  assert.throws(() => replica.groups.applyAdvertisements({ node_id: 'unexpected' }, 1, [openRoom]), { code: 'GROUP_AUTHORITY_MISMATCH' });
  assert.equal(replica.groups.applyAdvertisements(toA, 1, []).applied, false);
  assert.ok(replica.groups.find(invited, privateRoom.id));
  replica.groups.applyAdvertisements(toA, 3, []);
  assert.deepEqual(replica.groups.list(invited).groups, []);
});

test('managed message IDs bind the owner and envelopes require both endpoints in the roster', t => {
  const { groups, session } = host(t, 'local');
  const owner = session('Owner');
  const recipient = session('Recipient');
  const stranger = session('Stranger');
  const room = groups.create(owner, { title: 'Delivery', members: [recipient.address] });
  const time = Date.now();
  const message = {
    protocol: PROTOCOL, id: randomUUID(), conversation_id: room.id, from: owner.address, to: recipient.address,
    kind: 'message', reply_to: null, created_at: new Date(time).toISOString(), expires_at: new Date(time + 60000).toISOString(),
    body: { text: 'hello' }, group: { ...groupRoster(room), message_id: randomUUID(), reply_to: null },
  };
  assert.equal(validateEnvelope(message), message);
  assert.throws(() => validateEnvelope({ ...message, to: stranger.address }), { code: 'INVALID_INPUT' });
  assert.throws(() => groupRoster({ ...room, owner: recipient.address }), { code: 'INVALID_INPUT' });
  assert.equal(groupRoster({ ...room, title: 'Renamed', revision: 2 }).id, room.id);
});

test('an in-flight older snapshot preserves newer authenticated room reads and local aliases', async t => {
  const toA = { node_id: 'a', token: 'paired', endpoint: 'https://127.0.0.1:10000' };
  const fromB = { node_id: 'b' };
  const authority = host(t, 'a');
  const replica = host(t, 'b', {
    peerFor: () => toA,
    requestPeer: async (_peer, { path }) => {
      const route = new URL(path, 'https://127.0.0.1');
      return authority.groups.readPeer(fromB, route.pathname.split('/').at(-1), route.searchParams.get('actor'));
    },
  });
  const owner = authority.session('Owner');
  const invited = replica.session('Invited');
  const { revision } = authority.store.createSnapshot('b');
  const room = authority.groups.create(owner, { title: 'New room', members: [invited.address] });
  await replica.groups.current(room, invited);
  await replica.groups.operate(invited, room.id, 'alias', { alias: 'Handy' });
  replica.groups.applyAdvertisements(toA, revision, []);
  assert.equal(replica.groups.find(invited, 'Handy').id, room.id);
  replica.groups.applyAdvertisements(toA, revision + 1, []);
  assert.deepEqual(replica.groups.list(invited), { groups: [] });
});
