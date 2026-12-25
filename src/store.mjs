import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { mkdirSync, chmodSync, lstatSync, realpathSync, openSync, closeSync, readSync, fsyncSync, renameSync, unlinkSync, readdirSync, constants } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { LIMITS, DEFAULTS, DAY_MS, MAX_CLEAR_DAYS, PROTOCOL, INTEGRATED_CLIENTS, MAX_GROUP_MEMBERS, MAX_SESSION_GROUPS, CONSOLE_OPERATOR_ID, fail, identifier, address, groupId, groupRoster, sessionPatch, validateEnvelope, validateAdmissionTime, canonicalJson, cleanText } from './common.mjs';
import { createHistory } from './history.mjs';
import { CODEX_HOOK_MAIL_BYTES, CODEX_NOTICE_COUNT, CODEX_WAKE_MAIL_BYTES, INLINE_REF, codexMailJson, codexMailRecord } from './codex-inbox.mjs';

const iso = value => new Date(value).toISOString();
const secret = () => randomBytes(32).toString('base64url');
const json = value => JSON.stringify(value);
const parse = value => JSON.parse(value);
const AUTO_CLEAR_KEY = 'attachment_clear_days', AUTO_CLEAR_INTERVAL_MS = 3600000;
// Files that undelivered or unread mail still needs are never cleared.
const FILE_IN_USE = `EXISTS (SELECT 1 FROM attachments a JOIN messages m ON m.key=a.message_key WHERE a.hash=f.hash AND m.expires>?
    AND ((m.direction='outbox' AND m.status IN ('queued','retry')) OR (m.direction='inbox' AND m.status='persisted_remote')))`;
const clearDays = value => {
  if (!Number.isInteger(value) || value < 1 || value > MAX_CLEAR_DAYS) fail('INVALID_INPUT', `Choose an age from 1 to ${MAX_CLEAR_DAYS} days`);
  return value;
};
const emptyNotice = () => ({ message_ids: [], attachment_count: 0 });
const clients = [...INTEGRATED_CLIENTS, 'other', 'human'];
const legacyAdapters = new Set(['agy', 'human']);

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) fail('UNSAFE_STATE', 'State directories must be real directories');
  chmodSync(path, 0o700);
}
function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function verifyFile(path, descriptor) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!lstatSync(path).isFile()) fail('INTEGRITY_ERROR', 'Attachment is not a regular file', 409);
    const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
    let total = 0, count;
    while ((count = readSync(fd, buffer, 0, buffer.length, null))) {
      total += count;
      if (total > descriptor.size_bytes) fail('INTEGRITY_ERROR', 'Attachment size mismatch', 409);
      hash.update(buffer.subarray(0, count));
    }
    if (total !== descriptor.size_bytes || hash.digest('hex') !== descriptor.sha256) fail('INTEGRITY_ERROR', 'Attachment size or SHA-256 mismatch', 409);
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

export class Store {
  #codexClaims = new Map();
  #sweepBlobs = true;
  #lastAutoClear = -Infinity;

  constructor({ stateDir, nodeId, limits = LIMITS, timing = DEFAULTS, now = () => Date.now() }) {
    this.stateDir = resolve(stateDir);
    this.nodeId = identifier(nodeId, 'node id');
    this.limits = { ...LIMITS, ...limits };
    this.timing = { ...DEFAULTS, ...timing };
    this.now = now;
    privateDirectory(this.stateDir);
    this.blobDir = join(this.stateDir, 'blobs');
    this.stagingDir = join(this.stateDir, 'staging');
    privateDirectory(this.blobDir); privateDirectory(this.stagingDir);
    const dbPath = join(this.stateDir, 'store.sqlite');
    try { if (lstatSync(dbPath).isSymbolicLink()) fail('UNSAFE_STATE', 'Database must not be a symbolic link'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    this.db = new DatabaseSync(dbPath);
    chmodSync(dbPath, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, client TEXT NOT NULL, native TEXT NOT NULL, token TEXT UNIQUE NOT NULL, record TEXT NOT NULL, last_notice INTEGER NOT NULL DEFAULT 0, stop_used INTEGER NOT NULL DEFAULT 0, UNIQUE(client,native));
      CREATE TABLE IF NOT EXISTS chat_groups (owner TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, id TEXT NOT NULL, roster TEXT NOT NULL, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS snapshots (peer TEXT PRIMARY KEY, revision INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, session TEXT NOT NULL, bytes INTEGER NOT NULL, host_bytes INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (key TEXT PRIMARY KEY, id TEXT NOT NULL, sender TEXT NOT NULL, owner TEXT NOT NULL, direction TEXT NOT NULL, envelope TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, expires INTEGER NOT NULL, retain INTEGER NOT NULL, lease INTEGER, delivery_token TEXT, announced INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL, error TEXT, acknowledged INTEGER, wake_notified INTEGER NOT NULL DEFAULT 0, inline_notified INTEGER NOT NULL DEFAULT 0, UNIQUE(direction,sender,id));
      CREATE INDEX IF NOT EXISTS inbox_owner ON messages(owner,direction,status);
      CREATE INDEX IF NOT EXISTS group_outbox ON messages(owner,json_extract(envelope,'$.group.message_id')) WHERE direction='outbox';
      CREATE TABLE IF NOT EXISTS attachments (message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, id TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, descriptor TEXT NOT NULL, PRIMARY KEY(message_key,id));
      CREATE TABLE IF NOT EXISTS tombstones (key TEXT PRIMARY KEY, id TEXT NOT NULL, sender TEXT NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL, until_at INTEGER NOT NULL);`);
    this.history = createHistory(this.db, this.nodeId);
    this.createFileDirectory();
    if (!this.db.prepare('PRAGMA table_info(reservations)').all().some(column => column.name === 'host_bytes')) this.db.exec('ALTER TABLE reservations ADD COLUMN host_bytes INTEGER NOT NULL DEFAULT 0; UPDATE reservations SET host_bytes=bytes');
    const messageColumns = this.db.prepare('PRAGMA table_info(messages)').all().map(column => column.name);
    for (const field of ['wake_notified', 'inline_notified']) {
      if (!messageColumns.includes(field)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${field} INTEGER NOT NULL DEFAULT 0`);
    }
    const existing = this.db.prepare('SELECT value FROM meta WHERE key=?').get('node_id');
    if (existing && existing.value !== this.nodeId) { this.db.close(); fail('WRONG_NODE', 'Store belongs to a different node'); }
    this.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run('node_id', this.nodeId);
    this.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run('revision', '0');
    // The daemon holds its exclusive state lock before opening Store. No transfer
    // can survive process restart, so abandoned reservations/staging are recoverable.
    this.db.prepare('DELETE FROM reservations').run();
    for (const name of readdirSync(this.stagingDir)) {
      const path = join(this.stagingDir, name);
      if (!lstatSync(path).isDirectory()) unlinkSync(path);
    }
    syncDirectory(this.stagingDir);
    this.maintenance();
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  capabilities() {
    return { protocol: PROTOCOL, attachments: true, file_bytes: this.limits.fileBytes, message_bytes: this.limits.messageBytes, attachment_count: this.limits.attachmentCount, message_kinds: ['message', 'request', 'progress', 'result', 'error'], delivery_modes: ['hooks', 'poll'] };
  }
  registerSession(input) {
    if (input && ((input.coordinator_role !== undefined && input.coordinator_role !== 'main') || (input.role !== undefined && input.role !== 'main'))) fail('INVALID_INPUT', 'Only main agent sessions may register');
    if (!input || !clients.includes(input.client_kind)) fail('INVALID_INPUT', 'Invalid client kind');
    const isOperator = input.client_kind === 'human';
    if (isOperator && input.native_id !== CONSOLE_OPERATOR_ID) fail('INVALID_INPUT', 'Invalid console operator ID');
    cleanText(input.native_id, 'native_id', 256);
    if (input.workspace !== undefined) cleanText(input.workspace, 'workspace', 4096);
    const previous = this.db.prepare('SELECT id FROM sessions WHERE client=? AND native=?').get(input.client_kind, input.native_id);
    if (previous) {
      const record = this.getSession(previous.id);
      const next = { ...record, ...sessionPatch(input), ...(input.workspace !== undefined ? { workspace: input.workspace } : {}), presence: 'online', activity: 'unknown', last_seen_at: iso(this.now()), updated_at: iso(this.now()) };
      this.saveSession(next); return next;
    }
    // The directory has no size limit: sessions are never retired, so an
    // address stays valid for groups and replies however many sessions enroll.
    const id = isOperator ? CONSOLE_OPERATOR_ID : randomUUID();
    const timestamp = iso(this.now());
    const record = { session_id: id, address: `${this.nodeId}/${id}`, client_kind: input.client_kind, coordinator_role: 'main', native_id: input.native_id, workspace: input.workspace ?? '', token: secret(), title: `${input.project_label ? `${input.project_label} ` : ''}${input.client_kind}`, task_summary: '', project_label: '', alias: '', tags: [], visible_peers: ['*'], presence: 'online', activity: 'unknown', created_at: timestamp, last_seen_at: timestamp, updated_at: timestamp, capabilities: this.capabilities(), ...sessionPatch(input) };
    this.checkRecord(record);
    this.db.prepare('INSERT INTO sessions(id,client,native,token,record) VALUES (?,?,?,?,?)').run(id, record.client_kind, record.native_id, record.token, json(record));
    return record;
  }
  checkRecord(record) {
    if (Buffer.byteLength(json(this.advertisedRecord(this.publicRecord(record)))) > this.limits.sessionRecordBytes) fail('LIMIT_EXCEEDED', 'Session record exceeds metadata limit', 413);
  }
  saveSession(record) { this.checkRecord(record); this.db.prepare('UPDATE sessions SET record=? WHERE id=?').run(json(record), record.session_id); }
  // A session that never existed or was retired; retired IDs are never reused.
  findSession(id) {
    identifier(id, 'session id');
    const row = this.db.prepare('SELECT record FROM sessions WHERE id=?').get(id);
    return row ? parse(row.record) : undefined;
  }
  getSession(id) {
    identifier(id, 'session id');
    const row = this.db.prepare('SELECT record FROM sessions WHERE id=?').get(id);
    if (!row) fail('NOT_FOUND', 'Session not found', 404);
    return parse(row.record);
  }
  authenticateSession(token) {
    if (typeof token !== 'string' || token.length > 256) fail('UNAUTHORIZED', 'Invalid session token', 401);
    const row = this.db.prepare('SELECT record FROM sessions WHERE token=?').get(token);
    if (!row) fail('UNAUTHORIZED', 'Invalid session token', 401);
    return parse(row.record);
  }
  updateSession(id, patch) {
    const record = { ...this.getSession(id), ...sessionPatch(patch), updated_at: iso(this.now()) };
    this.saveSession(record); return record;
  }
  touchSession(id, event) {
    const record = this.getSession(id);
    if (record.client_kind === 'agy' && record.presence === 'closed') return record;
    const activity = event === 'Stop' ? 'idle' : ['UserPromptSubmit', 'PreToolUse', 'PostToolUse'].includes(event) ? 'working' : 'unknown';
    Object.assign(record, { presence: 'online', activity, last_seen_at: iso(this.now()), updated_at: iso(this.now()) });
    this.saveSession(record);
    if (['UserPromptSubmit', 'SessionStart'].includes(event)) {
      this.db.prepare('UPDATE sessions SET stop_used=0 WHERE id=?').run(id);
      this.db.prepare("UPDATE messages SET announced=0 WHERE owner=? AND direction='inbox' AND status='persisted_remote' AND expires>? AND (lease IS NULL OR lease<=?)").run(id, this.now(), this.now());
    }
    return record;
  }
  closeSession(id) {
    const record = { ...this.getSession(id), presence: 'closed', activity: 'idle', updated_at: iso(this.now()) };
    this.saveSession(record); return record;
  }
  publicRecord(record) {
    const { token, native_id, workspace, visible_peers, ...output } = record;
    if (output.presence !== 'closed' && this.now() - Date.parse(output.last_seen_at) > this.timing.presenceSeconds * 1000) output.presence = 'stale';
    return output;
  }
  listLocalSessions(peerId) {
    if (peerId !== undefined) identifier(peerId, 'peer id');
    return this.db.prepare('SELECT record FROM sessions ORDER BY id').all().map(row => parse(row.record)).filter(record => peerId === undefined || record.visible_peers.includes('*') || record.visible_peers.includes(peerId)).map(record => this.publicRecord(record));
  }
  advertisedRecord(record) {
    // Older v0 daemons reject a whole snapshot if a client kind is unknown.
    if (legacyAdapters.has(record.client_kind)) return { ...record, client_kind: 'other', client_adapter: record.client_kind };
    return record;
  }
  // Peers accept at most `snapshotSessions` records within `snapshotBytes`, so
  // discovery advertises the most recently active sessions: the console
  // operator, then open sessions by last activity, then closed ones. Sessions
  // left out stay enrolled and reachable at their addresses.
  createSnapshot(peerId) {
    return this.transaction(() => {
      const revision = Number(this.db.prepare('SELECT value FROM meta WHERE key=?').get('revision').value) + 1;
      const snapshot = { node_id: this.nodeId, revision, published_at: iso(this.now()), sessions: [] };
      const rank = record => record.session_id === CONSOLE_OPERATOR_ID ? 0 : record.presence === 'closed' ? 2 : 1;
      const recent = record => Date.parse(record.presence === 'closed' ? record.updated_at : record.last_seen_at) || 0;
      const records = this.listLocalSessions(peerId)
        .sort((a, b) => rank(a) - rank(b) || recent(b) - recent(a) || (a.session_id < b.session_id ? -1 : 1));
      let bytes = Buffer.byteLength(json(snapshot));
      for (const record of records) {
        if (snapshot.sessions.length >= this.limits.snapshotSessions) break;
        const advertised = this.advertisedRecord(record);
        const size = Buffer.byteLength(json(advertised)) + 1;
        if (bytes + size > this.limits.snapshotBytes) break;
        snapshot.sessions.push(advertised);
        bytes += size;
      }
      this.db.prepare('UPDATE meta SET value=? WHERE key=?').run(String(revision), 'revision'); return snapshot;
    });
  }
  applySnapshot(peerId, input) {
    identifier(peerId, 'peer id');
    if (!input || input.node_id !== peerId || peerId === this.nodeId || !Number.isSafeInteger(input.revision) || input.revision < 1 || !Array.isArray(input.sessions) || !Number.isFinite(Date.parse(input.published_at))) fail('INVALID_SNAPSHOT', 'Invalid discovery snapshot');
    if (Date.parse(input.published_at) > this.now() + 60000) fail('INVALID_SNAPSHOT', 'Snapshot publication time is in the future');
    if (input.sessions.length > this.limits.snapshotSessions || Buffer.byteLength(json(input)) > this.limits.snapshotBytes) fail('LIMIT_EXCEEDED', 'Discovery snapshot exceeds limit', 413);
    const seen = new Set();
    const sessions = input.sessions.map(record => {
      if (!record || typeof record !== 'object' || Array.isArray(record)) fail('INVALID_SNAPSHOT', 'Invalid session record');
      if ((record.coordinator_role !== undefined && record.coordinator_role !== 'main') || (record.role !== undefined && record.role !== 'main')) fail('INVALID_SNAPSHOT', 'Only main agent sessions may advertise');
      const owner = address(record.address);
      if (owner.nodeId !== peerId || owner.sessionId !== record.session_id || seen.has(record.address) || !clients.includes(record.client_kind)) fail('INVALID_SNAPSHOT', 'Invalid discovery session owner');
      seen.add(record.address);
      if (!['online', 'stale', 'closed'].includes(record.presence) || !['working', 'idle', 'unknown'].includes(record.activity)) fail('INVALID_SNAPSHOT', 'Invalid session presence');
      for (const name of ['last_seen_at', 'updated_at']) if (!Number.isFinite(Date.parse(record[name])) || Date.parse(record[name]) > this.now() + 60000) fail('INVALID_SNAPSHOT', 'Invalid session timestamp');
      if (!record.title) fail('INVALID_SNAPSHOT', 'Session title required');
      if (Buffer.byteLength(json(record)) > this.limits.sessionRecordBytes) fail('LIMIT_EXCEEDED', 'Session record too large', 413);
      const patch = sessionPatch(record);
      // Whitelist advertised fields: native IDs, tokens, and workspace paths never enter discovery.
      const capabilities = record.capabilities;
      if (!capabilities || capabilities.protocol !== PROTOCOL) fail('INVALID_SNAPSHOT', 'Invalid session capabilities');
      const clientKind = record.client_kind === 'other' && legacyAdapters.has(record.client_adapter) ? record.client_adapter : record.client_kind;
      if ((clientKind === 'human') !== (owner.sessionId === CONSOLE_OPERATOR_ID)) fail('INVALID_SNAPSHOT', 'Invalid console operator record');
      return { address: record.address, session_id: record.session_id, client_kind: clientKind, coordinator_role: 'main', title: patch.title, task_summary: patch.task_summary ?? '', project_label: patch.project_label ?? '', alias: patch.alias ?? '', tags: patch.tags ?? [], presence: record.presence, activity: record.activity, last_seen_at: record.last_seen_at, updated_at: record.updated_at, capabilities: { protocol: PROTOCOL, attachments: capabilities.attachments === true, file_bytes: this.safeLimit(capabilities.file_bytes), message_bytes: this.safeLimit(capabilities.message_bytes), attachment_count: this.safeLimit(capabilities.attachment_count), message_kinds: ['message', 'request', 'progress', 'result', 'error'], delivery_modes: ['hooks', 'poll'] } };
    });
    return this.transaction(() => {
      const previous = this.db.prepare('SELECT revision FROM snapshots WHERE peer=?').get(peerId);
      if (previous && input.revision <= previous.revision) return { applied: false };
      const snapshot = { node_id: peerId, revision: input.revision, published_at: input.published_at, sessions };
      this.db.prepare('INSERT INTO snapshots(peer,revision,record) VALUES (?,?,?) ON CONFLICT(peer) DO UPDATE SET revision=excluded.revision,record=excluded.record').run(peerId, input.revision, json(snapshot));
      return { applied: true };
    });
  }
  safeLimit(value) { return Number.isSafeInteger(value) && value >= 0 ? value : 0; }
  directorySessions() {
    const records = this.listLocalSessions().map(record => ({ ...record, node_id: this.nodeId, directory_fresh: true, published_at: iso(this.now()) }));
    for (const row of this.db.prepare('SELECT record FROM snapshots').all()) {
      const snapshot = parse(row.record), fresh = this.now() - Date.parse(snapshot.published_at) <= this.timing.cacheSeconds * 1000;
      for (const record of snapshot.sessions) records.push({ ...this.publicRecord(record), node_id: snapshot.node_id, directory_fresh: fresh, published_at: snapshot.published_at, ...(!fresh && record.presence !== 'closed' ? { presence: 'stale' } : {}) });
    }
    return records;
  }
  listSessions({ query = '', peer, client_kind, project, limit = 20 } = {}) {
    cleanText(query, 'query', 512, { allowEmpty: true });
    if (peer !== undefined) identifier(peer, 'peer id');
    if (client_kind !== undefined && !clients.includes(client_kind)) fail('INVALID_INPUT', 'Invalid client kind');
    if (!Number.isInteger(limit) || limit < 1 || limit > this.limits.snapshotSessions) fail('INVALID_INPUT', 'Invalid discovery limit');
    const records = this.directorySessions();
    const normalized = query.trim().toLowerCase(), tokens = normalized.split(/\s+/).filter(Boolean);
    const matches = records.filter(record => (!peer || record.node_id === peer) && (!client_kind || record.client_kind === client_kind) && (!project || record.project_label === project)).map(record => {
      const fields = ['alias', 'title', 'task_summary', 'project_label', 'tags'];
      const text = Object.fromEntries(fields.map(field => [field, (Array.isArray(record[field]) ? record[field].join(' ') : record[field] ?? '').toLowerCase()]));
      const matching = fields.filter(field => normalized && (text[field].includes(normalized) || tokens.every(token => text[field].includes(token))));
      const allText = fields.map(field => text[field]).join(' ');
      if (normalized && !tokens.every(token => allText.includes(token))) return null;
      const score = !normalized ? 0 : text.alias === normalized ? 100 : text.title === normalized ? 90 : matching.includes('title') ? 70 : matching.includes('task_summary') ? 50 : 30;
      return { ...record, fresh: record.directory_fresh && record.presence === 'online', match: { score, fields: matching } };
    }).filter(Boolean).sort((a, b) => b.match.score - a.match.score || Number(b.fresh) - Number(a.fresh) || Number(b.activity === 'working') - Number(a.activity === 'working') || a.address.localeCompare(b.address));
    return { sessions: matches.slice(0, limit), truncated: matches.length > limit };
  }
  createGroup(id, { title, members } = {}) {
    const owner = this.getSession(id);
    if (!Array.isArray(members) || members.length >= MAX_GROUP_MEMBERS) fail('INVALID_INPUT', `Provide up to ${MAX_GROUP_MEMBERS - 1} other member addresses`);
    cleanText(title, 'group title', 80);
    for (const member of members) address(member);
    const roster = { nonce: randomUUID(), title, members: [...new Set([owner.address, ...members])].sort() };
    const group = groupRoster({ ...roster, id: groupId(roster) });
    this.rememberGroup(id, group);
    return group;
  }
  rememberGroup(owner, { id, nonce, title, members }) {
    if (this.db.prepare('SELECT 1 FROM chat_groups WHERE owner=? AND id=?').get(owner, id)) return;
    if (this.db.prepare('SELECT count(*) AS n FROM chat_groups WHERE owner=?').get(owner).n >= MAX_SESSION_GROUPS) {
      fail('GROUP_LIMIT', 'Session group limit reached; forget an unused group and try again', 507, true);
    }
    this.db.prepare('INSERT INTO chat_groups(owner,id,roster) VALUES (?,?,?)').run(owner, id, json({ id, nonce, title, members }));
  }
  listGroups(owner) {
    return { groups: this.db.prepare('SELECT roster FROM chat_groups WHERE owner=? ORDER BY rowid').all(owner).map(row => parse(row.roster)) };
  }
  getGroup(owner, id) {
    const row = this.db.prepare('SELECT roster FROM chat_groups WHERE owner=? AND id=?').get(owner, identifier(id, 'group ID'));
    if (!row) fail('NOT_FOUND', 'Group not found for this session', 404);
    return parse(row.roster);
  }
  forgetGroup(owner, id) {
    const result = this.db.prepare('DELETE FROM chat_groups WHERE owner=? AND id=?').run(owner, identifier(id, 'group ID'));
    if (!result.changes) fail('NOT_FOUND', 'Group not found for this session', 404);
    return { id, forgotten: true };
  }
  // Attachment bytes outlive the queue row that brought them: each stored file
  // stays, whatever happens to its messages, until the user clears it.
  createFileDirectory() {
    this.db.exec('CREATE INDEX IF NOT EXISTS attachment_hash ON attachments(hash)');
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachment_files'").get()) return;
    this.transaction(() => {
      this.db.exec(`CREATE TABLE attachment_files (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, filename TEXT NOT NULL, media_type TEXT NOT NULL, last_used INTEGER NOT NULL)`);
      const rows = this.db.prepare(`SELECT a.descriptor, json_extract(m.envelope,'$.created_at') AS created_at FROM attachments a JOIN messages m ON m.key=a.message_key`).all();
      for (const row of rows) this.rememberFile(parse(row.descriptor), Date.parse(row.created_at));
    });
  }
  rememberFile(item, usedAt) {
    this.db.prepare(`INSERT INTO attachment_files(hash,bytes,filename,media_type,last_used) VALUES (?,?,?,?,?)
      ON CONFLICT(hash) DO UPDATE SET last_used=max(last_used,excluded.last_used)`).run(item.sha256, item.size_bytes, item.filename, item.media_type, usedAt);
  }
  autoClearDays() {
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(AUTO_CLEAR_KEY);
    return row ? Number(row.value) : null;
  }
  setAutoClearDays(days) {
    if (days === null) this.db.prepare('DELETE FROM meta WHERE key=?').run(AUTO_CLEAR_KEY);
    else this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(AUTO_CLEAR_KEY, String(clearDays(days)));
    this.#lastAutoClear = -Infinity;
  }
  clearableFiles(days) {
    const now = this.now();
    return this.db.prepare(`SELECT f.hash,f.bytes FROM attachment_files f WHERE f.last_used<=? AND NOT ${FILE_IN_USE}`).all(now - clearDays(days) * DAY_MS, now);
  }
  attachmentUsage(days) {
    const sum = rows => ({ files: rows.length, bytes: rows.reduce((total, row) => total + row.bytes, 0) });
    return { ...sum(this.db.prepare('SELECT bytes FROM attachment_files').all()), auto_clear_days: this.autoClearDays(), clearable: { days, ...sum(this.clearableFiles(days)) } };
  }
  // Remove stored files last used at least this many days ago. Messages keep the
  // file's name and size. The records go first, so a crash in between leaves
  // only unlisted files, which the next startup sweeps.
  clearAttachments(days) {
    const rows = this.transaction(() => {
      const found = this.clearableFiles(days), remove = this.db.prepare('DELETE FROM attachment_files WHERE hash=?');
      for (const row of found) remove.run(row.hash);
      return found;
    });
    for (const row of rows) {
      try { unlinkSync(join(this.blobDir, row.hash)); } catch (error) { if (error.code !== 'ENOENT') this.#sweepBlobs = true; }
    }
    return { files: rows.length, bytes: rows.reduce((total, row) => total + row.bytes, 0) };
  }
  hostBytes() {
    let bytes = 0;
    for (const name of readdirSync(this.blobDir)) { const stat = lstatSync(join(this.blobDir, name)); if (stat.isFile() && !stat.isSymbolicLink()) bytes += stat.size; }
    return bytes;
  }
  sessionBytes(id) { return this.db.prepare('SELECT coalesce(sum(a.bytes),0) AS n FROM attachments a JOIN messages m ON m.key=a.message_key WHERE m.owner=?').get(id).n; }
  reserveBytes(id, total, physicalBytes = total, copies = 1) {
    this.getSession(id);
    if (!Number.isSafeInteger(total) || total < 0 || total > this.limits.messageBytes || !Number.isInteger(copies) || copies < 1 || copies >= MAX_GROUP_MEMBERS) {
      fail('LIMIT_EXCEEDED', 'Invalid transfer reservation size', 413);
    }
    const logicalBytes = total * copies;
    const reservation = randomUUID();
    this.db.prepare('INSERT INTO reservations(id,session,bytes,host_bytes,created) VALUES (?,?,?,?,?)').run(reservation, id, logicalBytes, physicalBytes, this.now());
    return reservation;
  }
  releaseReservation(id) { if (id !== undefined) this.db.prepare('DELETE FROM reservations WHERE id=?').run(identifier(id, 'reservation id')); }
  messageKey(direction, envelope) { return `${direction}:${envelope.from}:${envelope.id}`; }
  descriptors(row) { return this.db.prepare('SELECT descriptor FROM attachments WHERE message_key=? ORDER BY id').all(row.key).map(item => parse(item.descriptor)); }
  receipt(row) {
    const envelope = parse(row.envelope);
    const routing = Object.fromEntries(['conversation_id', 'from', 'to', 'kind', 'reply_to', 'created_at', 'expires_at', 'group'].filter(key => envelope[key] !== undefined).map(key => [key, envelope[key]]));
    const attachments = this.descriptors(row);
    return { ...routing, id: row.id, status: row.status, attachment_ids: attachments.map(item => item.id), attachments, retain_until: iso(row.retain), attempts: row.attempts, next_attempt_at: iso(row.next_attempt), ...(row.error ? { error: parse(row.error) } : {}), ...(row.acknowledged ? { acknowledged_at: iso(row.acknowledged) } : {}) };
  }
  checkDuplicate(direction, envelope) {
    if (!['outbox', 'inbox'].includes(direction)) fail('INVALID_INPUT', 'Invalid message direction');
    validateEnvelope(envelope, this.limits);
    const owner = address(direction === 'outbox' ? envelope.from : envelope.to);
    if (owner.nodeId !== this.nodeId) fail('FORBIDDEN', 'Message owner must belong to this node', 403);
    this.getSession(owner.sessionId);
    const key = this.messageKey(direction, envelope);
    const digest = createHash('sha256').update(canonicalJson(envelope)).digest('hex');
    const previous = this.db.prepare('SELECT * FROM messages WHERE key=?').get(key);
    if (previous) {
      if (previous.digest !== digest) fail('CONFLICT', 'Message ID already belongs to different content', 409);
      if (previous.retain <= this.now()) fail('MESSAGE_EXPIRED', 'Message retention has ended', 410);
      this.expireStatus(previous);
      return this.receipt(previous);
    }
    const tombstone = this.db.prepare('SELECT * FROM tombstones WHERE key=?').get(key);
    if (tombstone) {
      if (tombstone.digest !== digest) fail('CONFLICT', 'Message ID already belongs to different content', 409);
      // A sender retrying an upload whose history was evicted gets the final
      // receipt rather than a rejection for mail that was in fact delivered.
      if (direction === 'inbox') return parse(tombstone.receipt);
      fail('MESSAGE_EXPIRED', 'Message retention has ended', 410);
    }
    return null;
  }
  putMessage({ envelope, ...options }) {
    return this.putMessages({ ...options, envelopes: [envelope] })[0];
  }
  putMessages({ direction, envelopes, stagedAttachments = [], reservationId }) {
    if (!['outbox', 'inbox'].includes(direction)) fail('INVALID_INPUT', 'Invalid message direction');
    const first = envelopes[0];
    if (envelopes.length > 1 && direction !== 'outbox') fail('INVALID_INPUT', 'Only outbox messages can be batched');
    validateEnvelope(first, this.limits);
    const ownerAddress = address(direction === 'outbox' ? first.from : first.to);
    if (ownerAddress.nodeId !== this.nodeId) fail('FORBIDDEN', 'Message owner must belong to this node', 403);
    const owner = this.getSession(ownerAddress.sessionId);
    const source = address(first.from);
    if (direction === 'inbox' && source.nodeId !== this.nodeId && !owner.visible_peers.includes('*') && !owner.visible_peers.includes(source.nodeId)) fail('FORBIDDEN', 'Session is not visible to sender', 403);
    const manifest = first.attachments ?? [], total = manifest.reduce((sum, item) => sum + item.size_bytes, 0);
    for (const envelope of envelopes) {
      if (envelope.from !== first.from || canonicalJson(envelope.attachments ?? []) !== canonicalJson(manifest)) fail('INVALID_INPUT', 'Batched messages must share a sender and attachment manifest');
      const existing = this.checkDuplicate(direction, envelope);
      if (existing) {
        if (envelopes.length > 1) fail('CONFLICT', 'Group delivery ID already exists', 409);
        this.releaseReservation(reservationId); this.cleanupStaged(stagedAttachments);
        return [existing];
      }
      validateAdmissionTime(envelope, this.now(), this.timing.maxTtlSeconds);
    }
    if (manifest.length !== stagedAttachments.length) fail('INCOMPLETE_MESSAGE', 'Every attachment must be staged', 400);
    const stagedIds = new Set();
    for (const item of stagedAttachments) {
      if (stagedIds.has(item.id)) fail('INCOMPLETE_MESSAGE', 'Duplicate staged attachment');
      stagedIds.add(item.id);
      const expected = manifest.find(descriptor => descriptor.id === item.id);
      if (!expected || canonicalJson(expected) !== canonicalJson(Object.fromEntries(Object.keys(expected).map(field => [field, item[field]])))) fail('INCOMPLETE_MESSAGE', 'Staged attachment manifest mismatch');
      this.attachmentSource(item);
      const fd = verifyFile(item.path, expected); closeSync(fd);
    }
    let ownReservation = false;
    if (!reservationId) {
      const physicalBytes = stagedAttachments.reduce((sum, item) => sum + (resolve(item.path) === join(this.blobDir, item.sha256) ? 0 : item.size_bytes), 0);
      reservationId = this.reserveBytes(owner.session_id, total, physicalBytes, envelopes.length);
      ownReservation = true;
    }
    try {
      const reserved = this.db.prepare('SELECT * FROM reservations WHERE id=?').get(reservationId);
      if (!reserved || reserved.session !== owner.session_id || reserved.bytes !== total * envelopes.length) fail('INVALID_RESERVATION', 'Invalid attachment reservation');
      return this.transaction(() => {
        if (direction === 'inbox' && first.group && first.group.version !== 1) this.rememberGroup(owner.session_id, first.group);
        for (const item of stagedAttachments) { this.promote(item); this.rememberFile(item, this.now()); }
        const insertMessage = this.db.prepare('INSERT INTO messages(key,id,sender,owner,direction,envelope,digest,status,expires,retain,next_attempt) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
        const insertAttachment = this.db.prepare('INSERT INTO attachments(message_key,id,hash,bytes,descriptor) VALUES (?,?,?,?,?)');
        const selectMessage = this.db.prepare('SELECT * FROM messages WHERE key=?');
        const status = direction === 'outbox' ? 'queued' : 'persisted_remote';
        const receipts = envelopes.map(envelope => {
          const key = this.messageKey(direction, envelope), digest = createHash('sha256').update(canonicalJson(envelope)).digest('hex');
          const expires = Date.parse(envelope.expires_at);
          insertMessage.run(key, envelope.id, envelope.from, owner.session_id, direction, json(envelope), digest, status, expires, expires + this.timing.retentionSeconds * 1000, this.now());
          for (const item of manifest) insertAttachment.run(key, item.id, item.sha256, item.size_bytes, json(item));
          return this.receipt(selectMessage.get(key));
        });
        this.releaseReservation(reservationId);
        return receipts;
      });
    } catch (error) {
      // A rolled-back commit can leave promoted files that no record lists.
      this.#sweepBlobs = true;
      if (ownReservation) this.releaseReservation(reservationId);
      if (['ENOSPC', 'EDQUOT', 'EIO'].includes(error.code) || error.errcode === 13) fail('STORAGE_UNAVAILABLE', 'Unable to durably store message bytes', 507, true);
      throw error;
    }
  }
  stagingPath(path) {
    if (typeof path !== 'string' || dirname(resolve(path)) !== this.stagingDir || realpathSync(dirname(path)) !== realpathSync(this.stagingDir)) fail('UNSAFE_PATH', 'Attachment path must be within private staging');
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) fail('UNSAFE_PATH', 'Staged attachment must be a regular file');
    return path;
  }
  attachmentSource(item) {
    if (typeof item.path === 'string' && resolve(item.path) === join(this.blobDir, item.sha256)) {
      const stat = lstatSync(item.path);
      if (!stat.isFile() || stat.isSymbolicLink()) fail('UNSAFE_PATH', 'Stored attachment must be a regular file');
      return item.path;
    }
    return this.stagingPath(item.path);
  }
  cleanupStaged(items) { for (const item of items) { try { unlinkSync(this.stagingPath(item.path)); } catch {} } }
  promote(item) {
    const destination = join(this.blobDir, item.sha256);
    if (resolve(item.path) === destination) { const fd = verifyFile(destination, item); closeSync(fd); return; }
    try {
      lstatSync(destination);
      const fd = verifyFile(destination, item); closeSync(fd); unlinkSync(item.path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const fd = verifyFile(item.path, item); try { fsyncSync(fd); } finally { closeSync(fd); }
      chmodSync(item.path, 0o600); renameSync(item.path, destination); syncDirectory(this.blobDir); syncDirectory(this.stagingDir);
    }
  }
  findMessage(id, messageId, direction) {
    this.getSession(id); identifier(messageId, 'message id');
    const rows = this.db.prepare(`SELECT * FROM messages WHERE owner=? AND id=?${direction ? ' AND direction=?' : ''}`).all(...(direction ? [id, messageId, direction] : [id, messageId]));
    if (!rows.length) fail('NOT_FOUND', 'Message not found', 404);
    // Same-host delivery owns inbox and outbox only if a session messages itself.
    if (rows.length > 1 && new Set(rows.map(row => row.sender)).size > 1) fail('AMBIGUOUS_MESSAGE', 'Message ID is ambiguous; sender IDs must be globally unique', 409);
    return rows.find(row => row.direction === 'inbox') ?? rows[0];
  }
  groupReplyId(owner, groupId, messageId) {
    const rows = this.db.prepare(`SELECT id, sender, json_extract(envelope,'$.group.message_id') AS logical_id FROM messages
      WHERE owner=? AND retain>? AND json_extract(envelope,'$.group.id')=?
      AND (id=? OR json_extract(envelope,'$.group.message_id')=?)`)
      .all(owner, this.now(), groupId, messageId, messageId);
    if (!rows.length) fail('NOT_FOUND', 'Reply target is not a retained message in this group', 404);
    const byDeliveryId = rows.filter(row => row.id === messageId);
    const matches = byDeliveryId.length ? byDeliveryId : rows;
    if (new Set(matches.map(row => `${row.sender}:${row.logical_id}`)).size > 1) fail('AMBIGUOUS_MESSAGE', 'Group reply ID is ambiguous. Use the individual delivery ID.', 409);
    return matches[0].logical_id;
  }
  groupOutboxRows(owner, messageId) {
    return this.db.prepare(`SELECT * FROM messages WHERE owner=? AND direction='outbox' AND retain>?
      AND json_extract(envelope,'$.group.message_id')=? ORDER BY rowid`).all(owner, this.now(), messageId);
  }
  groupMessageStatus(owner, messageId) {
    const rows = this.groupOutboxRows(owner, messageId);
    if (!rows.length) return null;
    const envelope = parse(rows[0].envelope);
    const { from, group, kind, conversation_id, created_at, expires_at, attachments } = envelope;
    const byRecipient = new Map();
    for (const row of rows) {
      this.expireStatus(row);
      const to = parse(row.envelope).to;
      byRecipient.set(to, {
        to, id: row.id, status: row.status, attempts: row.attempts, retain_until: iso(row.retain),
        next_attempt_at: iso(row.next_attempt),
        ...(row.error ? { error: parse(row.error) } : {}),
        ...(row.acknowledged ? { acknowledged_at: iso(row.acknowledged) } : {}),
      });
    }
    const deliveries = group.members.filter(member => member !== from).map(to => byRecipient.get(to) ?? { to, status: 'retention_ended' });
    const status = deliveries.every(delivery => delivery.status === deliveries[0].status) ? deliveries[0].status : 'mixed';
    return {
      id: messageId, conversation_id, from, kind, created_at, expires_at, group, status, attachments,
      attachment_ids: attachments.map(item => item.id), retain_until: iso(Math.max(...rows.map(row => row.retain))), deliveries,
    };
  }
  // Peers cannot send from this node's address, and only the signed-in
  // console can post as its operator, so this mail was written by the user.
  fromUser(envelope) { return envelope.from === `${this.nodeId}/${CONSOLE_OPERATOR_ID}`; }
  receive(id, { limit = 20, leaseSeconds = 60 } = {}) {
    this.getSession(id);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) fail('INVALID_INPUT', 'Invalid inbox limit or lease duration');
    this.maintenance();
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM messages WHERE owner=? AND direction='inbox' AND status='persisted_remote' AND (lease IS NULL OR lease<=?) AND expires>? ORDER BY rowid LIMIT ?").all(id, this.now(), this.now(), limit);
      const messages = rows.map(row => {
        const token = secret(), lease = Math.min(row.expires, this.now() + leaseSeconds * 1000);
        this.db.prepare('UPDATE messages SET lease=?,delivery_token=?,announced=1 WHERE key=?').run(lease, token, row.key);
        // Envelopes may carry unknown fields, so only this host sets from_user.
        const { from_user: _, ...envelope } = parse(row.envelope);
        return { ...envelope, ...(this.fromUser(envelope) ? { from_user: true } : {}),
          delivery_token: token, lease_until: iso(lease), retain_until: iso(row.retain) };
      });
      return { messages };
    });
  }
  nextInboxLease(id) {
    // A lease that ends at message expiry can never make the message deliverable again.
    return this.db.prepare(`SELECT min(lease) AS next FROM messages
      WHERE owner=? AND direction='inbox' AND status='persisted_remote' AND lease<expires AND expires>?`)
      .get(id, this.now()).next;
  }
  ack(id, messageId, token) {
    return this.transaction(() => {
      const row = this.findMessage(id, messageId, 'inbox');
      if (typeof token !== 'string' || !token || token !== row.delivery_token) fail('INVALID_DELIVERY_TOKEN', 'Invalid delivery token', 409);
      if (row.status === 'acknowledged') return this.receipt(row);
      if (row.status !== 'persisted_remote' || row.lease <= this.now() || row.expires <= this.now()) fail('LEASE_EXPIRED', 'Delivery lease has expired', 409);
      return this.acknowledgeInboxRow(row);
    });
  }
  acknowledgeInboxRow(row) {
    const now = this.now();
    this.db.prepare("UPDATE messages SET status='acknowledged',acknowledged=?,retain=?,lease=NULL WHERE key=?").run(now, now + this.timing.retentionSeconds * 1000, row.key);
    return this.receipt(this.db.prepare('SELECT * FROM messages WHERE key=?').get(row.key));
  }
  ackInline(id, ref) {
    if (typeof ref !== 'string' || !INLINE_REF.test(ref)) fail('INVALID_INPUT', 'Invalid inline message reference');
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM messages WHERE owner=? AND direction='inbox' AND digest=?").get(id, ref);
      if (!row || (!row.inline_notified && !this.codexClaim(id)?.refs.includes(ref))) fail('NOT_FOUND', 'Inline message not found', 404);
      if (row.status === 'acknowledged') return this.receipt(row);
      if (row.status !== 'persisted_remote' || row.expires <= this.now()) fail('MESSAGE_EXPIRED', 'Message delivery TTL expired', 410);
      return this.acknowledgeInboxRow(row);
    });
  }
  expireStatus(row) {
    if (row.expires <= this.now() && ['queued', 'retry', 'persisted_remote'].includes(row.status)) {
      this.db.prepare("UPDATE messages SET status='expired',lease=NULL WHERE key=?").run(row.key);
      row.status = 'expired'; row.lease = null;
    }
  }
  messageStatus(id, messageId) {
    identifier(messageId, 'message id');
    const group = this.groupMessageStatus(id, messageId);
    if (group) return group;
    const row = this.findMessage(id, messageId); this.expireStatus(row); return this.receipt(row);
  }
  recipientClosed(to) {
    const { nodeId, sessionId } = address(to);
    if (nodeId === this.nodeId) return this.findSession(sessionId)?.presence === 'closed';
    const row = this.db.prepare('SELECT record FROM snapshots WHERE peer=?').get(nodeId);
    return !!row && parse(row.record).sessions.some(record => record.address === to && record.presence === 'closed');
  }
  // Mail for a closed session waits for it to resume. Tell the sender, whose
  // copy otherwise looks the same as one an open session has yet to read.
  markClosedRecipients(result) {
    const mark = delivery => ['queued', 'retry', 'persisted_remote'].includes(delivery.status) && delivery.to
      && address(result.from).nodeId === this.nodeId && this.recipientClosed(delivery.to) ? { ...delivery, recipient_closed: true } : delivery;
    return result.deliveries ? { ...result, deliveries: result.deliveries.map(mark) } : mark(result);
  }
  // Per-recipient outcomes of a group message sent from this host.
  groupDeliveries(from, messageId) {
    const { nodeId, sessionId } = address(from);
    if (nodeId !== this.nodeId) return [];
    // The outbox copy learns of a read at its next receipt poll, up to minutes
    // later. A recipient on this host has the current status in its inbox copy.
    const inbox = this.db.prepare("SELECT status FROM messages WHERE direction='inbox' AND sender=? AND id=?");
    const live = this.groupOutboxRows(sessionId, messageId).map(row => (
      { to: parse(row.envelope).to, status: inbox.get(from, row.id)?.status ?? row.status }));
    return [...live, ...this.history.undelivered(from, messageId)];
  }
  getReceipt(peerId, messageId) {
    identifier(peerId, 'peer id'); identifier(messageId, 'message id');
    const rows = this.db.prepare("SELECT * FROM messages WHERE direction='inbox' AND id=?").all(messageId).filter(row => address(row.sender).nodeId === peerId);
    if (rows.length > 1) fail('AMBIGUOUS_MESSAGE', 'Message ID is ambiguous', 409);
    if (!rows.length) {
      // Evicted or expired history still answers the sender's receipt poll,
      // so its outbox copy settles instead of polling until TTL.
      const tombstones = this.db.prepare("SELECT receipt,sender FROM tombstones WHERE key LIKE 'inbox:%' AND id=? AND until_at>?").all(messageId, this.now()).filter(row => address(row.sender).nodeId === peerId);
      if (tombstones.length === 1) return parse(tombstones[0].receipt);
      if (tombstones.length > 1) fail('AMBIGUOUS_MESSAGE', 'Message ID is ambiguous', 409);
      fail('NOT_FOUND', 'Receipt not found', 404);
    }
    const row = rows[0];
    this.expireStatus(row);
    return this.receipt(row);
  }
  // Stored files are content-addressed; the console operator can already read
  // every local conversation, so it may fetch any file still on this host.
  attachmentBlob(hash) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) fail('INVALID_INPUT', 'Invalid attachment hash');
    const row = this.db.prepare('SELECT filename,media_type FROM attachment_files WHERE hash=?').get(hash);
    if (!row) fail('NOT_FOUND', 'Attachment is not stored on this host', 404);
    const path = join(this.blobDir, hash);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink()) fail('NOT_FOUND', 'Attachment is not stored on this host', 404);
    return { path, filename: row.filename, media_type: row.media_type, size_bytes: stat.size };
  }
  attachment(id, messageId, attachmentId) {
    identifier(messageId, 'message id');
    const row = this.groupOutboxRows(id, messageId)[0] ?? this.findMessage(id, messageId);
    identifier(attachmentId, 'attachment id');
    const item = this.db.prepare('SELECT descriptor FROM attachments WHERE message_key=? AND id=?').get(row.key, attachmentId);
    if (!item || row.retain <= this.now()) fail('NOT_FOUND', 'Attachment not found or retention ended', 404);
    const descriptor = parse(item.descriptor), path = join(this.blobDir, descriptor.sha256);
    if (!lstatSync(path, { throwIfNoEntry: false })) fail('ATTACHMENT_CLEARED', 'The user cleared this attachment from this host', 410);
    const fd = verifyFile(path, descriptor); closeSync(fd);
    return { ...descriptor, path, retain_until: iso(row.retain) };
  }
  pendingNotice(id, { event, stop_hook_active = false, inline = false } = {}) {
    const recipient = this.getSession(id);
    const empty = () => inline ? { messages: [] } : emptyNotice();
    if (inline && (recipient.client_kind !== 'codex' || recipient.coordinator_role !== 'main' || this.codexClaim(id))) return empty();
    if (!['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop'].includes(event)) return empty();
    return this.transaction(() => {
      const session = this.db.prepare('SELECT last_notice,stop_used FROM sessions WHERE id=?').get(id);
      if (event === 'PostToolUse' && this.now() - session.last_notice < this.timing.hookThrottleSeconds * 1000) return empty();
      if (event === 'Stop' && (stop_hook_active || session.stop_used)) return empty();
      if (inline) {
        const batch = this.codexNoticeRows(id, { hook: true });
        if (!batch.length) return empty();
        const mark = this.db.prepare('UPDATE messages SET announced=1,inline_notified=?,wake_notified=max(wake_notified,?) WHERE key=?');
        for (const { key, message } of batch) {
          const fullBody = Number(!message.text_omitted);
          mark.run(fullBody, fullBody, key);
        }
        this.db.prepare('UPDATE sessions SET last_notice=?,stop_used=? WHERE id=?').run(this.now(), event === 'Stop' ? 1 : session.stop_used, id);
        return { messages: batch.map(item => item.message) };
      }
      const rows = this.db.prepare("SELECT * FROM messages WHERE owner=? AND direction='inbox' AND status='persisted_remote' AND announced=0 AND inline_notified=0 AND expires>? AND (lease IS NULL OR lease<=?) ORDER BY rowid LIMIT 100").all(id, this.now(), this.now());
      if (!rows.length) return empty();
      const mark = this.db.prepare('UPDATE messages SET announced=1 WHERE key=?');
      for (const row of rows) mark.run(row.key);
      this.db.prepare('UPDATE sessions SET last_notice=?,stop_used=? WHERE id=?').run(this.now(), event === 'Stop' ? 1 : session.stop_used, id);
      return { message_ids: rows.map(row => row.id), attachment_count: rows.reduce((sum, row) => sum + this.descriptors(row).length, 0) };
    });
  }
  codexClaim(owner) {
    const claim = this.#codexClaims.get(owner);
    if (claim && claim.expires <= this.now()) { this.#codexClaims.delete(owner); return undefined; }
    return claim;
  }
  codexNoticeRows(owner, { hook = false } = {}) {
    const now = this.now();
    const rows = this.db.prepare(`SELECT key,envelope,digest FROM messages WHERE owner=? AND direction='inbox'
      AND status='persisted_remote' AND inline_notified=0 AND expires>? AND (lease IS NULL OR lease<=?)
      ${hook ? 'AND announced=0' : ''} ORDER BY rowid LIMIT ?`).all(owner, now, now, CODEX_NOTICE_COUNT);
    const entries = [];
    const limit = hook ? CODEX_HOOK_MAIL_BYTES : CODEX_WAKE_MAIL_BYTES;
    let bytes = 2, directory;
    for (const row of rows) {
      const envelope = parse(row.envelope);
      let sender;
      if (address(envelope.from).sessionId === CONSOLE_OPERATOR_ID) {
        directory ??= this.directorySessions();
        const operator = directory.find(record => record.address === envelope.from && record.client_kind === 'human');
        sender = { kind: this.fromUser(envelope) ? 'user' : 'human', name: operator?.title || 'Host operator' };
      }
      let message = codexMailRecord({ ...envelope, sender, inline_ref: row.digest, text: envelope.body.text, attachments: envelope.attachments ?? [] });
      let size = Buffer.byteLength(codexMailJson(message));
      if (hook && size + 2 > limit) {
        message = codexMailRecord({ ...message, attachments: [], mentioned: undefined, text_omitted: true });
        size = Buffer.byteLength(codexMailJson(message));
      }
      if (bytes + size + Number(entries.length > 0) > limit) break;
      bytes += size + Number(entries.length > 0);
      entries.push({ key: row.key, message });
    }
    return entries;
  }
  hasCodexNotice(owner) {
    if (this.codexClaim(owner)) return false;
    const now = this.now();
    return !!this.db.prepare(`SELECT 1 FROM messages WHERE owner=? AND direction='inbox'
      AND status='persisted_remote' AND inline_notified=0 AND expires>? AND (lease IS NULL OR lease<=?) LIMIT 1`).get(owner, now, now);
  }
  claimCodexNotice(owner) {
    if (this.codexClaim(owner)) return { messages: [] };
    const batch = this.codexNoticeRows(owner);
    if (!batch.length) return { messages: [] };
    const now = this.now();
    for (const [recipient, claim] of this.#codexClaims) if (claim.expires <= now) this.#codexClaims.delete(recipient);
    const claim_id = randomUUID();
    const messages = batch.map(item => item.message);
    this.#codexClaims.set(owner, { id: claim_id, refs: messages.map(item => item.inline_ref), expires: now + 60_000 });
    return { claim_id, messages };
  }
  completeCodexNotice(owner, claimId, queued) {
    const claim = this.codexClaim(owner);
    if (claim?.id !== claimId) return { marked: 0 };
    let marked = 0;
    if (queued) {
      marked = this.db.prepare(`UPDATE messages SET inline_notified=1,wake_notified=1 WHERE owner=? AND direction='inbox'
        AND inline_notified=0 AND digest IN (${claim.refs.map(() => '?').join(',')})`).run(owner, ...claim.refs).changes;
    }
    this.#codexClaims.delete(owner);
    return { marked };
  }
  pendingWakeIds(owner) {
    const now = this.now();
    const rows = this.db.prepare(`SELECT digest FROM messages WHERE owner=? AND direction='inbox'
      AND status='persisted_remote' AND wake_notified=0 AND expires>? AND (lease IS NULL OR lease<=?)
      ORDER BY rowid LIMIT 100`).all(owner, now, now);
    return { wake_ids: rows.map(row => row.digest) };
  }
  listCodexWakeSessions() {
    const now = this.now();
    return this.db.prepare(`SELECT s.id AS session_id FROM sessions s
      WHERE s.client='codex' AND json_extract(s.record,'$.coordinator_role')='main'
        AND EXISTS (SELECT 1 FROM messages m WHERE m.owner=s.id AND m.direction='inbox'
          AND m.status='persisted_remote' AND m.inline_notified=0 AND m.expires>? AND (m.lease IS NULL OR m.lease<=?))
      ORDER BY s.id`).all(now, now);
  }
  markWakeIds(owner, ids) {
    if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) {
      fail('INVALID_INPUT', 'Invalid Codex wake notice IDs');
    }
    if (!ids.length) return { marked: 0 };
    const result = this.db.prepare(`UPDATE messages SET wake_notified=1 WHERE owner=? AND direction='inbox'
      AND wake_notified=0 AND digest IN (${ids.map(() => '?').join(',')})`).run(owner, ...ids);
    return { marked: result.changes };
  }
  dueOutbox(limit = 20) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('INVALID_INPUT', 'Invalid outbox limit');
    return this.db.prepare("SELECT * FROM messages WHERE direction='outbox' AND status IN ('queued','retry','persisted_remote') AND next_attempt<=? AND expires>? ORDER BY next_attempt,rowid LIMIT ?").all(this.now(), this.now(), limit).map(row => ({ ...parse(row.envelope), attempts: row.attempts, next_attempt_at: iso(row.next_attempt), status: row.status }));
  }
  setDeliveryResult(messageId, { status, error, retryAt } = {}) {
    identifier(messageId, 'message id');
    if (!['queued', 'retry', 'persisted_remote', 'acknowledged', 'rejected', 'expired'].includes(status)) fail('INVALID_INPUT', 'Invalid delivery status');
    const rows = this.db.prepare("SELECT * FROM messages WHERE direction='outbox' AND id=?").all(messageId);
    if (!rows.length) fail('NOT_FOUND', 'Outbox message not found', 404);
    if (rows.length > 1) fail('AMBIGUOUS_MESSAGE', 'Outbox message ID is ambiguous', 409);
    const row = rows[0];
    if (['acknowledged', 'expired', 'rejected'].includes(row.status)) return this.receipt(row);
    const attempt = row.attempts + 1;
    let next = retryAt === undefined ? this.now() + (status === 'persisted_remote' ? 30000 : Math.min(300000, 1000 * 2 ** Math.min(attempt - 1, 12))) : typeof retryAt === 'number' ? retryAt : Date.parse(retryAt);
    if (!Number.isFinite(next)) fail('INVALID_INPUT', 'Invalid retry timestamp');
    next = Math.max(this.now(), next);
    const terminal = ['acknowledged', 'expired', 'rejected'].includes(status);
    // Delivery errors are metadata, never copied peer payloads or credentials.
    const safeError = error ? { code: typeof error === 'string' ? error.slice(0, 80) : typeof error.code === 'string' ? error.code.slice(0, 80) : 'DELIVERY_FAILED', message: typeof error.message === 'string' ? error.message.slice(0, 512) : 'Delivery failed', retryable: error.retryable === true } : null;
    this.db.prepare('UPDATE messages SET status=?,attempts=?,next_attempt=?,error=?,retain=?,acknowledged=? WHERE key=?').run(status, attempt, next, safeError ? json(safeError) : null, terminal ? this.now() + this.timing.retentionSeconds * 1000 : row.retain, status === 'acknowledged' ? this.now() : null, row.key);
    return this.receipt(this.db.prepare('SELECT * FROM messages WHERE key=?').get(row.key));
  }
  // Move a settled message out of the delivery queue: its conversation copy is
  // archived (compressed, without a count limit) and a tombstone still answers
  // duplicate uploads and receipt polls.
  retire(row) {
    this.history.archive(row);
    this.db.prepare('INSERT OR REPLACE INTO tombstones(key,id,sender,digest,receipt,until_at) VALUES (?,?,?,?,?,?)').run(row.key, row.id, row.sender, row.digest, json(this.receipt(row)), this.now() + 30 * 86400000);
    this.db.prepare('DELETE FROM messages WHERE key=?').run(row.key);
  }
  maintenance() {
    const timestamp = this.now();
    const deleted = this.transaction(() => {
      this.db.prepare("UPDATE messages SET status='expired',lease=NULL WHERE status IN ('queued','retry','persisted_remote') AND expires<=?").run(timestamp);
      this.db.prepare("UPDATE messages SET lease=NULL,delivery_token=NULL,announced=0 WHERE status='persisted_remote' AND lease<=?").run(timestamp);
      this.db.prepare('DELETE FROM reservations WHERE created<?').run(timestamp - 3600000);
      const rows = this.db.prepare('SELECT * FROM messages WHERE retain<=?').all(timestamp);
      for (const row of rows) this.retire(row);
      this.db.prepare('DELETE FROM tombstones WHERE until_at<=?').run(timestamp);
      return rows.length;
    });
    let blobs = 0, staging = 0;
    const days = this.autoClearDays();
    if (days !== null && timestamp - this.#lastAutoClear >= AUTO_CLEAR_INTERVAL_MS) {
      this.#lastAutoClear = timestamp;
      blobs += this.clearAttachments(days).files;
    }
    // Unlisted files come only from a crash or a failed commit.
    if (this.#sweepBlobs) {
      this.#sweepBlobs = false;
      const listed = new Set(this.db.prepare('SELECT hash FROM attachment_files').all().map(row => row.hash));
      for (const name of readdirSync(this.blobDir)) {
        if (!listed.has(name)) { unlinkSync(join(this.blobDir, name)); blobs++; }
      }
    }
    for (const name of readdirSync(this.stagingDir)) {
      const path = join(this.stagingDir, name), stat = lstatSync(path);
      if (stat.mtimeMs < timestamp - 3600000 && !stat.isDirectory()) { unlinkSync(path); staging++; }
    }
    return { messages_deleted: deleted, blobs_deleted: blobs, staging_deleted: staging };
  }
  stats() {
    return { blob_bytes: this.hostBytes(), reserved_bytes: this.db.prepare('SELECT coalesce(sum(host_bytes),0) AS n FROM reservations').get().n, messages: this.db.prepare('SELECT count(*) AS n FROM messages').get().n, history: this.history.stats(), sessions: this.db.prepare('SELECT count(*) AS n FROM sessions').get().n, session_usage: this.db.prepare(`SELECT m.owner AS session_id, sum(a.bytes) AS retained_attachment_bytes FROM attachments a
      JOIN messages m ON m.key=a.message_key GROUP BY m.owner HAVING sum(a.bytes)>0 ORDER BY m.owner`).all().map(row => ({ ...row })), limits: this.limits };
  }
  close() { this.db.close(); }
}
