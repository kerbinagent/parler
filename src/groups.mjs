import { randomUUID } from 'node:crypto';
import {
  CONSOLE_OPERATOR_ID, MAX_GROUP_MEMBERS, MAX_SESSION_GROUPS, address, canonicalJson, cleanText, fail, groupAdmin, groupRoster, identifier, managedGroupId,
} from './common.mjs';

const REMOTE_ACTIONS = new Set(['invite', 'join', 'leave', 'remove', 'rename', 'nick']);
const MAX_DIRECTORY_RESULTS = 100;
const normalize = value => value.trim().toLowerCase();
const permits = (allow, sessionId) => !allow || allow.includes('*') || allow.includes(sessionId);
const isConsoleOperator = session => session.client_kind === 'human' && session.session_id === CONSOLE_OPERATOR_ID;

export class Groups {
  // consolePeer(peer) is true for pairings whose console operator may manage
  // this host's rooms (an unrestricted two-way pairing of the user's own hosts).
  constructor({ store, nodeId, requestPeer, peerFor, consolePeer = () => false, onChange = () => {} }) {
    this.consolePeer = consolePeer;
    this.store = store;
    this.db = store.db;
    this.nodeId = identifier(nodeId, 'node id');
    this.requestPeer = requestPeer;
    this.peerFor = peerFor;
    this.onChange = onChange;
    this.db.exec(`CREATE TABLE IF NOT EXISTS managed_groups (
      id TEXT PRIMARY KEY, authority TEXT NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL,
      read_at_revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS managed_groups_authority ON managed_groups(authority);
    CREATE TABLE IF NOT EXISTS managed_group_snapshots (authority TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS managed_group_aliases (
      session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      room TEXT NOT NULL REFERENCES managed_groups(id) ON DELETE CASCADE,
      alias TEXT NOT NULL, PRIMARY KEY(session,room)
    );`);
  }

  #local(session, { active = false } = {}) {
    const { nodeId, sessionId } = address(session?.address);
    if (nodeId !== this.nodeId || sessionId !== session.session_id) fail('FORBIDDEN', 'A local session is required', 403);
    if (active && (session.presence === 'closed' || session.closed)) fail('SESSION_CLOSED', 'Resume session before changing groups', 410);
  }

  #record(id, authority) {
    const row = this.db.prepare('SELECT record FROM managed_groups WHERE id=? AND authority=?').get(id, authority);
    return row ? JSON.parse(row.record) : undefined;
  }

  #hosted(id) {
    const room = this.#record(identifier(id, 'group ID'), this.nodeId);
    if (!room) fail('NOT_FOUND', 'Group not found', 404);
    return room;
  }

  #save(room, authority, readAtRevision = 0) {
    const result = groupRoster(room);
    this.db.prepare(`INSERT INTO managed_groups(id,authority,revision,record,read_at_revision) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,record=excluded.record,
        read_at_revision=max(managed_groups.read_at_revision,excluded.read_at_revision)
      WHERE managed_groups.authority=excluded.authority AND excluded.revision>=managed_groups.revision`)
      .run(result.id, authority, result.revision, JSON.stringify(result), readAtRevision);
    return result;
  }

  #checkCapacity(authority) {
    const { count } = this.db.prepare('SELECT count(*) AS count FROM managed_groups WHERE authority=?').get(authority);
    if (count >= MAX_SESSION_GROUPS) fail('GROUP_LIMIT', 'This group authority has reached its room limit', 507);
  }

  #peerRoom(peer, input, expected) {
    const room = groupRoster(input);
    if (room.version !== 1 || address(room.owner).nodeId !== peer.node_id || (expected && (room.id !== expected.id || room.owner !== expected.owner))) {
      fail('GROUP_AUTHORITY_MISMATCH', 'Group record does not belong to the expected authority', 409);
    }
    return room;
  }

  #rememberRemote(room, authority, { snapshot = false, readAtRevision = 0 } = {}) {
    if (!Number.isSafeInteger(readAtRevision) || readAtRevision < 0) fail('INVALID_INPUT', 'Invalid group directory revision');
    const previous = this.#record(room.id, authority);
    if (!previous) this.#checkCapacity(authority);
    if (previous && room.revision === previous.revision && canonicalJson(previous) !== canonicalJson(room)) {
      fail('GROUP_STATE_CONFLICT', 'Group authority supplied conflicting room metadata', 409);
    }
    if (previous && room.revision < previous.revision) {
      if (snapshot) return previous;
      fail('GROUP_STATE_STALE', 'Group authority supplied an older revision', 503, true);
    }
    return this.#save(room, authority, readAtRevision);
  }

  #visible(session) {
    this.#local(session);
    const rows = this.db.prepare(`SELECT g.authority,g.record,a.alias FROM managed_groups g
      LEFT JOIN managed_group_aliases a ON a.room=g.id AND a.session=?
      WHERE json_extract(g.record,'$.open')=1
         OR g.authority=?
         OR EXISTS (SELECT 1 FROM json_each(g.record,'$.members') WHERE value=?)`)
      .all(session.session_id, isConsoleOperator(session) ? this.nodeId : '', session.address);
    const visible = [];
    for (const row of rows) {
      const room = JSON.parse(row.record);
      if (row.authority !== this.nodeId) {
        const peer = this.peerFor(row.authority);
        const { sessionId } = address(room.owner);
        if (!peer?.token || !peer.endpoint || !permits(peer.allowed_sources, sessionId) || !permits(peer.allowed_destinations, session.session_id)) continue;
      }
      visible.push(this.#present(room, session, row.alias));
    }
    return [...visible, ...this.store.listGroups(session.session_id).groups.map(room => ({ ...room, membership: 'joined' }))];
  }

  #present(room, session, alias) {
    return {
      ...room, membership: room.members.includes(session.address) ? 'joined' : 'discoverable',
      ...(alias ? { local_alias: alias } : {}),
    };
  }

  list(session, query = '') {
    cleanText(query, 'group query', 512, { allowEmpty: true });
    const search = normalize(query);
    const groups = this.#visible(session).filter(room => [room.id, room.title, room.local_alias ?? ''].some(value => normalize(value).includes(search)));
    groups.sort((left, right) => Number(right.membership === 'joined') - Number(left.membership === 'joined')
      || (left.local_alias ?? left.title).localeCompare(right.local_alias ?? right.title) || left.id.localeCompare(right.id));
    return { groups: groups.slice(0, MAX_DIRECTORY_RESULTS), ...(groups.length > MAX_DIRECTORY_RESULTS ? { truncated: true } : {}) };
  }

  find(session, selector, { memberOnly = false, idOnly = false } = {}) {
    cleanText(selector, 'group name or ID', 128);
    const rooms = this.#visible(session).filter(room => !memberOnly || room.membership === 'joined');
    const selected = normalize(selector);
    const exactId = rooms.filter(room => room.id === selector);
    const byAlias = rooms.filter(room => room.local_alias && normalize(room.local_alias) === selected);
    const byTitle = rooms.filter(room => normalize(room.title) === selected);
    const matches = idOnly || exactId.length ? exactId : byAlias.length ? byAlias : byTitle;
    if (!matches.length) fail('NOT_FOUND', 'Group not found. Search the group directory or use an exact ID.', 404);
    if (matches.length !== 1) fail('AMBIGUOUS_GROUP', 'Multiple groups match. Choose one from group list or use its exact ID.', 409);
    return matches[0];
  }

  #memberAddresses(members, { names = false } = {}) {
    if (!Array.isArray(members) || members.length > MAX_GROUP_MEMBERS) fail('INVALID_INPUT', `Provide up to ${MAX_GROUP_MEMBERS} member addresses or exact session names`);
    let directory;
    return members.map(value => {
      cleanText(value, 'group member', 257);
      if (!names || /^[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,128}$/.test(value)) {
        address(value);
        return value;
      }
      const selected = normalize(value);
      directory ??= this.store.directorySessions();
      const matches = directory.filter(session => normalize(session.title) === selected || normalize(session.alias ?? '') === selected);
      if (!matches.length) fail('NOT_FOUND', 'No enrolled session matches that name. Refresh the session directory or use an exact address.', 404);
      if (matches.length !== 1) fail('AMBIGUOUS_SESSION', 'Multiple sessions match that name. Use the exact session address.', 409);
      return matches[0].address;
    });
  }

  create(session, { title, members = [], open = false } = {}) {
    this.#local(session, { active: true });
    if (typeof open !== 'boolean') fail('INVALID_INPUT', 'Group discoverability must be a boolean');
    const owner = session.address;
    const nonce = randomUUID();
    const id = managedGroupId({ owner, nonce });
    const roster = [...new Set([owner, ...this.#memberAddresses(members, { names: true })])].sort();
    this.#checkCapacity(this.nodeId);
    const room = this.#save({ version: 1, id, owner, nonce, revision: 1, title, members: roster, open, aliases: {} }, this.nodeId);
    this.onChange();
    return this.#present(room, session);
  }

  #requirePeer(room, session) {
    const { nodeId, sessionId } = address(room.owner);
    const peer = this.peerFor(nodeId);
    if (!peer?.token || !peer.endpoint) fail('PEER_NOT_PAIRED', 'The group authority must be paired with this host', 403);
    if (!permits(peer.allowed_sources, sessionId) || !permits(peer.allowed_destinations, session.session_id)) {
      fail('FORBIDDEN', 'Pairing policy does not allow access to this group authority', 403);
    }
    return peer;
  }

  // The console operator can remove members from rooms its own daemon hosts,
  // or from rooms hosted by a paired host that trusts this console.
  canRemove(room, session) {
    if (room.version !== 1 || !isConsoleOperator(session)) return false;
    const { nodeId } = address(room.owner);
    if (nodeId === this.nodeId) return true;
    const peer = this.peerFor(nodeId);
    return Boolean(peer && this.consolePeer(peer));
  }

  canJoin(room, session) {
    if (room.version !== 1 || room.members.includes(session.address) || room.members.length >= MAX_GROUP_MEMBERS) return false;
    const { nodeId, sessionId } = address(room.owner);
    if (nodeId === this.nodeId) return room.open || isConsoleOperator(session);
    const peer = this.peerFor(nodeId);
    return Boolean(room.open && peer?.token && peer.endpoint && permits(peer.allowed_sources, sessionId)
      && permits(peer.allowed_destinations, session.session_id));
  }

  async current(input, session) {
    this.#local(session);
    const room = groupRoster(input);
    if (room.version !== 1) return room;
    const { nodeId } = address(room.owner);
    let latest;
    if (nodeId === this.nodeId) latest = this.#hosted(room.id);
    else {
      const peer = this.#requirePeer(room, session);
      const value = await this.requestPeer(peer, {
        nodeId: this.nodeId, path: `/v0/groups/${room.id}?actor=${encodeURIComponent(session.address)}`, timeoutMs: 3000,
      });
      latest = this.#peerRoom(peer, value, room);
      this.#rememberRemote(latest, nodeId, { readAtRevision: value.directory_revision });
    }
    if (!latest.members.includes(session.address)) fail('FORBIDDEN', 'Join the group before using it', 403);
    return latest;
  }

  #applyChange(room, actor, action, input, { allowPrivateJoin = false, manager = false } = {}) {
    const joined = room.members.includes(actor);
    if (action === 'remove') {
      if (groupAdmin(room) !== actor && !manager) fail('FORBIDDEN', 'Only the group owner or the host operator can remove members', 403);
    } else if (!joined && (action !== 'join' || (!room.open && !allowPrivateJoin))) fail('FORBIDDEN', 'Join the group before changing it', 403);
    const next = { ...room };
    switch (action) {
      case 'join':
        next.members = [...new Set([...room.members, actor])].sort();
        break;
      case 'invite':
        if (groupAdmin(room) !== actor) fail('FORBIDDEN', 'Only the group owner can invite members', 403);
        next.members = [...new Set([...room.members, ...this.#memberAddresses(input.members)])].sort();
        break;
      case 'leave':
        if (groupAdmin(room) === actor) fail('FORBIDDEN', 'The group owner remains a member until ownership moves to someone else', 403);
        next.members = room.members.filter(member => member !== actor);
        next.aliases = { ...room.aliases };
        delete next.aliases[actor];
        break;
      case 'remove': {
        const member = input.member;
        address(member);
        if (!room.members.includes(member)) fail('NOT_FOUND', 'That session is not a member of this group', 404);
        next.members = room.members.filter(entry => entry !== member);
        if (member === groupAdmin(room)) {
          // The room keeps its ID and authority host; only ownership moves.
          if (input.new_owner === undefined) fail('OWNER_REQUIRED', 'Choose a new owner before removing the group owner', 409);
          address(input.new_owner);
          if (!next.members.includes(input.new_owner)) fail('INVALID_INPUT', 'The new owner must be another member of the group');
          next.admin = input.new_owner;
          if (next.admin === room.owner) delete next.admin;
        } else if (input.new_owner !== undefined) fail('INVALID_INPUT', 'Only removing the group owner assigns a new owner');
        next.aliases = { ...room.aliases };
        delete next.aliases[member];
        break;
      }
      case 'rename':
        next.title = cleanText(input.title, 'group title', 80);
        break;
      case 'nick': {
        const nickname = cleanText(input.alias, 'group nickname', 80, { allowEmpty: true }).trim();
        next.aliases = { ...room.aliases };
        if (nickname) next.aliases[actor] = nickname;
        else delete next.aliases[actor];
        break;
      }
      default: fail('INVALID_INPUT', 'Unknown group action');
    }
    if (canonicalJson(next) === canonicalJson(room)) return room;
    next.revision += 1;
    const updated = this.#save(next, this.nodeId);
    this.onChange();
    return updated;
  }

  async operate(session, selector, action, input = {}, options) {
    this.#local(session, { active: true });
    const room = this.find(session, selector, options);
    if (action === 'forget' && room.version !== 1) return this.store.forgetGroup(session.session_id, room.id);
    if (room.version !== 1) fail('IMMUTABLE_GROUP', 'This legacy group has a fixed title and roster', 409);
    if (action === 'alias') {
      if (room.membership !== 'joined') fail('FORBIDDEN', 'Join the group before giving it a personal alias', 403);
      const alias = cleanText(input.alias, 'personal group alias', 80, { allowEmpty: true }).trim();
      if (alias) this.db.prepare(`INSERT INTO managed_group_aliases(session,room,alias) VALUES (?,?,?)
        ON CONFLICT(session,room) DO UPDATE SET alias=excluded.alias`).run(session.session_id, room.id, alias);
      else this.db.prepare('DELETE FROM managed_group_aliases WHERE session=? AND room=?').run(session.session_id, room.id);
      return this.#present(groupRoster(room), session, alias);
    }
    if (!REMOTE_ACTIONS.has(action)) fail('INVALID_INPUT', 'Unknown group action');
    const payload = { actor: session.address };
    if (action === 'invite') payload.members = this.#memberAddresses(input.members, { names: true });
    if (action === 'rename') payload.title = cleanText(input.title, 'group title', 80);
    if (action === 'nick') payload.alias = cleanText(input.alias, 'group nickname', 80, { allowEmpty: true });
    if (action === 'remove') {
      if (!this.canRemove(room, session) && groupAdmin(room) !== session.address) fail('FORBIDDEN', 'Only the group owner or the host operator can remove members', 403);
      payload.member = this.#memberAddresses([input.member], { names: true })[0];
      if (input.new_owner !== undefined) payload.new_owner = this.#memberAddresses([input.new_owner], { names: true })[0];
    }
    const { nodeId } = address(room.owner);
    let updated;
    if (nodeId === this.nodeId) {
      updated = this.#applyChange(this.#hosted(room.id), session.address, action, payload,
        { allowPrivateJoin: isConsoleOperator(session), manager: isConsoleOperator(session) });
    } else {
      const peer = this.#requirePeer(room, session);
      const response = await this.requestPeer(peer, {
        nodeId: this.nodeId, method: 'POST', path: `/v0/groups/${room.id}/${action}`, body: payload, timeoutMs: 3000,
      });
      updated = this.#rememberRemote(this.#peerRoom(peer, response, room), nodeId, { readAtRevision: response.directory_revision });
    }
    if (!updated.members.includes(session.address)) this.db.prepare('DELETE FROM managed_group_aliases WHERE session=? AND room=?').run(session.session_id, room.id);
    return this.#present(updated, session, updated.members.includes(session.address) ? room.local_alias : undefined);
  }

  // Console removal. A paired authority's private room may be known here only
  // from its console directory, so the caller passes the roster it displayed;
  // the authority applies the change against its own current record.
  async removeMember(session, input, member, newOwner) {
    this.#local(session, { active: true });
    const room = groupRoster(input);
    if (!this.canRemove(room, session)) fail('FORBIDDEN', 'This console cannot manage members of that group', 403);
    const payload = { actor: session.address, member: this.#memberAddresses([member])[0] };
    if (newOwner !== undefined) payload.new_owner = this.#memberAddresses([newOwner])[0];
    const { nodeId } = address(room.owner);
    if (nodeId === this.nodeId) return this.#applyChange(this.#hosted(room.id), session.address, 'remove', payload, { manager: true });
    const peer = this.#requirePeer(room, session);
    const response = await this.requestPeer(peer, {
      nodeId: this.nodeId, method: 'POST', path: `/v0/groups/${room.id}/remove`, body: payload, timeoutMs: 3000,
    });
    const updated = this.#peerRoom(peer, response, room);
    if (this.#record(room.id, nodeId)) this.#rememberRemote(updated, nodeId, { readAtRevision: response.directory_revision });
    return updated;
  }

  #peerActor(peer, id, actor) {
    const { nodeId, sessionId } = address(actor);
    if (nodeId !== peer.node_id || !permits(peer.allowed_sources, sessionId)) fail('FORBIDDEN', 'Peer does not own an allowed group actor', 403);
    const room = this.#hosted(id);
    if (!permits(peer.allowed_destinations, address(room.owner).sessionId)) fail('FORBIDDEN', 'Peer may not address this group authority', 403);
    return room;
  }

  #peerResult(room) {
    const { value } = this.db.prepare("SELECT value FROM meta WHERE key='revision'").get();
    return { ...room, directory_revision: Number(value) };
  }

  readPeer(peer, id, actor) {
    const room = this.#peerActor(peer, id, actor);
    if (!room.open && !room.members.includes(actor)) fail('NOT_FOUND', 'Group not found', 404);
    return this.#peerResult(room);
  }

  changePeer(peer, id, action, input) {
    if (!REMOTE_ACTIONS.has(action)) fail('INVALID_INPUT', 'Unknown group action');
    const room = this.#peerActor(peer, id, input.actor);
    const manager = action === 'remove' && address(input.actor).sessionId === CONSOLE_OPERATOR_ID && this.consolePeer(peer);
    return this.#peerResult(this.#applyChange(room, input.actor, action, input, { manager }));
  }

  advertisements(peer) {
    return this.db.prepare('SELECT record FROM managed_groups WHERE authority=? ORDER BY id').all(this.nodeId)
      .map(row => JSON.parse(row.record)).filter(room => {
        if (!permits(peer.allowed_destinations, address(room.owner).sessionId)) return false;
        if (room.open && (!peer.allowed_sources || peer.allowed_sources.length > 0)) return true;
        return room.members.some(member => {
          const { nodeId, sessionId } = address(member);
          return nodeId === peer.node_id && permits(peer.allowed_sources, sessionId);
        });
      });
  }

  applyAdvertisements(peer, revision, records) {
    if (records === undefined) return { applied: false };
    const authority = identifier(peer.node_id, 'peer node id');
    if (authority === this.nodeId || !Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(records) || records.length > MAX_SESSION_GROUPS) {
      fail('INVALID_SNAPSHOT', 'Invalid group advertisements');
    }
    const previous = this.db.prepare('SELECT revision FROM managed_group_snapshots WHERE authority=?').get(authority);
    if (previous && revision <= previous.revision) return { applied: false };
    const rooms = new Map();
    for (const value of records) {
      const room = this.#peerRoom(peer, value);
      if (rooms.has(room.id)) fail('INVALID_SNAPSHOT', 'Duplicate group advertisement');
      rooms.set(room.id, room);
    }
    return this.store.transaction(() => {
      for (const { id, read_at_revision: readAtRevision } of this.db.prepare('SELECT id,read_at_revision FROM managed_groups WHERE authority=?').all(authority)) {
        const room = rooms.get(id);
        // A complete snapshot can have been generated before a newer direct read or mutation.
        if (room ? !permits(peer.allowed_sources, address(room.owner).sessionId) : revision > readAtRevision) {
          this.db.prepare('DELETE FROM managed_groups WHERE id=? AND authority=?').run(id, authority);
        }
      }
      for (const room of rooms.values()) {
        if (permits(peer.allowed_sources, address(room.owner).sessionId)) this.#rememberRemote(room, authority, { snapshot: true });
      }
      this.db.prepare(`INSERT INTO managed_group_snapshots(authority,revision) VALUES (?,?)
        ON CONFLICT(authority) DO UPDATE SET revision=excluded.revision`).run(authority, revision);
      return { applied: true };
    });
  }

  hostRooms({ hostedOnly = false } = {}) {
    const rows = this.db.prepare(`WITH rooms AS (
      SELECT g.id, g.authority, g.record, EXISTS (
        SELECT 1 FROM json_each(g.record,'$.members') m JOIN sessions s ON m.value=? || '/' || s.id
      ) AS has_local_member FROM managed_groups g
    )
    SELECT authority, record, has_local_member FROM rooms
    WHERE (? AND authority=?) OR (NOT ? AND (has_local_member OR json_extract(record,'$.open')=1)) ORDER BY id`)
      .all(this.nodeId, Number(hostedOnly), this.nodeId, Number(hostedOnly));
    const visible = [];
    for (const row of rows) {
      const room = JSON.parse(row.record);
      if (!row.has_local_member && row.authority !== this.nodeId) {
        const peer = this.peerFor(row.authority);
        if (!peer || !permits(peer.allowed_sources, address(room.owner).sessionId)) continue;
      }
      visible.push({ ...room, membership: row.has_local_member ? 'joined' : 'discoverable' });
    }
    return visible;
  }
}
