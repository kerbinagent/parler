import { fail, sha256 } from './common.mjs';

const PAGE_SIZE = 50;

function directId(from, to) {
  return 'direct-' + sha256(JSON.stringify([from, to].sort()));
}

function groupId(id) { return 'group-' + id; }

export function createConversationView({ store, groups, label, peerLabel }) {
  const localRooms = store.db.prepare('SELECT roster FROM chat_groups GROUP BY id');
  const previews = store.db.prepare(`SELECT id, sender, json_extract(envelope,'$.to') AS recipient,
    json_extract(envelope,'$.group.id') AS group_id, json_extract(envelope,'$.group.title') AS group_title,
    json_extract(envelope,'$.group.message_id') AS logical_id, json_extract(envelope,'$.created_at') AS created_at,
    substr(json_extract(envelope,'$.body.text'),1,200) AS preview
    FROM messages WHERE retain>? ORDER BY rowid DESC`);
  const directPairs = store.db.prepare(`SELECT DISTINCT sender, json_extract(envelope,'$.to') AS recipient
    FROM messages WHERE retain>? AND json_type(envelope,'$.group') IS NULL`);
  const managedHistory = timelineQuery(`json_extract(envelope,'$.group.id')=?`,
    `json_extract(envelope,'$.group.message_id')`);
  const directHistory = timelineQuery(`json_type(envelope,'$.group') IS NULL AND (
    (sender=? AND json_extract(envelope,'$.to')=?) OR (sender=? AND json_extract(envelope,'$.to')=?))`, 'id');

  function timelineQuery(condition, logicalId) {
    return store.db.prepare(`WITH copies AS (
      SELECT rowid AS cursor, envelope, status,
        row_number() OVER (PARTITION BY sender, ${logicalId} ORDER BY rowid) AS copy
      FROM messages WHERE retain>? AND (${condition})
    ) SELECT cursor,envelope,status FROM copies WHERE copy=1 AND cursor<? ORDER BY cursor DESC LIMIT ?`);
  }

  function roomsById() {
    const rooms = new Map(localRooms.all().map(row => {
      const room = JSON.parse(row.roster);
      return [room.id, room];
    }));
    for (const room of groups.hostRooms()) rooms.set(room.id, room);
    return rooms;
  }

  function overview() {
    const now = store.now();
    const sessions = store.directorySessions().map(session => ({
      address: session.address, title: session.title, client_kind: session.client_kind,
      presence: session.presence, activity: session.activity, task_summary: session.task_summary,
      host_label: session.node_id === store.nodeId ? label : peerLabel(session.node_id) ?? session.node_id,
    }));
    const names = new Map(sessions.map(session => [session.address, session.title]));
    const chats = new Map();
    const storedRooms = roomsById();
    for (const room of storedRooms.values()) {
      const id = groupId(room.id);
      chats.set(id, {
        id, kind: 'group', title: room.title, members: [...room.members], aliases: room.aliases,
        membership: room.membership,
        last_message: null, updated_at: null, message_count: 0,
      });
    }
    const seen = new Set();
    for (const row of previews.iterate(now)) {
      const members = [...new Set([row.sender, row.recipient])].sort();
      const id = row.group_id ? groupId(row.group_id) : directId(row.sender, row.recipient);
      let chat = chats.get(id);
      if (!chat) {
        chat = {
          id, kind: row.group_id ? 'group' : 'direct',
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
      if (!chat.updated_at || Date.parse(row.created_at) > Date.parse(chat.updated_at)) {
        chat.updated_at = row.created_at;
        chat.last_message = { text: row.preview ?? '', from: row.sender, created_at: row.created_at };
      }
    }
    const conversations = [...chats.values()].sort((a, b) =>
      (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0) || a.title.localeCompare(b.title));
    return { node_id: store.nodeId, label, sessions, conversations };
  }

  function conversation(id, before) {
    if (before !== undefined && (typeof before !== 'string' || !/^[1-9]\d{0,14}$/.test(before))) {
      fail('INVALID_INPUT', 'Invalid conversation cursor');
    }
    const now = store.now();
    const cursor = before === undefined ? Number.MAX_SAFE_INTEGER : Number(before);
    let rows;
    if (/^group-[a-f0-9]{64}$/.test(id)) {
      const roomId = id.slice('group-'.length);
      rows = managedHistory.all(now, roomId, cursor, PAGE_SIZE + 1);
      if (!rows.length && before === undefined && !roomsById().has(roomId)) fail('NOT_FOUND', 'Conversation not found', 404);
    } else if (/^direct-[a-f0-9]{64}$/.test(id)) {
      const pair = directPairs.all(now).find(row => directId(row.sender, row.recipient) === id);
      if (!pair) fail('NOT_FOUND', 'Conversation not found', 404);
      rows = directHistory.all(now, pair.sender, pair.recipient, pair.recipient, pair.sender, cursor, PAGE_SIZE + 1);
    } else fail('NOT_FOUND', 'Conversation not found', 404);

    const page = rows.slice(0, PAGE_SIZE);
    const messages = page.map(row => {
      const envelope = JSON.parse(row.envelope);
      return {
        id: envelope.group?.message_id ?? envelope.id,
        from: envelope.from, to: envelope.to, created_at: envelope.created_at, kind: envelope.kind, status: row.status,
        body: { text: envelope.body.text },
        attachments: (envelope.attachments ?? []).map(attachment => ({
          filename: attachment.filename, size_bytes: attachment.size_bytes,
        })),
      };
    }).reverse();
    return { messages, ...(rows.length > PAGE_SIZE && { next_cursor: String(page.at(-1).cursor) }) };
  }

  return { overview, conversation };
}
