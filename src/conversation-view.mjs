import {
  address, CONSOLE_OPERATOR_ID, fail, filename, groupAdmin, groupRoster, identifier, LIMITS, MAX_GROUP_RECORD_BYTES, MAX_SESSION_GROUPS, messageMentions,
} from './common.mjs';
import { ARCHIVED_SQL, bestStatus, bestStatusSql, directConversationId, groupConversationId } from './history.mjs';

export { directConversationId, groupConversationId };

const PAGE_SIZE = 50;
const DIRECTORY_REFRESH_MS = 3000;
const DIRECTORY_CACHE_MS = 120000;
const PEER_TIMEOUT_MS = 2500;
const MAX_SIMULTANEOUS_DIRECTORIES = 8;
const DIRECTORY_BYTES = MAX_SESSION_GROUPS * (MAX_GROUP_RECORD_BYTES + 4096) + 1024;
const HISTORY_BYTES = PAGE_SIZE * (LIMITS.envelopeBytes + 1024) + 1024;
const ROOM_ID = /^[a-f0-9]{64}$/;
const MESSAGE_KINDS = new Set(['message', 'request', 'progress', 'result', 'error']);
const MESSAGE_STATES = new Set(['queued', 'retry', 'persisted_remote', 'acknowledged', 'rejected', 'expired']);

function humanAuthor(from) {
  return from.split('/').at(-1) === CONSOLE_OPERATOR_ID ? { author_kind: 'human' } : {};
}

function messagePreview(text, from, createdAt) {
  return { text, from, created_at: createdAt, ...humanAuthor(from) };
}

function messageView({ id, from, to, created_at, kind, status, body, attachments = [] }) {
  let mentions;
  try { mentions = messageMentions(body); } catch { /* Older senders can use arbitrary body metadata. */ }
  return {
    id, from, to, created_at, kind, ...(status && { status }), ...humanAuthor(from),
    body: { text: body.text, ...(mentions?.length && { mentions }) },
    attachments: attachments.map(attachment => ({
      filename: attachment.filename, size_bytes: attachment.size_bytes,
      ...(typeof attachment.sha256 === 'string' && ROOM_ID.test(attachment.sha256) && { sha256: attachment.sha256 }),
      ...(typeof attachment.media_type === 'string' && attachment.media_type.length <= 128 && { media_type: attachment.media_type }),
    })),
  };
}

function keyFor(createdAt, from, id) { return [Date.parse(createdAt), from, id]; }
function compareKeys(a, b) {
  return a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);
}

function pageCursor(raw) {
  if (raw === undefined) return;
  if (typeof raw !== 'string' || !/^g1-[A-Za-z0-9_-]{1,600}$/.test(raw)) fail('INVALID_INPUT', 'Invalid conversation cursor');
  try {
    const value = JSON.parse(Buffer.from(raw.slice(3), 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 3 || !Number.isSafeInteger(value[0])) throw new Error();
    address(value[1]);
    identifier(value[2], 'message ID');
    return value;
  } catch {
    fail('INVALID_INPUT', 'Invalid conversation cursor');
  }
}

function formatPage(entries, hasOlder) {
  const page = entries.slice(0, PAGE_SIZE);
  const oldest = page.at(-1);
  return {
    messages: page.map(entry => entry.message).reverse(),
    ...(oldest && hasOlder && { next_cursor: 'g1-' + Buffer.from(JSON.stringify(oldest.key)).toString('base64url') }),
  };
}

function validatePreview(value) {
  if (value == null) return null;
  address(value.from);
  if (typeof value.text !== 'string' || [...value.text].length > 200
      || typeof value.created_at !== 'string' || !Number.isFinite(Date.parse(value.created_at))) {
    fail('INVALID_RESPONSE', 'Peer returned an invalid room preview', 502);
  }
  return messagePreview(value.text, value.from, new Date(value.created_at).toISOString());
}

function validateHistoryMessage(value) {
  identifier(value?.id, 'message ID');
  address(value.from);
  address(value.to);
  if (typeof value.created_at !== 'string' || !Number.isFinite(Date.parse(value.created_at)) || !MESSAGE_KINDS.has(value.kind)
      || (value.status !== undefined && !MESSAGE_STATES.has(value.status)) || typeof value.body?.text !== 'string'
      || Buffer.byteLength(value.body.text) > LIMITS.envelopeBytes || !Array.isArray(value.attachments)
      || value.attachments.length > LIMITS.attachmentCount) {
    fail('INVALID_RESPONSE', 'Peer returned an invalid room message', 502);
  }
  for (const item of value.attachments) {
    filename(item?.filename);
    if (!Number.isSafeInteger(item.size_bytes) || item.size_bytes < 0 || item.size_bytes > LIMITS.fileBytes) {
      fail('INVALID_RESPONSE', 'Peer returned invalid attachment metadata', 502);
    }
  }
  const message = messageView({ ...value, created_at: new Date(value.created_at).toISOString() });
  return { message, key: keyFor(message.created_at, message.from, message.id) };
}

// Attachment-only messages preview as their first file, like a messenger.
const PREVIEW_SQL = `substr(coalesce(nullif(trim(json_extract(envelope,'$.body.text')),''),
    CASE WHEN json_array_length(envelope,'$.attachments')>0 THEN '\u{1F4CE} ' || json_extract(envelope,'$.attachments[0].filename') END, ''),1,200)`;
// Live rows whose conversation copy is already archived are read from history.
const LIVE_SQL = `NOT ${ARCHIVED_SQL}`;

export function createConversationView({
  store, groups, label, peerLabel = () => undefined, consolePeers = () => [], requestPeer,
}) {
  const localRooms = store.db.prepare('SELECT roster FROM chat_groups GROUP BY id');
  const previews = store.db.prepare(`SELECT id, sender, json_extract(envelope,'$.to') AS recipient,
    json_extract(envelope,'$.group.id') AS group_id, json_extract(envelope,'$.group.title') AS group_title,
    json_extract(envelope,'$.group.message_id') AS logical_id, json_extract(envelope,'$.created_at') AS created_at,
    ${PREVIEW_SQL} AS preview
    FROM messages WHERE ${LIVE_SQL} ORDER BY rowid DESC`);
  const groupPreviews = store.db.prepare(`SELECT sender, json_extract(envelope,'$.group.id') AS group_id,
    json_extract(envelope,'$.group.message_id') AS logical_id, json_extract(envelope,'$.created_at') AS created_at,
    ${PREVIEW_SQL} AS preview
    FROM messages WHERE json_type(envelope,'$.group')='object' AND ${LIVE_SQL} ORDER BY rowid DESC`);
  const directPairs = store.db.prepare(`SELECT DISTINCT sender, json_extract(envelope,'$.to') AS recipient
    FROM messages WHERE json_type(envelope,'$.group') IS NULL`);
  const directHistory = store.db.prepare(`WITH copies AS (
    SELECT rowid AS row_id,sender,id AS logical_id,json_extract(envelope,'$.created_at') AS created_at,
      row_number() OVER (PARTITION BY sender,id ORDER BY rowid) AS copy, ${bestStatusSql('sender,id')} AS best_status
    FROM messages WHERE json_type(envelope,'$.group') IS NULL AND ${LIVE_SQL} AND (
      (sender=? AND json_extract(envelope,'$.to')=?) OR (sender=? AND json_extract(envelope,'$.to')=?))
    ) SELECT row_id,sender,logical_id,created_at,best_status FROM copies WHERE copy=1`);
  const groupHistory = store.db.prepare(`WITH copies AS (
    SELECT rowid AS row_id,sender,json_extract(envelope,'$.group.message_id') AS logical_id,
      json_extract(envelope,'$.created_at') AS created_at,
      row_number() OVER (PARTITION BY sender,json_extract(envelope,'$.group.message_id') ORDER BY rowid) AS copy,
      ${bestStatusSql("sender,json_extract(envelope,'$.group.message_id')")} AS best_status
    FROM messages WHERE json_extract(envelope,'$.group.id')=? AND ${LIVE_SQL}
    ) SELECT row_id,sender,logical_id,created_at,best_status FROM copies WHERE copy=1`);
  const byRowId = store.db.prepare('SELECT envelope,status FROM messages WHERE rowid=?');
  const directories = new Map();
  let refreshing;

  function roomsById() {
    const rooms = new Map(localRooms.all().map(row => {
      const room = JSON.parse(row.roster);
      return [room.id, room];
    }));
    for (const room of groups.hostRooms()) rooms.set(room.id, room);
    // This console manages every room its daemon hosts, even with no local member left.
    for (const room of hostedRooms()) rooms.set(room.id, room);
    return rooms;
  }

  function updatePreview(chat, preview) {
    if (preview && (!chat.updated_at || Date.parse(preview.created_at) > Date.parse(chat.updated_at))) {
      chat.updated_at = preview.created_at;
      chat.last_message = preview;
    }
  }

  function hostedRooms() {
    return groups.hostRooms({ hostedOnly: true })
      .filter(room => room.version === 1 && address(room.owner).nodeId === store.nodeId);
  }

  // Rooms whose copies this host serves to a paired console: rooms it hosts,
  // and rooms hosted by the requesting peer where local members hold copies.
  // A host whose own members are gone can still show its rooms' history.
  function servesRoom(id, requester) {
    return hostedRooms().some(room => room.id === id) || (requester !== undefined && memberRooms(requester).some(room => room.id === id));
  }

  function memberRooms(requester) {
    return groups.hostRooms().filter(room => room.version === 1 && address(room.owner).nodeId === requester && requester !== store.nodeId);
  }

  function peerOverview(requester) {
    const rooms = new Map(hostedRooms().map(input => {
      const room = groupRoster(input);
      return [room.id, { ...room, last_message: null, message_count: 0 }];
    }));
    const copies = new Map(memberRooms(requester).slice(0, MAX_SESSION_GROUPS).map(room => [room.id, { id: room.id, last_message: null, message_count: 0 }]));
    const counted = id => rooms.get(id) ?? copies.get(id);
    for (const row of store.history.rooms()) {
      const room = row.group_id && counted(row.group_id);
      if (!room) continue;
      room.message_count += row.message_count;
      if (!room.last_message || row.last_at > Date.parse(room.last_message.created_at)) {
        room.last_message = messagePreview(row.last_preview, row.last_from, new Date(row.last_at).toISOString());
      }
    }
    const seen = new Set();
    for (const row of groupPreviews.iterate()) {
      const room = counted(row.group_id);
      if (!room) continue;
      const key = JSON.stringify([row.group_id, row.sender, row.logical_id]);
      if (seen.has(key)) continue;
      seen.add(key);
      room.message_count++;
      if (!room.last_message || Date.parse(row.created_at) > Date.parse(room.last_message.created_at)) {
        room.last_message = messagePreview(row.preview ?? '', row.sender, new Date(row.created_at).toISOString());
      }
    }
    const memberCopies = [...copies.values()].filter(room => room.message_count > 0);
    return { node_id: store.nodeId, groups: [...rooms.values()], ...(memberCopies.length && { member_rooms: memberCopies }) };
  }

  function validateDirectory(peer, value) {
    if (value?.node_id !== peer.node_id || !Array.isArray(value.groups) || value.groups.length > MAX_SESSION_GROUPS) {
      fail('INVALID_RESPONSE', 'Peer returned an invalid room directory', 502);
    }
    const rooms = new Map();
    for (const entry of value.groups) {
      const room = groupRoster(entry);
      if (room.version !== 1 || address(room.owner).nodeId !== peer.node_id || rooms.has(room.id)
          || !Number.isSafeInteger(entry.message_count) || entry.message_count < 0) {
        fail('INVALID_RESPONSE', 'Peer returned invalid room metadata', 502);
      }
      rooms.set(room.id, { room, last_message: validatePreview(entry.last_message), message_count: entry.message_count });
    }
    return rooms;
  }

  // Previews of this host's rooms from a member host's copies. Older peers send none.
  function validateMemberRooms(value) {
    const result = new Map();
    if (!Array.isArray(value?.member_rooms)) return result;
    const hosted = new Set(hostedRooms().map(room => room.id));
    for (const entry of value.member_rooms.slice(0, MAX_SESSION_GROUPS)) {
      try {
        if (!ROOM_ID.test(entry?.id) || !hosted.has(entry.id) || result.has(entry.id)
            || !Number.isSafeInteger(entry.message_count) || entry.message_count < 0) continue;
        result.set(entry.id, { last_message: validatePreview(entry.last_message), message_count: entry.message_count });
      } catch { /* Skip an invalid preview; the room's own history still loads. */ }
    }
    return result;
  }

  function authorizedDirectoryPeers() {
    const peers = new Map(consolePeers().map(peer => [peer.node_id, peer]));
    for (const [nodeId, directory] of directories) {
      const peer = peers.get(nodeId);
      if (!peer || directory.endpoint !== peer.endpoint || directory.certificate !== peer.certificate
          || directory.token !== peer.token || directory.incomingToken !== peer.incoming_token) directories.delete(nodeId);
    }
    return peers;
  }

  async function refreshDirectories() {
    if (refreshing) return refreshing;
    const now = store.now();
    const candidates = [...authorizedDirectoryPeers().values()]
      .filter(peer => !directories.has(peer.node_id) || directories.get(peer.node_id).retryAt <= now)
      .sort((a, b) => (directories.get(a.node_id)?.retryAt ?? 0) - (directories.get(b.node_id)?.retryAt ?? 0))
      .slice(0, MAX_SIMULTANEOUS_DIRECTORIES);
    if (!candidates.length) return;
    refreshing = Promise.all(candidates.map(async peer => {
      const previous = directories.get(peer.node_id);
      const entry = {
        endpoint: peer.endpoint, certificate: peer.certificate, token: peer.token, incomingToken: peer.incoming_token,
        retryAt: now + DIRECTORY_REFRESH_MS, updatedAt: previous?.updatedAt ?? 0, rooms: previous?.rooms ?? new Map(),
        memberRooms: previous?.memberRooms ?? new Map(),
      };
      directories.set(peer.node_id, entry);
      try {
        const value = await requestPeer(peer, {
          path: '/v0/console/groups', nodeId: store.nodeId, timeoutMs: PEER_TIMEOUT_MS, maxResponseBytes: DIRECTORY_BYTES,
        });
        entry.rooms = validateDirectory(peer, value);
        entry.memberRooms = validateMemberRooms(value);
        entry.updatedAt = store.now();
      } catch (error) {
        if ([401, 403, 404].includes(error.status)) { entry.rooms = new Map(); entry.memberRooms = new Map(); }
        entry.retryAt = store.now() + 15000;
      }
    })).finally(() => { refreshing = undefined; });
    return refreshing;
  }

  function remoteRooms() {
    authorizedDirectoryPeers();
    const now = store.now();
    const rooms = new Map();
    for (const directory of directories.values()) {
      if (now - directory.updatedAt > DIRECTORY_CACHE_MS) continue;
      for (const [id, room] of directory.rooms) rooms.set(id, room);
    }
    return rooms;
  }

  function memberCopies() {
    authorizedDirectoryPeers();
    const now = store.now();
    const result = [];
    for (const directory of directories.values()) {
      if (now - directory.updatedAt > DIRECTORY_CACHE_MS) continue;
      for (const [id, copies] of directory.memberRooms) result.push({ id, ...copies });
    }
    return result;
  }

  // Members on this host whose session no longer exists, such as one retired
  // when the session directory filled. They can't receive the room's messages.
  const sessionExists = store.db.prepare('SELECT 1 FROM sessions WHERE id=?');
  function endedMembers(room) {
    return room.members.filter(member => {
      const { nodeId, sessionId } = address(member);
      return nodeId === store.nodeId && !sessionExists.get(sessionId);
    });
  }

  async function overview(operator) {
    await refreshDirectories();
    const sessions = store.directorySessions().map(session => ({
      address: session.address, title: session.title, client_kind: session.client_kind,
      presence: session.presence, activity: session.activity, task_summary: session.task_summary,
      ...(typeof session.last_seen_at === 'string' && { last_seen_at: session.last_seen_at }),
      host_label: session.node_id === store.nodeId ? label : peerLabel(session.node_id) ?? session.node_id,
    }));
    const names = new Map(sessions.map(session => [session.address, session.title]));
    const localMembers = new Set(sessions.filter(session => session.address.startsWith(store.nodeId + '/')).map(session => session.address));
    if (operator) localMembers.add(operator.address);
    const chats = new Map();
    const storedRooms = roomsById();
    const authorities = remoteRooms();
    for (const { room } of authorities.values()) {
      const local = storedRooms.get(room.id);
      if (!local || local.revision < room.revision) storedRooms.set(room.id, room);
    }
    for (const room of storedRooms.values()) {
      const id = groupConversationId(room.id);
      chats.set(id, {
        id, kind: 'group', group_id: room.id, title: room.title, members: [...room.members], aliases: room.aliases,
        membership: room.members.some(member => localMembers.has(member)) ? 'joined' : room.membership ?? 'discoverable',
        operator_joined: Boolean(operator && room.members.includes(operator.address)),
        can_join: Boolean(operator && room.version === 1 && groups.canJoin?.(room, operator)),
        ...(room.version === 1 && { owner: groupAdmin(room) }),
        can_remove: Boolean(operator && groups.canRemove?.(room, operator)),
        ...(room.version === 1 && { ended_members: endedMembers(room) }),
        last_message: null, updated_at: null, message_count: 0,
      });
    }
    const seen = new Set();
    for (const row of previews.iterate()) {
      const members = [...new Set([row.sender, row.recipient])].sort();
      const id = row.group_id ? groupConversationId(row.group_id) : directConversationId(row.sender, row.recipient);
      let chat = chats.get(id);
      if (!chat) {
        chat = {
          id, kind: row.group_id ? 'group' : 'direct',
          ...(row.group_id && { group_id: row.group_id, operator_joined: false, can_join: false }),
          title: row.group_id ? row.group_title : members.map(member => names.get(member) ?? member).join(' · '),
          members, last_message: null, updated_at: null, message_count: 0,
        };
        chats.set(id, chat);
      } else if (row.group_id && !storedRooms.has(row.group_id)) {
        chat.members = [...new Set([...chat.members, ...members])].sort();
      }
      const key = JSON.stringify([id, row.sender, row.logical_id ?? row.id]);
      if (seen.has(key)) continue;
      seen.add(key);
      chat.message_count++;
      updatePreview(chat, messagePreview(row.preview ?? '', row.sender, row.created_at));
    }
    for (const row of store.history.rooms()) {
      const members = JSON.parse(row.members);
      let chat = chats.get(row.conversation);
      if (!chat) {
        chat = {
          id: row.conversation, kind: row.group_id ? 'group' : 'direct',
          ...(row.group_id && { group_id: row.group_id, operator_joined: false, can_join: false }),
          title: row.group_id ? row.title ?? '' : members.map(member => names.get(member) ?? member).join(' · '),
          members, last_message: null, updated_at: null, message_count: 0,
        };
        chats.set(row.conversation, chat);
      } else if (row.group_id && !storedRooms.has(row.group_id)) {
        chat.members = [...new Set([...chat.members, ...members])].sort();
      }
      chat.message_count += row.message_count;
      updatePreview(chat, messagePreview(row.last_preview, row.last_from, new Date(row.last_at).toISOString()));
    }
    for (const { room, last_message, message_count } of authorities.values()) {
      const chat = chats.get(groupConversationId(room.id));
      chat.message_count = Math.max(chat.message_count, message_count);
      updatePreview(chat, last_message);
    }
    for (const { id, last_message, message_count } of memberCopies()) {
      const chat = chats.get(groupConversationId(id));
      if (!chat) continue;
      chat.message_count = Math.max(chat.message_count, message_count);
      updatePreview(chat, last_message);
    }
    const conversations = [...chats.values()].sort((a, b) =>
      (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0) || a.title.localeCompare(b.title));
    // The directory is unlimited, so the console lists local sessions active
    // within the retention window or taking part in a chat it shows.
    const referenced = new Set(conversations.flatMap(chat => [...chat.members, chat.last_message?.from]));
    const activeSince = store.now() - store.timing.retentionSeconds * 1000;
    const listed = sessions.filter(session => !session.address.startsWith(store.nodeId + '/')
      || referenced.has(session.address) || !(Date.parse(session.last_seen_at) < activeSince));
    return {
      node_id: store.nodeId, label, sessions: listed, conversations,
      ...(operator && { operator: { address: operator.address, title: operator.title, client_kind: 'human' } }),
    };
  }

  function rowMessage(row, envelope = JSON.parse(row.envelope)) {
    return messageView({ ...envelope, id: envelope.group?.message_id ?? envelope.id, status: row.status });
  }

  // One page of stored history: live copies (bounded by the retention window)
  // merged with the archive, newest first, keyed by (time, sender, logical ID).
  function storedPage(conversation, liveRows, before) {
    const metadata = [];
    for (const row of liveRows) {
      const key = keyFor(row.created_at, row.sender, row.logical_id);
      if (!before || compareKeys(key, before) < 0) {
        metadata.push({ load: () => rowMessage({ ...byRowId.get(row.row_id), status: row.best_status }), key });
      }
    }
    for (const row of store.history.page(conversation, before, PAGE_SIZE + 1)) {
      if (before && compareKeys(row.key, before) >= 0) continue;
      metadata.push({ load: () => { const stored = store.history.load(row.seq); return rowMessage(stored, stored.envelope); }, key: row.key });
    }
    metadata.sort((a, b) => compareKeys(b.key, a.key));
    return {
      entries: metadata.slice(0, PAGE_SIZE + 1).map(entry => ({ key: entry.key, message: entry.load() })),
      hasOlder: metadata.length > PAGE_SIZE,
    };
  }

  // A group message's status is its best copy's, so list each recipient's own
  // outcome for messages sent from this host. A console operator reads in the
  // console without acknowledging, so its copies always expire.
  function withDeliveries(message) {
    const deliveries = store.groupDeliveries(message.from, message.id)
      .filter(({ to, status }) => status !== 'expired' || address(to).sessionId !== CONSOLE_OPERATOR_ID);
    if (!deliveries.length) return message;
    return { ...message, status: bestStatus([message.status, ...deliveries.map(({ status }) => status)]), deliveries };
  }

  function localGroupPage(id, before) {
    return storedPage(groupConversationId(id), groupHistory.iterate(id), before);
  }

  function peerConversation(id, before, requester) {
    if (!ROOM_ID.test(id) || !servesRoom(id, requester)) fail('NOT_FOUND', 'Conversation not found', 404);
    const page = localGroupPage(id, pageCursor(before));
    return { node_id: store.nodeId, group_id: id, ...formatPage(page.entries, page.hasOlder) };
  }

  async function remoteGroupPage(peer, id, before, boundary) {
    try {
      const query = before === undefined ? '' : '?' + new URLSearchParams({ before });
      const value = await requestPeer(peer, {
        path: `/v0/console/groups/${id}${query}`, nodeId: store.nodeId, timeoutMs: PEER_TIMEOUT_MS, maxResponseBytes: HISTORY_BYTES,
      });
      const current = authorizedDirectoryPeers().get(peer.node_id);
      if (!current || peer.endpoint !== current.endpoint || peer.certificate !== current.certificate
          || peer.token !== current.token || peer.incoming_token !== current.incoming_token) return;
      if (value?.node_id !== peer.node_id || value.group_id !== id || !Array.isArray(value.messages) || value.messages.length > PAGE_SIZE) return;
      const entries = value.messages.map(validateHistoryMessage).sort((a, b) => compareKeys(b.key, a.key));
      if (boundary && entries.some(entry => compareKeys(entry.key, boundary) >= 0)) return;
      const oldest = entries.at(-1);
      const next = pageCursor(value.next_cursor);
      if (next && (entries.length !== PAGE_SIZE || !oldest || compareKeys(oldest.key, next) !== 0)) return;
      return { entries, hasOlder: Boolean(next) };
    } catch {
      // The console can still use committed local copies during peer outages.
    }
  }

  function directConversation(id, before) {
    const boundary = pageCursor(before);
    let pair = directPairs.all().find(row => directConversationId(row.sender, row.recipient) === id);
    if (!pair) {
      const archived = store.history.room(id);
      if (!archived || archived.group_id) fail('NOT_FOUND', 'Conversation not found', 404);
      const [first, second = first] = JSON.parse(archived.members);
      pair = { sender: first, recipient: second };
    }
    const live = directHistory.iterate(pair.sender, pair.recipient, pair.recipient, pair.sender);
    const page = storedPage(id, live, boundary);
    return formatPage(page.entries, page.hasOlder);
  }

  // The managed roster the console shows for a group: local, or from its paired authority.
  async function managedRoom(id) {
    const find = () => {
      const stored = roomsById().get(id);
      const remote = remoteRooms().get(id)?.room;
      return !stored || (remote && remote.revision > stored.revision) ? remote ?? stored : stored;
    };
    let room = find();
    if (!room) {
      await refreshDirectories();
      room = find();
    }
    return room?.version === 1 ? room : undefined;
  }

  async function conversation(id, before) {
    if (/^direct-[a-f0-9]{64}$/.test(id)) return directConversation(id, before);
    if (!/^group-[a-f0-9]{64}$/.test(id)) fail('NOT_FOUND', 'Conversation not found', 404);
    const roomId = id.slice('group-'.length);
    const boundary = pageCursor(before);
    const stored = roomsById().get(roomId);
    let room = stored ?? remoteRooms().get(roomId)?.room;
    if (!room) {
      await refreshDirectories();
      room = roomsById().get(roomId) ?? remoteRooms().get(roomId)?.room;
    }
    // A room hosted elsewhere is read from its authority. A room hosted here is
    // also read from member hosts, which hold copies of posts between their own
    // sessions when no local member received them.
    const peers = authorizedDirectoryPeers();
    const sources = new Map();
    if (room?.version === 1) {
      const authority = address(room.owner).nodeId;
      const nodes = authority === store.nodeId ? room.members.map(member => address(member).nodeId) : [authority];
      for (const node of nodes) if (node !== store.nodeId && peers.has(node)) sources.set(node, peers.get(node));
    }
    const pages = await Promise.all([...sources.values()].map(async peer => ({ peer, page: await remoteGroupPage(peer, roomId, before, boundary) })));
    const local = localGroupPage(roomId, boundary);
    if (!room && !local.entries.length && before === undefined) fail('NOT_FOUND', 'Conversation not found', 404);
    const combined = new Map();
    for (const entry of [...pages.flatMap(({ page }) => page?.entries ?? []), ...local.entries]) {
      combined.set(JSON.stringify([entry.message.from, entry.message.id]), entry);
    }
    const entries = [...combined.values()].sort((a, b) => compareKeys(b.key, a.key));
    const page = formatPage(entries, entries.length > PAGE_SIZE || local.hasOlder || pages.some(({ page }) => page?.hasOlder));
    const unavailable = pages.filter(({ page }) => !page).map(({ peer }) => peerLabel(peer.node_id) ?? peer.node_id);
    return {
      ...page, messages: page.messages.map(withDeliveries),
      ...(unavailable.length && { unavailable_hosts: unavailable.sort() }),
    };
  }

  return { overview, conversation, managedRoom, peerOverview, peerConversation };
}
