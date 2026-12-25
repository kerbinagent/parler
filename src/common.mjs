import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export const PROTOCOL = 'parler/0';
export const VERSION = '0.1.0';
export const MiB = 1024 * 1024;
export const MAX_RECEIVE_WAIT_SECONDS = 3600;
export const MAX_GROUP_MEMBERS = 16;
export const MAX_GROUP_RECORD_BYTES = 8192;
export const MAX_SESSION_GROUPS = 256;
export const CONSOLE_OPERATOR_ID = 'console-operator';
export const INTEGRATED_CLIENTS = Object.freeze(['codex', 'claude-code', 'agy']);
export const LIMITS = Object.freeze({
  fileBytes: 10 * MiB,
  messageBytes: 32 * MiB,
  attachmentCount: 8,
  envelopeBytes: 64 * 1024,
  snapshotBytes: MiB,
  snapshotSessions: 256,
  sessionRecordBytes: 4096,
});
// Limits older releases wrote into config.json that no longer apply.
export const RETIRED_LIMITS = Object.freeze(['retainedMessages', 'hostBytes', 'sessionBytes']);
// Clearing attachments by age works in whole days.
export const DAY_MS = 86400000;
export const MAX_CLEAR_DAYS = 3650;
export const DEFAULTS = Object.freeze({
  ttlSeconds: 86400,
  maxTtlSeconds: 7 * 86400,
  leaseSeconds: 60,
  retentionSeconds: 7 * 86400,
  presenceSeconds: 120,
  snapshotSeconds: 30,
  cacheSeconds: 120,
  hookThrottleSeconds: 5,
});

export class AppError extends Error {
  constructor(code, message, status = 400, retryable = false) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}
export function fail(code, message, status = 400, retryable = false) {
  throw new AppError(code, message, status, retryable);
}
export function equalSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export function cleanText(value, name, max, { optional = false, allowEmpty = false } = {}) {
  if (optional && value === undefined) return undefined;
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || [...value].length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_INPUT', `${name} must be ${allowEmpty ? 'a' : 'a nonempty'} string of at most ${max} characters without control characters`);
  }
  return value;
}
export function identifier(value, name = 'id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) fail('INVALID_INPUT', `Invalid ${name}`);
  return value;
}
export function address(value) {
  if (typeof value !== 'string') fail('INVALID_INPUT', 'Invalid session address');
  const parts = value.split('/');
  if (parts.length !== 2) fail('INVALID_INPUT', 'Session address must be node_id/session_id');
  parts.forEach(part => identifier(part, 'session address'));
  return { nodeId: parts[0], sessionId: parts[1] };
}
export function groupId({ nonce, title, members }) {
  return sha256(canonicalJson({ nonce, title, members }));
}
export function managedGroupId({ owner, nonce }) {
  return sha256(canonicalJson({ owner, nonce }));
}
function groupMembers(members, minimum) {
  if (!Array.isArray(members) || members.length < minimum || members.length > MAX_GROUP_MEMBERS) {
    fail('INVALID_INPUT', `A group must have ${minimum}–${MAX_GROUP_MEMBERS} members`);
  }
  for (const [index, member] of members.entries()) {
    address(member);
    if (index > 0 && members[index - 1] >= member) fail('INVALID_INPUT', 'Group members must be sorted and unique');
  }
}
export function groupAdmin(room) { return room.admin ?? room.owner; }
export function groupRoster(group) {
  if (!group || typeof group !== 'object' || Array.isArray(group)) fail('INVALID_INPUT', 'Invalid group roster');
  const { id, nonce, title, members } = group;
  identifier(nonce, 'group nonce');
  cleanText(title, 'group title', 80);
  if (group.version === 1) {
    const { owner, revision, open, aliases } = group;
    address(owner);
    // owner is the creator: it fixes the room ID and its authority host. admin
    // is the member who currently owns the room, once ownership has moved.
    const admin = group.admin === undefined || group.admin === owner ? undefined : group.admin;
    if (admin !== undefined) address(admin);
    groupMembers(members, 1);
    if (id !== managedGroupId({ owner, nonce }) || !members.includes(admin ?? owner)) fail('INVALID_INPUT', 'Invalid managed group identity');
    if (!Number.isSafeInteger(revision) || revision < 1 || typeof open !== 'boolean') fail('INVALID_INPUT', 'Invalid managed group metadata');
    if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || Object.keys(aliases).length > members.length) {
      fail('INVALID_INPUT', 'Invalid managed group aliases');
    }
    for (const [member, alias] of Object.entries(aliases)) {
      if (!members.includes(member)) fail('INVALID_INPUT', 'Only group members can have nicknames');
      cleanText(alias, 'group nickname', 80);
    }
    const record = { version: 1, id, owner, ...(admin && { admin }), nonce, revision, title, members, open, aliases: { ...aliases } };
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_GROUP_RECORD_BYTES) fail('LIMIT_EXCEEDED', 'Group metadata is too large', 413);
    return record;
  }
  if (group.version !== undefined) fail('UNSUPPORTED_PROTOCOL', 'Unsupported group version');
  groupMembers(members, 2);
  if (id !== groupId({ nonce, title, members })) fail('INVALID_INPUT', 'Group ID does not match its roster');
  return { id, nonce, title, members };
}
export function filename(value) {
  cleanText(value, 'filename', 255);
  if (value === '.' || value === '..' || /[/\\]/.test(value)) fail('INVALID_INPUT', 'Attachment filename must be a basename');
  return value;
}
export function sessionPatch(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT', 'Session metadata must be an object');
  const output = {};
  for (const [key, max] of [['title', 80], ['task_summary', 240], ['project_label', 128], ['alias', 80]]) {
    if (input[key] !== undefined) output[key] = cleanText(input[key], key, max, { allowEmpty: key !== 'title' });
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > 8) fail('INVALID_INPUT', 'At most 8 tags are allowed');
    output.tags = [...new Set(input.tags.map(tag => cleanText(tag, 'tag', 32)))];
  }
  if (input.visible_peers !== undefined) {
    if (!Array.isArray(input.visible_peers) || input.visible_peers.length > 256) fail('INVALID_INPUT', 'Invalid peer visibility list');
    output.visible_peers = [...new Set(input.visible_peers.map(peer => peer === '*' ? '*' : identifier(peer, 'peer')) )];
  }
  return output;
}
export function attachmentManifest(items = [], limits = LIMITS) {
  if (!Array.isArray(items) || items.length > limits.attachmentCount) fail('LIMIT_EXCEEDED', 'Too many attachments', 413);
  let total = 0;
  const ids = new Set();
  const result = items.map(item => {
    if (!item || typeof item !== 'object') fail('INVALID_INPUT', 'Invalid attachment descriptor');
    const id = identifier(item.id, 'attachment id');
    if (ids.has(id)) fail('INVALID_INPUT', 'Duplicate attachment id');
    ids.add(id);
    filename(item.filename);
    cleanText(item.media_type, 'media_type', 128);
    if (!Number.isSafeInteger(item.size_bytes) || item.size_bytes < 0 || item.size_bytes > limits.fileBytes) fail('LIMIT_EXCEEDED', 'Attachment exceeds the per-file size limit', 413);
    if (!/^[a-f0-9]{64}$/.test(item.sha256)) fail('INVALID_INPUT', 'Invalid attachment SHA-256');
    total += item.size_bytes;
    return { id, filename: item.filename, media_type: item.media_type, size_bytes: item.size_bytes, sha256: item.sha256 };
  });
  if (total > limits.messageBytes) fail('LIMIT_EXCEEDED', 'Combined attachment bytes exceed the per-message limit', 413);
  return result;
}
export function messageMentions(body, members) {
  if (body.mentions === undefined) return;
  if (!Array.isArray(body.mentions) || body.mentions.length > 32 || (members && !body.mentions.every(mention => members.includes(mention?.address)))) {
    fail('INVALID_INPUT', 'Mentions must identify group participants');
  }
  let previousEnd = 0;
  return body.mentions.map(mention => {
    const { address: target, start, end } = mention ?? {};
    address(target);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previousEnd || end <= start + 1 || end > body.text.length) {
      fail('INVALID_INPUT', 'Invalid message mention range');
    }
    const label = body.text.slice(start, end);
    if (!label.startsWith('@')) fail('INVALID_INPUT', 'A mention must start with @');
    cleanText(label.slice(1), 'mention label', 257);
    previousEnd = end;
    return { address: target, start, end };
  });
}

export function validateEnvelope(input, limits = LIMITS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT', 'Invalid message envelope');
  if (Buffer.byteLength(JSON.stringify(input)) > limits.envelopeBytes) fail('LIMIT_EXCEEDED', 'Message envelope is too large', 413);
  if (input.protocol !== PROTOCOL) fail('UNSUPPORTED_PROTOCOL', 'Unsupported protocol version');
  identifier(input.id, 'message id');
  identifier(input.conversation_id, 'conversation id');
  address(input.from); address(input.to);
  if (!['message', 'request', 'progress', 'result', 'error'].includes(input.kind)) fail('INVALID_INPUT', 'Invalid message kind');
  if (input.reply_to !== null && input.reply_to !== undefined) identifier(input.reply_to, 'reply_to');
  let group;
  if (input.group !== undefined) {
    group = groupRoster(input.group);
    if (input.conversation_id !== group.id || input.reply_to != null || input.from === input.to || !group.members.includes(input.from) || !group.members.includes(input.to)) {
      fail('INVALID_INPUT', 'Invalid group message routing');
    }
    identifier(input.group.message_id, 'group message ID');
    if (input.group.reply_to != null) identifier(input.group.reply_to, 'group reply ID');
  }
  const created = Date.parse(input.created_at), expires = Date.parse(input.expires_at);
  if (!Number.isFinite(created) || !Number.isFinite(expires) || expires <= created || expires - created > DEFAULTS.maxTtlSeconds * 1000) fail('INVALID_INPUT', 'Invalid message timestamps or TTL');
  if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body) || typeof input.body.text !== 'string') fail('INVALID_INPUT', 'Message body must contain text');
  messageMentions(input.body, group?.members ?? []);
  attachmentManifest(input.attachments ?? [], limits);
  return input;
}

export function validateAdmissionTime(envelope, now, maxTtlSeconds = DEFAULTS.maxTtlSeconds) {
  const skew = 60000;
  if (Date.parse(envelope.created_at) > now + skew || Date.parse(envelope.expires_at) > now + maxTtlSeconds * 1000 + skew) fail('INVALID_INPUT', 'Message timestamps exceed the delivery window');
  if (Date.parse(envelope.expires_at) <= now) fail('MESSAGE_EXPIRED', 'Message delivery TTL expired', 410);
}

// Default endpoints are literal LAN/private IPs. Tailnet addresses require
// explicit opt-in because application checks cannot prevent DERP fallback.
// Private mode also needs OS/network enforcement of approved routing.
// Tailscale assigns IPv4 addresses from the CGNAT range 100.64.0.0/10.
export function tailnetIPv4(host) {
  if (typeof host !== 'string' || isIP(host) !== 4) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}
export function privateHost(host, { allowTailnet = false } = {}) {
  if (typeof host !== 'string') return false;
  let value = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(value) === 4) {
    const n = value.split('.').map(Number);
    return n[0] === 127 || n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168) || (allowTailnet && n[0] === 100 && n[1] >= 64 && n[1] <= 127);
  }
  if (isIP(value) === 6) {
    value = new URL(`https://[${value}]`).hostname.slice(1, -1);
    return value === '::1' || (/^f[cd]/.test(value) && (allowTailnet || !value.startsWith('fd7a:115c:a1e0:')));
  }
  return false;
}
export function privateEndpoint(input, options = {}) {
  let url;
  try { url = new URL(input); } catch { fail('INVALID_ENDPOINT', 'Peer endpoint must be an HTTPS URL with a literal private IP'); }
  if (url.protocol !== 'https:' || !privateHost(url.hostname, options) || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    fail('INVALID_ENDPOINT', 'Only HTTPS endpoints using allowed literal private IPs are supported; tailnet addresses require tailscale network mode');
  }
  return url.origin;
}
