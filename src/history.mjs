import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { LIMITS, sha256 } from './common.mjs';

// Settled messages leave the delivery queue when their retention window ends,
// but conversation history is kept without a count limit. Each archived
// message is stored once per (sender, logical ID) as a compressed envelope.
// Rooms and senders are interned so the indexes stay small.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS history_addresses (id INTEGER PRIMARY KEY, address TEXT NOT NULL UNIQUE);
  CREATE TABLE IF NOT EXISTS history_rooms (room INTEGER PRIMARY KEY, conversation TEXT NOT NULL UNIQUE, group_id TEXT,
    title TEXT, members TEXT NOT NULL, message_count INTEGER NOT NULL, last_at INTEGER NOT NULL, last_from TEXT NOT NULL,
    last_preview TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS history (seq INTEGER PRIMARY KEY, room INTEGER NOT NULL, sender INTEGER NOT NULL,
    logical_id TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL, envelope BLOB NOT NULL,
    UNIQUE(logical_id,sender));
  CREATE INDEX IF NOT EXISTS history_page ON history(room,created_at);`;

// True when a live queue row's conversation copy is already archived.
export const ARCHIVED_SQL = `EXISTS (SELECT 1 FROM history h
    WHERE h.logical_id=coalesce(json_extract(messages.envelope,'$.group.message_id'),messages.id)
    AND h.sender=(SELECT id FROM history_addresses WHERE address=messages.sender))`;

// A message sent to several recipients is stored as one copy per recipient.
// Its status is the best of its copies: read if anyone acknowledged it, failed
// only when every copy failed (for example, all recipients' sessions closed).
const STATUS_ORDER = ['acknowledged', 'persisted_remote', 'retry', 'queued', 'expired', 'rejected'];
const statusRank = status => { const rank = STATUS_ORDER.indexOf(status); return rank < 0 ? STATUS_ORDER.length : rank; };
export const bestStatus = statuses => [...statuses].sort((a, b) => statusRank(a) - statusRank(b))[0];
export function bestStatusSql(partition) {
  const rank = STATUS_ORDER.map((status, index) => `WHEN '${status}' THEN ${index}`).join(' ');
  const name = STATUS_ORDER.map((status, index) => `WHEN ${index} THEN '${status}'`).join(' ');
  return `CASE min(CASE status ${rank} ELSE ${STATUS_ORDER.length - 1} END) OVER (PARTITION BY ${partition}) ${name} END`;
}

const PREVIEW_CHARS = 200;
const MAX_ROOM_MEMBERS = 64;
const FORMAT_DEFLATE = 1;

export function directConversationId(from, to) {
  return 'direct-' + sha256(JSON.stringify([from, to].sort()));
}

export function groupConversationId(id) { return 'group-' + id; }

export function conversationOf(envelope) {
  return envelope.group?.id ? groupConversationId(envelope.group.id) : directConversationId(envelope.from, envelope.to);
}

// Mirrors the live preview SQL: trimmed text, else the first file name.
export function previewText(envelope) {
  const text = typeof envelope.body?.text === 'string' ? envelope.body.text.replace(/^ +| +$/g, '') : '';
  const first = Array.isArray(envelope.attachments) ? envelope.attachments[0] : undefined;
  const value = text || (first ? '\u{1F4CE} ' + (first.filename ?? '') : '');
  return [...value].slice(0, PREVIEW_CHARS).join('');
}

// Envelopes are short JSON documents dominated by fixed keys and this host's
// addresses, so a preset dictionary does most of the work. The dictionary is
// part of the stored format: change it only together with FORMAT_DEFLATE.
function envelopeDictionary(nodeId) {
  const time = '"2026-01-01T00:00:00.000Z"';
  return Buffer.from(`{"group":{"version":1,"owner":"${nodeId}/","id":"","title":"","message_id":"","reply_to":null},`
    + `"attachments":[{"id":"","filename":"","media_type":"text/markdown; charset=utf-8","size_bytes":0,"sha256":""}],`
    + `{"protocol":"parler/0","id":"","conversation_id":"","from":"${nodeId}/","to":"${nodeId}/","kind":"message",`
    + `"reply_to":null,"created_at":${time},"expires_at":${time},"body":{"text":"","mentions":[]},"attachments":[]}`);
}

export function createHistory(db, nodeId) {
  db.exec(SCHEMA);
  // Recipients that never read a group message, as JSON [address, status] pairs.
  if (!db.prepare('PRAGMA table_info(history)').all().some(column => column.name === 'undelivered')) {
    db.exec('ALTER TABLE history ADD COLUMN undelivered TEXT');
  }
  const dictionary = envelopeDictionary(nodeId);
  const pack = envelope => Buffer.concat([
    Buffer.of(FORMAT_DEFLATE), deflateRawSync(Buffer.from(JSON.stringify(envelope)), { level: 9, dictionary }),
  ]);
  const unpack = blob => {
    if (blob[0] !== FORMAT_DEFLATE) throw new Error('Unknown history format');
    const bytes = inflateRawSync(blob.subarray(1), { dictionary, maxOutputLength: LIMITS.envelopeBytes * 4 });
    return JSON.parse(bytes.toString('utf8'));
  };

  const addressId = db.prepare('SELECT id FROM history_addresses WHERE address=?');
  const addAddress = db.prepare('INSERT INTO history_addresses(address) VALUES (?)');
  const roomFor = db.prepare('SELECT * FROM history_rooms WHERE conversation=?');
  const addRoom = db.prepare(`INSERT INTO history_rooms(conversation,group_id,title,members,message_count,last_at,last_from,last_preview)
    VALUES (?,?,?,'[]',0,0,'','')`);
  const saveRoom = db.prepare(`UPDATE history_rooms SET title=?,members=?,message_count=?,last_at=?,last_from=?,last_preview=?
    WHERE room=?`);
  const insert = db.prepare(`INSERT OR IGNORE INTO history(room,sender,logical_id,created_at,status,envelope)
    VALUES (?,?,?,?,?,?)`);
  const allRooms = db.prepare('SELECT * FROM history_rooms');
  const columns = `SELECT h.seq,a.address AS sender,h.logical_id,h.created_at FROM history h
    JOIN history_addresses a ON a.id=h.sender WHERE h.room=?`;
  const older = db.prepare(`${columns} AND h.created_at<? ORDER BY h.created_at DESC LIMIT ?`);
  const at = db.prepare(`${columns} AND h.created_at=?`);
  const bySeq = db.prepare('SELECT envelope,status FROM history WHERE seq=?');
  const archivedStatus = db.prepare('SELECT seq,status FROM history WHERE logical_id=? AND sender=?');
  const undeliveredFor = db.prepare(`SELECT h.seq,h.undelivered FROM history h JOIN history_addresses a ON a.id=h.sender
    WHERE h.logical_id=? AND a.address=?`);
  const setUndelivered = db.prepare('UPDATE history SET undelivered=? WHERE seq=?');
  const setStatus = db.prepare('UPDATE history SET status=? WHERE seq=?');
  const totals = db.prepare('SELECT count(*) AS messages, coalesce(sum(length(envelope)),0) AS compressed_bytes FROM history');

  function intern(address) {
    return addressId.get(address)?.id ?? Number(addAddress.run(address).lastInsertRowid);
  }

  function undelivered(sender, logicalId) {
    const stored = undeliveredFor.get(logicalId, sender)?.undelivered;
    return stored ? JSON.parse(stored).map(([to, status]) => ({ to, status })) : [];
  }

  // Called inside the store transaction that deletes the live row.
  function archive(row) {
    const added = archiveMessage(row);
    if (row.direction === 'outbox' && ['rejected', 'expired'].includes(row.status)) {
      const envelope = JSON.parse(row.envelope);
      if (envelope.group) {
        const { seq, undelivered: stored } = undeliveredFor.get(envelope.group.message_id, row.sender);
        setUndelivered.run(JSON.stringify([...(stored ? JSON.parse(stored) : []), [envelope.to, row.status]]), seq);
      }
    }
    return added;
  }

  function archiveMessage(row) {
    const envelope = JSON.parse(row.envelope);
    const conversation = conversationOf(envelope);
    const createdAt = Date.parse(envelope.created_at);
    const title = typeof envelope.group?.title === 'string' ? envelope.group.title : null;
    let room = roomFor.get(conversation);
    if (!room) {
      addRoom.run(conversation, envelope.group?.id ?? null, title);
      room = roomFor.get(conversation);
    }
    const logicalId = envelope.group?.message_id ?? envelope.id, sender = intern(row.sender);
    const added = insert.run(room.room, sender, logicalId, createdAt, row.status, pack(envelope));
    if (!added.changes) {
      // Another copy of this message was archived first; keep the better status.
      const existing = archivedStatus.get(logicalId, sender);
      if (existing && statusRank(row.status) < statusRank(existing.status)) setStatus.run(row.status, existing.seq);
      return false;
    }
    const members = new Set(JSON.parse(room.members));
    for (const member of [envelope.from, envelope.to]) {
      if (typeof member === 'string' && members.size < MAX_ROOM_MEMBERS) members.add(member);
    }
    const newer = room.message_count === 0 || createdAt >= room.last_at;
    saveRoom.run(
      newer ? title ?? room.title : room.title ?? title, JSON.stringify([...members].sort()), room.message_count + 1,
      newer ? createdAt : room.last_at, newer ? envelope.from : room.last_from,
      newer ? previewText(envelope) : room.last_preview, room.room,
    );
    return true;
  }

  // Archived entries for one page before a [time, sender, logical ID] cursor.
  // SQL narrows by time; the caller orders ties exactly, so every candidate
  // sharing a boundary timestamp is returned.
  function page(conversation, before, limit) {
    const room = roomFor.get(conversation);
    if (!room) return [];
    const rows = new Map();
    const add = row => rows.set(row.seq, { seq: row.seq, key: [row.created_at, row.sender, row.logical_id] });
    for (const row of older.all(room.room, before ? before[0] : Number.MAX_SAFE_INTEGER, limit)) add(row);
    if (before) for (const row of at.all(room.room, before[0])) add(row);
    const edge = [...rows.values()].reduce((min, row) => Math.min(min, row.key[0]), Infinity);
    if (rows.size >= limit && Number.isFinite(edge)) for (const row of at.all(room.room, edge)) add(row);
    return [...rows.values()];
  }

  function load(seq) {
    const row = bySeq.get(seq);
    return { status: row.status, envelope: unpack(row.envelope) };
  }

  return {
    archive, page, load, undelivered,
    rooms: () => allRooms.all(),
    room: conversation => roomFor.get(conversation),
    stats: () => ({ ...totals.get() }),
  };
}
