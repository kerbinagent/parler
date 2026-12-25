import http from 'node:http';
import { execFile } from 'node:child_process';
import https from 'node:https';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, readFileSync, unlinkSync, chmodSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { AppError, PROTOCOL, VERSION, CONSOLE_OPERATOR_ID, MAX_RECEIVE_WAIT_SECONDS, MAX_GROUP_RECORD_BYTES, MAX_SESSION_GROUPS, address, identifier, equalSecret, cleanText, groupAdmin, groupRoster, canonicalJson, sessionPatch, validateEnvelope, validateAdmissionTime, attachmentManifest, messageMentions, privateEndpoint, tailnetIPv4, fail } from './common.mjs';
import { loadConfig, saveConfig, privateDirectory, endpointFor, validateCertificate } from './config.mjs';
import { Store } from './store.mjs';
import { Groups } from './groups.mjs';
import { createCodexWakeWorker } from './codex-auto-wake.mjs';
import { createConversationView, directConversationId, groupConversationId } from './conversation-view.mjs';
import { startWebConsole } from './web-console.mjs';
import { readJson, readMultipart, multipartBody, requestPeer as sendPeer } from './transport.mjs';

const ALLOWED_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']);
const GROUP_SNAPSHOT_BYTES = MAX_SESSION_GROUPS * (MAX_GROUP_RECORD_BYTES + 1) + 4096;

class DuplicateReceipt extends Error {
  constructor(receipt) { super('Message already stored'); this.receipt = receipt; }
}
async function concurrently(items, limit, fn) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) await fn(items[index++]);
  }));
}
function drainDuplicate(request, maximum) {
  if (request.readableEnded) return Promise.resolve();
  return new Promise((resolveDrain, reject) => {
    let bytes = 0;
    const cleanup = () => { request.off('data', onData); request.off('end', onEnd); request.off('error', onError); request.off('aborted', onAbort); };
    const onEnd = () => { cleanup(); resolveDrain(); };
    const onError = error => { cleanup(); reject(error); };
    const onAbort = () => onError(new AppError('TRANSFER_INTERRUPTED', 'Duplicate transfer interrupted', 400, true));
    const onData = chunk => {
      bytes += chunk.length;
      if (bytes > maximum) { onError(new AppError('LIMIT_EXCEEDED', 'Duplicate upload exceeds the transfer limit', 413)); request.destroy(); }
    };
    request.on('data', onData); request.once('end', onEnd); request.once('error', onError); request.once('aborted', onAbort);
    request.resume();
  });
}

function json(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(JSON.stringify(value));
}
// Attachment storage has no quota, so a full disk is the only storage limit.
const diskFull = error => ['ENOSPC', 'EDQUOT'].includes(error?.code)
  ? new AppError('STORAGE_UNAVAILABLE', 'This host has no free disk space for the message', 507, true) : error;
function errorResponse(response, cause) {
  const error = diskFull(cause);
  const known = error instanceof AppError;
  json(response, known ? error.status : 500, { error: {
    code: known ? error.code : 'INTERNAL_ERROR',
    message: known ? error.message : 'Daemon operation failed',
    retryable: known ? error.retryable : true,
  } });
}
function bearer(request) {
  const value = request.headers.authorization;
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith('Bearer ')) fail('UNAUTHORIZED', 'A valid credential is required', 401);
  return value.slice(7);
}
function positiveInt(value, fallback, max, name) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) fail('INVALID_INPUT', `${name} must be an integer between 1 and ${max}`);
  return number;
}
function permit(list, sessionId) { return !list || list.includes('*') || list.includes(sessionId); }
function permitsConsoleHistory(peer) {
  return Boolean(peer.token && peer.endpoint && peer.certificate && peer.incoming_token
    && permit(peer.allowed_sources, '*') && permit(peer.allowed_destinations, '*'));
}
export const TAILNET_UI_PORT = 7744;
// The MagicDNS names a phone on the tailnet can use for this host, read from the
// local tailscaled. Without them, the console is still reachable by IP.
function tailscaleNames(address) {
  return new Promise(resolve => {
    execFile('tailscale', ['status', '--json'], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) { resolve([]); return; }
      try {
        const self = JSON.parse(stdout).Self;
        const name = String(self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
        if (!self?.TailscaleIPs?.includes(address) || !/^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/.test(name)) { resolve([]); return; }
        resolve([name, name.split('.')[0]]);
      } catch { resolve([]); }
    });
  });
}
function operatorTitle() {
  try { return cleanText(userInfo().username, 'operator name', 80).trim(); }
  catch { return 'Host operator'; }
}
function consoleGroupId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail('INVALID_INPUT', 'Invalid group ID');
  return value;
}
function peerPublic(peer) {
  return { node_id: peer.node_id, label: peer.label, endpoint: peer.endpoint, paired_incoming: !!peer.incoming_token, paired_outgoing: !!(peer.token && peer.endpoint && peer.certificate), allowed_sources: peer.allowed_sources ?? ['*'], allowed_destinations: peer.allowed_destinations ?? ['*'] };
}

export async function startDaemon({
  stateDir = '.parler', workerIntervalMs = 1000, codexWake = process.env.PARLER_CODEX_WAKE !== '0', codexCommand, tailscaleUi,
} = {}) {
  stateDir = resolve(stateDir);
  if (!Number.isSafeInteger(workerIntervalMs) || workerIntervalMs < 20 || workerIntervalMs > 60000) fail('INVALID_INPUT', 'Worker interval must be 20–60000 milliseconds');
  privateDirectory(stateDir);
  const config = loadConfig(stateDir);
  // Opt-in: also serve the browser console on this host's Tailscale address.
  let consoleTailnet;
  if (tailscaleUi) {
    const port = tailscaleUi.port ?? TAILNET_UI_PORT;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || port === config.port) fail('INVALID_INPUT', 'Choose a console port other than the peer listener port');
    if (config.network_mode !== 'tailscale' || !tailnetIPv4(config.listen)) {
      fail('INVALID_INPUT', 'Serving the console on Tailscale requires a daemon in tailscale network mode that listens on its Tailscale IPv4 address');
    }
    consoleTailnet = { address: config.listen, port, names: await tailscaleNames(config.listen) };
  }
  const admin = readFileSync(join(stateDir, 'admin.token'), 'utf8').trim();
  const certificate = readFileSync(join(stateDir, 'certificate.pem'), 'utf8');
  const socketPath = join(stateDir, 'daemon.sock');
  const lockPath = join(stateDir, 'daemon.lock');
  if (Buffer.byteLength(socketPath) > 100) fail('INVALID_STATE', 'State directory path is too long for a Unix socket; choose a shorter --state path');
  // A process lock protects SQLite maintenance and socket ownership. Recover
  // stale locks only after confirming that their owner no longer exists.
  if (existsSync(lockPath)) {
    let pid;
    try { pid = Number(readFileSync(lockPath, 'utf8')); } catch {}
    let live = false;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); live = true; } catch (error) { if (error.code !== 'ESRCH') live = true; }
    }
    if (live) fail('DAEMON_RUNNING', 'A daemon already owns this state directory', 409);
    unlinkSync(lockPath);
  }
  const lockfd = openSync(lockPath, 'wx', 0o600);
  try { writeFileSync(lockfd, String(process.pid)); } finally { closeSync(lockfd); }
  if (existsSync(socketPath)) unlinkSync(socketPath);

  let store, groups, view, webConsole, wakeWorker, wakeTimer, network, local, interval, operator;
  let closed = false, activeTick, dirty = true, lastSnapshot = 0, lastMaintenance = 0, nextListenAttempt = 0;
  const connections = new Set();
  const shutdown = new AbortController();
  const requestPeer = (peer, options) => {
    if (!network?.listening) return Promise.reject(new AppError('NETWORK_UNAVAILABLE', 'Configured network interface is unavailable; local sessions remain usable', 503, true));
    return sendPeer(peer, { ...options, signal: shutdown.signal, allowTailnet: config.network_mode === 'tailscale' });
  };
  const peerMap = new Map(config.peers.map(peer => [peer.node_id, peer]));
  const requestBudget = new Map();
  const activeUploads = new Set();
  const inboxWaiters = new Map();
  const info = { node_id: config.node_id, label: config.label, endpoint: config.endpoint, network_mode: config.network_mode, certificate, protocol: PROTOCOL, version: VERSION, limits: config.limits, group_chat: true, managed_groups: true };
  const operatorProfile = {
    address: `${config.node_id}/${CONSOLE_OPERATOR_ID}`, session_id: CONSOLE_OPERATOR_ID,
    client_kind: 'human', title: operatorTitle(),
  };

  function consoleOperator() {
    if (operator && Date.now() - Date.parse(operator.last_seen_at) < config.timing.presenceSeconds * 500) return operator;
    operator = store.registerSession({ ...operatorProfile, native_id: CONSOLE_OPERATOR_ID });
    dirty = true;
    return operator;
  }

  function checkWake() {
    if (!closed && wakeWorker) void wakeWorker.tick().catch(() => console.error('Parler Codex wake: INTERNAL_ERROR'));
  }

  const persistPeers = () => { config.peers = [...peerMap.values()]; saveConfig(stateDir, config); dirty = true; };
  const outgoingPeers = () => [...peerMap.values()].filter(peer => peer.token && peer.endpoint && peer.certificate);
  const authenticatePeer = request => {
    const node = request.headers['x-parler-node'];
    identifier(node, 'peer node id');
    const peer = peerMap.get(node);
    if (!peer || !peer.incoming_token || !equalSecret(bearer(request), peer.incoming_token)) fail('UNAUTHORIZED', 'Peer authentication failed', 401);
    const now = Date.now(), bucket = requestBudget.get(node);
    if (!bucket || now - bucket.start > 60000) requestBudget.set(node, { start: now, count: 1 });
    else if (++bucket.count > 600) fail('RATE_LIMITED', 'Peer request limit exceeded', 429, true);
    return peer;
  };
  const authorizeDestination = (peer, envelope) => {
    const sender = address(envelope.from), recipient = address(envelope.to);
    if (sender.nodeId !== peer.node_id || recipient.nodeId !== config.node_id) fail('FORBIDDEN', 'Peer does not own sender or destination is not local', 403);
    if (!permit(peer.allowed_sources, sender.sessionId) || !permit(peer.allowed_destinations, recipient.sessionId)) fail('FORBIDDEN', 'Peer may not address this session', 403);
    const session = store.findSession(recipient.sessionId);
    // A closed session can be resumed, so its inbox holds mail until expiry.
    if (!session) fail('SESSION_CLOSED', 'Destination session no longer exists', 410);
    if (session.visible_peers && !permit(session.visible_peers, peer.node_id)) fail('FORBIDDEN', 'Destination is not enrolled for this peer', 403);
    return session;
  };

  function reserveMessage(envelope, owner, copies = 1) {
    const total = (envelope.attachments ?? []).reduce((sum, item) => sum + item.size_bytes, 0);
    const reservationId = store.reserveBytes(owner.session_id, total, total, copies);
    activeUploads.add(reservationId);
    return reservationId;
  }

  async function prepareOutgoing(envelope, session, { idOnly = false } = {}) {
    validateLocalInput(envelope);
    let roster;
    if (envelope.group_id !== undefined) {
      const room = await findGroup(session, envelope.group_id, { memberOnly: true, idOnly });
      roster = groupRoster(await groups.current(room, session));
      if (roster.members.length < 2) fail('GROUP_EMPTY', 'Add a recipient before sending to this group', 409);
      if (envelope.conversation_id !== undefined && envelope.conversation_id !== roster.id) fail('INVALID_INPUT', 'Group messages must use the group conversation ID');
    }
    messageMentions(envelope.body, roster?.members ?? []);
    return { roster, reservationId: reserveMessage(envelope, session, roster ? roster.members.length - 1 : 1) };
  }

  async function parseUpload(request, { remotePeer, localSession } = {}) {
    let reservationId;
    let result;
    let roster;
    const reserve = async envelope => {
      if (remotePeer) {
        validateEnvelope(envelope, config.limits);
        const sender = address(envelope.from), destination = address(envelope.to);
        if (sender.nodeId !== remotePeer.node_id || destination.nodeId !== config.node_id || !permit(remotePeer.allowed_sources, sender.sessionId) || !permit(remotePeer.allowed_destinations, destination.sessionId)) fail('FORBIDDEN', 'Peer does not own the allowed source or destination', 403);
        // A retired session holds no mail, so there is no earlier receipt to return.
        if (!store.findSession(destination.sessionId)) fail('SESSION_CLOSED', 'Destination session no longer exists', 410);
        const duplicate = store.checkDuplicate('inbox', envelope);
        if (duplicate) throw new DuplicateReceipt(duplicate);
        const owner = authorizeDestination(remotePeer, envelope);
        validateAdmissionTime(envelope, Date.now(), config.timing.maxTtlSeconds);
        await verifyGroupMember(envelope.group, owner, envelope.from);
        reservationId = reserveMessage(envelope, owner);
      } else {
        ({ roster, reservationId } = await prepareOutgoing(envelope, localSession));
      }
      return reservationId;
    };
    try {
      const type = request.headers['content-type'] ?? '';
      if (/^multipart\/form-data(?:;|$)/i.test(type)) {
        result = await readMultipart(request, type, { stagingDir: store.stagingDir ?? join(stateDir, 'staging'), limits: config.limits, reserve });
      } else if (/^application\/json(?:;|$)/i.test(type)) {
        const envelope = await readJson(request, config.limits.envelopeBytes);
        await reserve(envelope);
        if ((envelope.attachments ?? []).length) fail('INVALID_INPUT', 'Attachment-bearing messages require multipart bodies');
        result = { envelope, stagedAttachments: [], reservationId };
      } else fail('UNSUPPORTED_MEDIA_TYPE', 'Use application/json or multipart/form-data', 415);
      return { ...result, roster };
    } catch (error) {
      const id = reservationId ?? error.reservationId;
      if (id) { activeUploads.delete(id); store.releaseReservation(id); }
      throw error;
    }
  }

  function validateLocalInput(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT', 'Invalid send input');
    if ((input.to === undefined) === (input.group_id === undefined)) fail('INVALID_INPUT', 'Send requires exactly one session destination or group ID');
    if (input.group_id === undefined) address(input.to);
    else cleanText(input.group_id, 'group name or ID', 128);
    if (!['message', 'request', 'progress', 'result', 'error'].includes(input.kind)) fail('INVALID_INPUT', 'Invalid message kind');
    if (!input.body || typeof input.body.text !== 'string') fail('INVALID_INPUT', 'Message body must contain text');
    attachmentManifest(input.attachments ?? [], config.limits);
    if (input.reply_to !== undefined && input.reply_to !== null) identifier(input.reply_to, 'reply_to');
    if (input.conversation_id !== undefined) identifier(input.conversation_id, 'conversation id');
    if (input.ttl_seconds !== undefined) positiveInt(input.ttl_seconds, config.timing.ttlSeconds, config.timing.maxTtlSeconds, 'ttl_seconds');
    if (Buffer.byteLength(JSON.stringify(input)) > config.limits.envelopeBytes) fail('LIMIT_EXCEEDED', 'Message envelope is too large', 413);
  }

  function putMessage(message) {
    const receipt = store.putMessage(message);
    if (message.direction === 'inbox' && receipt.status === 'persisted_remote') {
      const waiters = inboxWaiters.get(address(message.envelope.to).sessionId);
      for (const wake of waiters ?? []) wake();
      checkWake();
    }
    return receipt;
  }

  function waitForInbox(id, response, milliseconds) {
    return new Promise(resolveWait => {
      const waiters = inboxWaiters.get(id) ?? new Set();
      const wake = () => {
        clearTimeout(timer);
        response.off('close', wake);
        waiters.delete(wake);
        if (!waiters.size) inboxWaiters.delete(id);
        resolveWait();
      };
      const timer = setTimeout(wake, milliseconds);
      waiters.add(wake);
      inboxWaiters.set(id, waiters);
      response.once('close', wake);
    });
  }

  async function commitUpload(upload, direction, localSession) {
    const { envelope: input, reservationId, stagedAttachments, roster } = upload;
    try {
      if (direction === 'inbox') return putMessage({ direction, envelope: input, stagedAttachments, reservationId });

      const owner = localSession.session_id;
      let group;
      let conversationId = input.conversation_id ?? randomUUID();
      if (roster) {
        group = {
          ...roster, message_id: randomUUID(),
          reply_to: input.reply_to ? store.groupReplyId(owner, roster.id, input.reply_to) : null,
        };
        conversationId = roster.id;
      } else {
        const recipient = address(input.to);
        if (recipient.nodeId !== config.node_id) {
          const peer = peerMap.get(recipient.nodeId);
          if (!peer || !peer.token || !peer.endpoint) fail('PEER_NOT_PAIRED', 'Destination host is not paired', 403);
        } else if (!store.findSession(recipient.sessionId)) fail('SESSION_CLOSED', 'Destination session no longer exists', 410);
        if (input.reply_to) {
          const original = store.messageStatus(owner, input.reply_to);
          const originalEnvelope = original.envelope ?? original;
          if (originalEnvelope.conversation_id) {
            if (input.conversation_id && input.conversation_id !== originalEnvelope.conversation_id) fail('INVALID_INPUT', 'Reply must use the original conversation');
            conversationId = originalEnvelope.conversation_id;
          }
        }
      }
      const now = Date.now();
      const ttl = input.ttl_seconds ?? config.timing.ttlSeconds;
      const attachments = stagedAttachments.map(item => ({ ...item, id: randomUUID() }));
      const shared = {
        protocol: PROTOCOL, conversation_id: conversationId, from: localSession.address, kind: input.kind,
        reply_to: group ? null : input.reply_to ?? null,
        created_at: new Date(now).toISOString(), expires_at: new Date(now + ttl * 1000).toISOString(),
        body: input.body, attachments: attachments.map(({ path, ...descriptor }) => descriptor),
      };
      stagedAttachments.splice(0, stagedAttachments.length, ...attachments);
      if (!group) {
        return putMessage({ direction, envelope: { ...shared, id: randomUUID(), to: input.to }, stagedAttachments, reservationId });
      }
      const envelopes = group.members.filter(to => to !== localSession.address).map(to => ({ ...shared, id: randomUUID(), to, group }));
      store.putMessages({ direction, envelopes, stagedAttachments, reservationId });
      return store.groupMessageStatus(owner, group.message_id);
    } finally {
      activeUploads.delete(reservationId);
      store.releaseReservation(reservationId);
      for (const attachment of stagedAttachments) {
        if (attachment.path && attachment.path.startsWith(`${store.stagingDir ?? join(stateDir, 'staging')}/`)) {
          await fs.rm(attachment.path, { force: true }).catch(() => {});
        }
      }
    }
  }

  async function verifyGroupMember(group, session, otherMember) {
    if (group?.version !== 1) return;
    const current = await groups.current(group, session);
    if (!current.members.includes(otherMember)) fail('FORBIDDEN', 'Sender and recipient must both be current group members', 403);
    if (group.revision > current.revision || (group.revision === current.revision && canonicalJson(groupRoster(group)) !== canonicalJson(current))) {
      fail('GROUP_STATE_CONFLICT', 'Message does not match its group authority', 409);
    }
  }

  async function joinConsoleGroup(input) {
    if (Object.keys(input).length !== 1) fail('INVALID_INPUT', 'Provide a group ID');
    const groupId = consoleGroupId(input.group_id);
    const session = consoleOperator();
    await findGroup(session, groupId, { idOnly: true });
    const joined = await groups.operate(session, groupId, 'join', {}, { idOnly: true });
    return { group_id: joined.id };
  }

  async function removeConsoleMember(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.member !== 'string'
        || Object.keys(input).some(key => !['group_id', 'member', 'new_owner'].includes(key))) {
      fail('INVALID_INPUT', 'Provide a group ID and a member address');
    }
    const groupId = consoleGroupId(input.group_id);
    address(input.member);
    if (input.new_owner !== undefined) address(input.new_owner);
    const session = consoleOperator();
    const room = await view.managedRoom(groupId);
    if (!room) fail('NOT_FOUND', 'Group not found', 404);
    const updated = await groups.removeMember(session, room, input.member, input.new_owner);
    return { group_id: updated.id, members: updated.members, owner: groupAdmin(updated) };
  }

  function consoleEnvelope(input, session) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(key => !['to', 'group_id', 'text', 'mentions', 'attachments'].includes(key)) || typeof input.text !== 'string') {
      fail('INVALID_INPUT', 'Provide a destination and message text');
    }
    const attachments = attachmentManifest(input.attachments ?? [], config.limits);
    if (!input.text.trim() && !attachments.length) fail('INVALID_INPUT', 'Provide message text or an attachment');
    if (input.group_id !== undefined) consoleGroupId(input.group_id);
    if (input.to === session.address) fail('INVALID_INPUT', 'Choose another session');
    return { to: input.to, group_id: input.group_id, kind: 'message', body: {
      text: input.text, ...(input.mentions !== undefined && { mentions: input.mentions }),
    }, ...(attachments.length && { attachments }) };
  }

  function consoleReceipt(session, envelope, roster) {
    return { conversation_id: roster ? groupConversationId(roster.id) : directConversationId(session.address, envelope.to) };
  }

  async function sendConsoleMessage(input) {
    const session = consoleOperator();
    const envelope = consoleEnvelope(input, session);
    if (envelope.attachments) fail('INVALID_INPUT', 'Attachment-bearing messages require multipart bodies');
    const upload = await prepareOutgoing(envelope, session, { idOnly: true });
    await commitUpload({ ...upload, envelope, stagedAttachments: [] }, 'outbox', session);
    return consoleReceipt(session, envelope, upload.roster);
  }

  // Browser uploads stream each verified file into private staging; the
  // message becomes visible only once every byte is hashed and committed.
  async function sendConsoleUpload(request, { authorize }) {
    const session = consoleOperator();
    let envelope, roster, reservationId;
    let upload;
    try {
      upload = await readMultipart(request, request.headers['content-type'] ?? '', {
        stagingDir: store.stagingDir ?? join(stateDir, 'staging'), limits: config.limits,
        reserve: async input => {
          envelope = consoleEnvelope(input, session);
          ({ roster, reservationId } = await prepareOutgoing(envelope, session, { idOnly: true }));
          return reservationId;
        },
      });
      // A sign-in code rotation can revoke the browser session mid-upload.
      authorize();
    } catch (error) {
      const id = reservationId ?? error.reservationId;
      if (id) { activeUploads.delete(id); store.releaseReservation(id); }
      for (const item of upload?.stagedAttachments ?? []) await fs.rm(item.path, { force: true }).catch(() => {});
      throw diskFull(error);
    }
    await commitUpload({ ...upload, envelope, roster }, 'outbox', session);
    return consoleReceipt(session, envelope, roster);
  }

  function consoleAttachment(hash) {
    return store.attachmentBlob(hash);
  }

  function consoleClear(input) {
    if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'older_than_days') fail('INVALID_INPUT', 'Provide the age in days');
    return store.clearAttachments(input.older_than_days);
  }

  function consoleAutoClear(input) {
    if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'auto_clear_days') fail('INVALID_INPUT', 'Provide the age in days, or null to turn this off');
    store.setAutoClearDays(input.auto_clear_days);
    return { auto_clear_days: store.autoClearDays() };
  }

  function discoverySnapshot(peer, maxBytes = config.limits.snapshotBytes) {
    const snapshot = store.createSnapshot(peer.node_id);
    const rooms = groups.advertisements(peer);
    const expanded = { ...snapshot, groups: rooms };
    if (Buffer.byteLength(JSON.stringify(expanded)) <= maxBytes) return { snapshot: expanded };
    return { snapshot, roomSnapshot: { node_id: snapshot.node_id, revision: snapshot.revision, groups: rooms } };
  }

  function applyDiscovery(peer, { groups: rooms, ...snapshot }) {
    const result = store.applySnapshot(peer.node_id, snapshot);
    if (rooms !== undefined) groups.applyAdvertisements(peer, snapshot.revision, rooms);
    return result;
  }

  async function refreshDiscovery() {
    const results = await Promise.all(outgoingPeers().map(async peer => {
      try {
        const snapshot = await requestPeer(peer, { path: '/v0/sessions?groups=1', nodeId: config.node_id, timeoutMs: 3000, maxResponseBytes: config.limits.snapshotBytes + GROUP_SNAPSHOT_BYTES });
        applyDiscovery(peer, snapshot);
        return { node_id: peer.node_id, refreshed: true };
      } catch (error) { return { node_id: peer.node_id, refreshed: false, error: error.code ?? 'UNAVAILABLE' }; }
    }));
    return results;
  }

  async function findGroup(session, selector, options) {
    try { return groups.find(session, selector, options); }
    catch (error) {
      if (!(error instanceof AppError) || error.status !== 404) throw error;
      await refreshDiscovery();
      return groups.find(session, selector, options);
    }
  }

  async function refreshGroupContacts(members) {
    if (Array.isArray(members) && members.some(member => typeof member === 'string' && !member.includes('/'))) {
      await refreshDiscovery();
    }
  }

  async function localHandler(request, response) {
    try {
      const url = new URL(request.url, 'http://local');
      const route = url.pathname, method = request.method;
      if (!route.startsWith('/local/')) fail('NOT_FOUND', 'Unknown route', 404);
      const token = bearer(request);
      const isAdmin = equalSecret(token, admin);
      if (route === '/local/info' && method === 'GET') {
        if (!isAdmin) fail('FORBIDDEN', 'Admin credential required', 403);
        json(response, 200, { ...info, ui_url: webConsole.url, ...(webConsole.tailnetUrl && { ui_tailnet_url: webConsole.tailnetUrl }),
          codex_wake: !!wakeWorker, storage: store.stats() }); return;
      }
      if ((route === '/local/ui/token' || route === '/local/ui/token/rotate') && method === 'POST') {
        if (!isAdmin) fail('FORBIDDEN', 'Admin credential required', 403);
        const code = route.endsWith('/rotate') ? webConsole.rotateToken() : webConsole.issueToken();
        json(response, 201, { url: webConsole.url, ...(webConsole.tailnetUrl && { tailnet_url: webConsole.tailnetUrl }), token: code }); return;
      }
      if (route === '/local/sessions/register' && method === 'POST') {
        if (!isAdmin) fail('FORBIDDEN', 'Admin credential required', 403);
        const input = await readJson(request, config.limits.envelopeBytes);
        if (input.client_kind === 'human') fail('FORBIDDEN', 'The human identity is managed by the console', 403);
        if ((input.coordinator_role !== undefined && input.coordinator_role !== 'main') || (input.role !== undefined && input.role !== 'main') || input.agent_id !== undefined || input.agent_transcript_path !== undefined || input.parent_session_id !== undefined || input.is_subagent === true) fail('MAIN_SESSION_ONLY', 'Only main agent sessions may register with Parler', 403);
        const session = store.registerSession({ ...input, coordinator_role: 'main' });
        dirty = true; json(response, 201, session); return;
      }
      if (route === '/local/peers' && method === 'GET') {
        if (!isAdmin) fail('FORBIDDEN', 'Admin credential required', 403);
        json(response, 200, { peers: [...peerMap.values()].map(peerPublic) }); return;
      }
      if (route === '/local/peers/export' && method === 'POST') {
        if (!isAdmin) fail('FORBIDDEN', 'Admin credential required', 403);
        const input = await readJson(request, config.limits.envelopeBytes);
        const node = identifier(input.for_node_id, 'recipient node id');
        if (node === config.node_id) fail('INVALID_INPUT', 'Cannot pair host with itself');
        const peer = peerMap.get(node) ?? { node_id: node };
        if (peerMap.size >= 256 && !peerMap.has(node)) fail('LIMIT_EXCEEDED', 'Too many peers', 413);
        peer.incoming_token ??= randomBytes(32).toString('hex');
        if (input.allowed_sources !== undefined) peer.allowed_sources = sessionPatch({ visible_peers: input.allowed_sources }).visible_peers;
        if (input.allowed_destinations !== undefined) peer.allowed_destinations = sessionPatch({ visible_peers: input.allowed_destinations }).visible_peers;
        peerMap.set(node, peer); persistPeers();
        json(response, 200, { node_id: config.node_id, label: config.label, endpoint: info.endpoint, certificate: info.certificate, for_node_id: node, token: peer.incoming_token }); return;
      }
      if (route === '/local/peers/import' && method === 'POST') {
        if (!isAdmin) fail('FORBIDDEN', 'Admin credential required', 403);
        const input = await readJson(request, config.limits.envelopeBytes);
        const node = identifier(input.node_id, 'invitation node id');
        if (node === config.node_id || input.for_node_id !== config.node_id) fail('INVALID_INVITATION', 'Invitation is not addressed to this host');
        const endpoint = privateEndpoint(input.endpoint, { allowTailnet: config.network_mode === 'tailscale' });
        validateCertificate(input.certificate); cleanText(input.label, 'peer label', 80);
        if (!/^[a-f0-9]{64}$/.test(input.token)) fail('INVALID_INVITATION', 'Invalid invitation credential');
        if (peerMap.size >= 256 && !peerMap.has(node)) fail('LIMIT_EXCEEDED', 'Too many peers', 413);
        const peer = { ...(peerMap.get(node) ?? {}), node_id: node, label: input.label, endpoint, certificate: input.certificate, token: input.token };
        peerMap.set(node, peer); persistPeers();
        json(response, 200, peerPublic(peer)); return;
      }
      const session = store.authenticateSession(token);
      const id = session.session_id;
      if (route === '/local/session' && method === 'GET') { json(response, 200, stripSecret(session)); return; }
      if (route === '/local/session' && method === 'PATCH') {
        const input = sessionPatch(await readJson(request, config.limits.envelopeBytes));
        const updated = store.updateSession(id, input); dirty = true;
        json(response, 200, stripSecret(updated)); return;
      }
      if (route === '/local/session/touch' && method === 'POST') {
        const input = await readJson(request, config.limits.envelopeBytes);
        if (!ALLOWED_EVENTS.has(input.event)) fail('INVALID_INPUT', 'Unsupported lifecycle event');
        const updated = store.touchSession(id, input.event); dirty = true;
        json(response, 200, stripSecret(updated)); return;
      }
      if (route === '/local/session/close' && method === 'POST') {
        const result = store.closeSession(id); dirty = true;
        json(response, 200, result ? stripSecret(result) : { closed: true }); return;
      }
      if (route === '/local/sessions' && method === 'GET') {
        const refresh = url.searchParams.get('refresh') === '1' ? await refreshDiscovery() : undefined;
        const result = store.listSessions({ query: url.searchParams.get('query') ?? undefined, client_kind: url.searchParams.get('client_kind') ?? undefined, project: url.searchParams.get('project') ?? undefined, peer: url.searchParams.get('peer') ?? undefined, limit: positiveInt(url.searchParams.get('limit'), 100, 256, 'limit') });
        const sessions = result.sessions.map(item => ({ ...item, host_label: item.node_id === config.node_id ? config.label : peerMap.get(item.node_id)?.label ?? item.node_id }));
        json(response, 200, { ...result, sessions, ...(refresh ? { refresh } : {}) }); return;
      }
      if (route === '/local/groups') {
        if (method === 'GET') {
          if (url.searchParams.get('refresh') === '1') await refreshDiscovery();
          json(response, 200, groups.list(session, url.searchParams.get('query') ?? '')); return;
        }
        if (method === 'POST') {
          if (session.presence === 'closed' || session.closed) fail('SESSION_CLOSED', 'Resume session before creating a group', 410);
          const input = await readJson(request, config.limits.envelopeBytes);
          await refreshGroupContacts(input.members);
          json(response, 201, groups.create(session, input)); return;
        }
      }
      if (route === '/local/groups/resolve' && method === 'GET') {
        json(response, 200, await findGroup(session, url.searchParams.get('name'))); return;
      }
      if (route === '/local/groups/actions' && method === 'POST') {
        if (session.presence === 'closed' || session.closed) fail('SESSION_CLOSED', 'Resume session before updating a group', 410);
        const input = await readJson(request, config.limits.envelopeBytes);
        const group = await findGroup(session, input.group);
        if (input.action === 'invite') await refreshGroupContacts(input.members);
        if (input.action === 'remove') await refreshGroupContacts([input.member]);
        json(response, 200, await groups.operate(session, group.id, input.action, input)); return;
      }
      const groupRoute = /^\/local\/groups\/([A-Za-z0-9_-]+)$/.exec(route);
      if (groupRoute) {
        if (method === 'GET') { json(response, 200, await findGroup(session, groupRoute[1])); return; }
        if (method === 'DELETE') { json(response, 200, store.forgetGroup(id, groupRoute[1])); return; }
      }
      if (route === '/local/messages' && method === 'POST') {
        if (session.presence === 'closed' || session.closed) fail('SESSION_CLOSED', 'Resume session before sending', 410);
        const upload = await parseUpload(request, { localSession: session });
        const result = await commitUpload(upload, 'outbox', session);
        json(response, 202, store.markClosedRecipients(result)); return;
      }
      if (route === '/local/messages' && method === 'GET') {
        const limit = positiveInt(url.searchParams.get('limit'), 20, 100, 'limit');
        const waitSeconds = Number(url.searchParams.get('wait_seconds') ?? 0);
        if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > MAX_RECEIVE_WAIT_SECONDS) fail('INVALID_INPUT', `wait_seconds must be 0–${MAX_RECEIVE_WAIT_SECONDS}`);
        const deadline = performance.now() + waitSeconds * 1000;
        while (!closed && !response.destroyed) {
          const result = store.receive(id, { limit, leaseSeconds: config.timing.leaseSeconds });
          const remaining = deadline - performance.now();
          if (result.messages.length || remaining <= 0) { json(response, 200, result); return; }
          const nextLease = store.nextInboxLease(id) ?? Infinity;
          // No asynchronous work between checking the inbox and subscribing to commits.
          await waitForInbox(id, response, Math.min(remaining, nextLease - Date.now()));
        }
        return;
      }
      if (route === '/local/notices' && method === 'POST') {
        const input = await readJson(request, config.limits.envelopeBytes);
        if (!ALLOWED_EVENTS.has(input.event)) fail('INVALID_INPUT', 'Unsupported lifecycle event');
        json(response, 200, store.pendingNotice(id, { event: input.event, stop_hook_active: !!input.stop_hook_active, inline: input.inline === true })); return;
      }
      if (route === '/local/messages/inline-ack' && method === 'POST') {
        if (session.client_kind !== 'codex') fail('FORBIDDEN', 'Codex session credential required', 403);
        const input = await readJson(request, config.limits.envelopeBytes);
        json(response, 200, store.ackInline(id, input.inline_ref)); return;
      }
      if ((route === '/local/notices/codex' && method === 'GET') ||
          (['/local/notices/codex/claim', '/local/notices/codex/complete'].includes(route) && method === 'POST')) {
        if (session.client_kind !== 'codex') fail('FORBIDDEN', 'Codex session credential required', 403);
        if (wakeWorker) fail('CODEX_WAKE_AUTOMATIC', 'The daemon already handles Codex idle wake', 409);
        if (route === '/local/notices/codex/complete') {
          const input = await readJson(request, config.limits.envelopeBytes);
          if (typeof input.queued !== 'boolean') fail('INVALID_INPUT', 'A Codex notice outcome is required');
          json(response, 200, store.completeCodexNotice(id, identifier(input.claim_id, 'claim id'), input.queued)); return;
        }
        if (session.presence === 'closed' || session.closed) fail('SESSION_CLOSED', 'Resume session to enable Codex wake notices', 410);
        if (method === 'GET') { json(response, 200, { pending: store.hasCodexNotice(id) }); return; }
        json(response, 200, store.claimCodexNotice(id)); return;
      }
      if ((route === '/local/notices' && method === 'GET') || (route === '/local/notices/wake' && method === 'POST')) {
        if (session.client_kind !== 'codex') fail('FORBIDDEN', 'Codex session credential required', 403);
        if (session.presence === 'closed' || session.closed) fail('SESSION_CLOSED', 'Resume session to enable Codex wake notices', 410);
        if (wakeWorker) fail('CODEX_WAKE_AUTOMATIC', 'The daemon already handles Codex idle wake', 409);
        if (method === 'GET') { json(response, 200, store.pendingWakeIds(id)); return; }
        const input = await readJson(request, config.limits.envelopeBytes);
        json(response, 200, store.markWakeIds(id, input.wake_ids)); return;
      }
      const match = /^\/local\/messages\/([A-Za-z0-9_-]+)(?:\/(ack|attachments)(?:\/([A-Za-z0-9_-]+))?)?$/.exec(route);
      if (match) {
        const messageId = identifier(match[1], 'message id');
        if (!match[2] && method === 'GET') { json(response, 200, store.markClosedRecipients(store.messageStatus(id, messageId))); return; }
        if (match[2] === 'ack' && method === 'POST') {
          const input = await readJson(request, config.limits.envelopeBytes);
          json(response, 200, store.ack(id, messageId, input.delivery_token)); return;
        }
        if (match[2] === 'attachments' && method === 'GET') {
          const status = store.messageStatus(id, messageId);
          if (!match[3]) {
            const attachments = status.attachments ?? status.envelope?.attachments ?? [];
            json(response, 200, { message_id: messageId, attachments, retain_until: status.retain_until }); return;
          }
          const attachment = store.attachment(id, messageId, match[3]);
          response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': attachment.size_bytes, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          const stream = createReadStream(attachment.path);
          stream.on('error', () => response.destroy());
          response.on('close', () => stream.destroy());
          stream.pipe(response); return;
        }
      }
      fail('NOT_FOUND', 'Unknown local route', 404);
    } catch (error) { errorResponse(response, error); }
  }

  async function networkHandler(request, response) {
    try {
      const peer = authenticatePeer(request);
      const url = new URL(request.url, 'https://private');
      const route = url.pathname, method = request.method;
      if (route === '/v0/info' && method === 'GET') { json(response, 200, { ...info, certificate: undefined }); return; }
      if (route === '/v0/sessions' && method === 'GET') {
        const maxBytes = config.limits.snapshotBytes + (url.searchParams.get('groups') === '1' ? GROUP_SNAPSHOT_BYTES : 0);
        json(response, 200, discoverySnapshot(peer, maxBytes).snapshot); return;
      }
      if (route === '/v0/announcements' && method === 'POST') {
        const snapshot = await readJson(request, config.limits.snapshotBytes);
        json(response, 200, applyDiscovery(peer, snapshot)); return;
      }
      if (route === '/v0/group-announcements' && method === 'POST') {
        const snapshot = await readJson(request, GROUP_SNAPSHOT_BYTES);
        if (snapshot.node_id !== peer.node_id) fail('INVALID_SNAPSHOT', 'Invalid group snapshot owner');
        json(response, 200, groups.applyAdvertisements(peer, snapshot.revision, snapshot.groups)); return;
      }
      if (method === 'GET' && (route === '/v0/console/groups' || route.startsWith('/v0/console/groups/'))) {
        if (!permitsConsoleHistory(peer)) fail('FORBIDDEN', 'Group history requires an unrestricted two-way pairing', 403);
        if (route === '/v0/console/groups') json(response, 200, view.peerOverview(peer.node_id));
        else json(response, 200, view.peerConversation(consoleGroupId(route.slice('/v0/console/groups/'.length)), url.searchParams.get('before') ?? undefined, peer.node_id));
        return;
      }
      const groupRoute = /^\/v0\/groups\/([A-Za-z0-9_-]+)(?:\/([a-z]+))?$/.exec(route);
      if (groupRoute) {
        const [, id, action] = groupRoute;
        if (!action && method === 'GET') { json(response, 200, groups.readPeer(peer, id, url.searchParams.get('actor'))); return; }
        if (action && method === 'POST') {
          const input = await readJson(request, config.limits.envelopeBytes);
          json(response, 200, await groups.changePeer(peer, id, action, input)); return;
        }
      }
      if (route === '/v0/messages' && method === 'POST') {
        const upload = await parseUpload(request, { remotePeer: peer });
        json(response, 200, await commitUpload(upload, 'inbox')); return;
      }
      const match = /^\/v0\/messages\/([A-Za-z0-9_-]+)\/receipt$/.exec(route);
      if (match && method === 'GET') { json(response, 200, store.getReceipt(peer.node_id, match[1])); return; }
      fail('NOT_FOUND', 'Unknown network route', 404);
    } catch (error) {
      if (error instanceof DuplicateReceipt) {
        try {
          // Drain the already-accepted retry without allocating quota or files.
          // Finish reading before returning the receipt so clients can finish
          // their streaming upload instead of observing a premature close.
          await drainDuplicate(request, config.limits.messageBytes + config.limits.envelopeBytes + 100000);
          json(response, 200, error.receipt);
        } catch (drainError) { errorResponse(response, drainError); }
      } else errorResponse(response, error);
    }
  }

  async function deliver(envelope) {
    const destination = address(envelope.to);
    const sender = address(envelope.from);
    try {
      if (Date.parse(envelope.expires_at) <= Date.now()) { store.setDeliveryResult(envelope.id, { status: 'expired' }); return; }
      if (envelope.group?.version === 1 && envelope.status !== 'persisted_remote') {
        await verifyGroupMember(envelope.group, store.getSession(sender.sessionId), envelope.to);
      }
      let receipt;
      if (destination.nodeId === config.node_id) {
        if (envelope.status === 'persisted_remote') receipt = store.getReceipt(config.node_id, envelope.id);
        else {
          if (!store.findSession(destination.sessionId)) fail('SESSION_CLOSED', 'Destination session no longer exists', 410);
          const attachments = (envelope.attachments ?? []).map(item => store.attachment(sender.sessionId, envelope.id, item.id));
          receipt = putMessage({ direction: 'inbox', envelope: stripWorkerFields(envelope), stagedAttachments: attachments });
        }
      } else {
        const peer = peerMap.get(destination.nodeId);
        if (!peer?.token || !peer.endpoint) fail('PEER_NOT_PAIRED', 'Destination host is not paired', 403);
        if (envelope.status === 'persisted_remote') receipt = await requestPeer(peer, { nodeId: config.node_id, path: `/v0/messages/${envelope.id}/receipt` });
        else {
          const peerInfo = await requestPeer(peer, { nodeId: config.node_id, path: '/v0/info' });
          if (peerInfo.node_id !== peer.node_id || peerInfo.protocol !== PROTOCOL) fail('UNSUPPORTED_PROTOCOL', 'Peer identity/protocol mismatch');
          if (envelope.group && peerInfo.group_chat !== true) fail('GROUP_CHAT_UNSUPPORTED', 'Peer does not advertise group chat support');
          if (envelope.group?.version === 1 && peerInfo.managed_groups !== true) fail('GROUP_CHAT_UNSUPPORTED', 'Peer needs an updated daemon for managed groups');
          const limits = peerInfo.limits;
          if ((envelope.attachments ?? []).length) {
            if (!limits) fail('ATTACHMENTS_UNSUPPORTED', 'Peer does not advertise attachment support');
            attachmentManifest(envelope.attachments, { ...config.limits, ...limits });
          }
          const bodyEnvelope = stripWorkerFields(envelope);
          const attachmentFiles = (envelope.attachments ?? []).map(item => store.attachment(sender.sessionId, envelope.id, item.id));
          const multipart = attachmentFiles.length ? multipartBody(bodyEnvelope, attachmentFiles) : null;
          receipt = await requestPeer(peer, { nodeId: config.node_id, method: 'POST', path: '/v0/messages', body: multipart?.body ?? bodyEnvelope, contentType: multipart?.contentType, timeoutMs: 30000 });
        }
      }
      if (!receipt || receipt.id !== envelope.id || !['persisted_remote', 'acknowledged', 'expired'].includes(receipt.status)) fail('INVALID_RECEIPT', 'Peer returned an invalid durable receipt', 502, true);
      const expected = (envelope.attachments ?? []).map(item => item.id).sort();
      const actual = [...(receipt.attachment_ids ?? [])].sort();
      if (expected.join('\0') !== actual.join('\0')) fail('INVALID_RECEIPT', 'Receipt does not cover all attachments', 502, true);
      // Receipt polls for mail the peer already holds back off to five minutes:
      // an idle recipient may not acknowledge for hours.
      const poll = Math.max(1000, config.timing.snapshotSeconds * 1000);
      const polls = envelope.status === 'persisted_remote' ? Math.min(envelope.attempts ?? 0, 8) : 0;
      store.setDeliveryResult(envelope.id, { status: receipt.status, retryAt: Date.now() + Math.min(Math.max(poll, 300000), poll * 2 ** polls) });
    } catch (error) {
      if (closed) return;
      const missingGroupDestination = envelope.group && envelope.status !== 'persisted_remote' && error.code === 'NOT_FOUND';
      const terminal = error instanceof AppError && !error.retryable && error.status >= 400 && error.status < 500 && (missingGroupDestination || ![404, 408, 429].includes(error.status));
      const backoff = Math.min(60000, 500 * 2 ** Math.min(envelope.attempts ?? 0, 7)) + Math.floor(Math.random() * 250);
      store.setDeliveryResult(envelope.id, { status: terminal ? 'rejected' : envelope.status === 'persisted_remote' ? 'persisted_remote' : 'retry', error: error.code ?? 'DELIVERY_UNAVAILABLE', retryAt: Date.now() + backoff });
    }
  }

  async function tick() {
    if (closed || activeTick) return;
    activeTick = (async () => {
      const now = Date.now();
      if (!network.listening && now >= nextListenAttempt) await listenNetwork();
      if (closed) return;
      await concurrently(store.dueOutbox(20), 4, async envelope => { if (!closed) await deliver(envelope); });
      if (!closed && network.listening && (dirty || now - lastSnapshot >= config.timing.snapshotSeconds * 1000)) {
        dirty = false; lastSnapshot = now;
        await concurrently(outgoingPeers(), 4, async peer => {
          if (closed) return;
          try {
            const { snapshot, roomSnapshot } = discoverySnapshot(peer);
            await requestPeer(peer, { nodeId: config.node_id, method: 'POST', path: '/v0/announcements', body: snapshot, timeoutMs: 3000, maxResponseBytes: config.limits.snapshotBytes });
            if (roomSnapshot) await requestPeer(peer, { nodeId: config.node_id, method: 'POST', path: '/v0/group-announcements', body: roomSnapshot, timeoutMs: 3000 });
          } catch { /* Discovery is best effort. Refresh is available on demand. */ }
        });
      }
      if (!closed && !activeUploads.size && now - lastMaintenance >= 1000) {
        lastMaintenance = now; store.maintenance();
      }
    })().catch(error => {
      // Logs contain only a stable error category, never bodies or credentials.
      console.error(`Parler worker: ${error instanceof AppError ? error.code : 'INTERNAL_ERROR'}`);
    }).finally(() => { activeTick = undefined; });
    await activeTick;
  }

  async function listenNetwork({ startup = false } = {}) {
    nextListenAttempt = Date.now() + 5000;
    try {
      network.listen(config.port, config.listen);
      await once(network, 'listening');
    } catch (error) {
      info.network_status = 'unavailable';
      info.network_error_code = error.code ?? 'LISTEN_FAILED';
      // A missing external interface must not prevent same-host messaging.
      // Other startup errors still surface instead of hiding a port conflict.
      if (startup && error.code !== 'EADDRNOTAVAIL') throw error;
      return;
    }
    if (closed) return;
    const bound = network.address();
    info.endpoint = endpointFor(config.listen, bound.port);
    info.network_status = 'listening';
    delete info.network_error_code;
    config.endpoint = info.endpoint;
    // Preserve the bound test/development port across restart.
    if (config.port === 0) config.port = bound.port;
    saveConfig(stateDir, config);
    dirty = true;
  }

  const close = async () => {
    if (closed) return;
    closed = true;
    shutdown.abort();
    if (interval) clearInterval(interval);
    if (wakeTimer) clearInterval(wakeTimer);
    for (const connection of connections) connection.destroy();
    await Promise.all([network, local].filter(Boolean).map(server => new Promise(resolveClose => { server.close(() => resolveClose()); server.closeAllConnections?.(); })));
    await webConsole?.close();
    await wakeWorker?.close().catch(() => {});
    if (activeTick) await activeTick;
    store?.close();
    for (const path of [socketPath, lockPath]) { try { unlinkSync(path); } catch {} }
  };

  try {
    store = new Store({ stateDir, nodeId: config.node_id, limits: config.limits, timing: config.timing });
    groups = new Groups({ store, nodeId: config.node_id, requestPeer, peerFor: id => peerMap.get(id),
      consolePeer: permitsConsoleHistory, onChange: () => { dirty = true; } });
    view = createConversationView({ store, groups, label: config.label, peerLabel: id => peerMap.get(id)?.label,
      requestPeer, consolePeers: () => [...peerMap.values()].filter(permitsConsoleHistory),
    });
    webConsole = await startWebConsole({ overview: () => view.overview(consoleOperator()),
      conversation: view.conversation, joinGroup: joinConsoleGroup, removeMember: removeConsoleMember, sendMessage: sendConsoleMessage,
      sendUpload: sendConsoleUpload, attachment: consoleAttachment,
      storage: days => store.attachmentUsage(days), clearStorage: consoleClear, setAutoClear: consoleAutoClear,
      envelopeBytes: config.limits.envelopeBytes, tailnet: consoleTailnet,
    });
    if (codexWake) wakeWorker = createCodexWakeWorker({ stateDir, store, command: codexCommand });
    network = https.createServer({ key: readFileSync(join(stateDir, 'private.key')), cert: info.certificate, minVersion: 'TLSv1.2', maxHeaderSize: 16384 }, networkHandler);
    local = http.createServer({ maxHeaderSize: 16384 }, localHandler);
    for (const server of [network, local]) {
      server.requestTimeout = 35000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
      server.on('connection', socket => { connections.add(socket); socket.on('close', () => connections.delete(socket)); });
      server.on('clientError', (_error, socket) => { socket.destroy(); });
    }
    local.listen(socketPath);
    await once(local, 'listening'); chmodSync(socketPath, 0o600);
    await listenNetwork({ startup: true });
    interval = setInterval(tick, workerIntervalMs);
    if (wakeWorker) wakeTimer = setInterval(checkWake, 1000);
    checkWake();
    void tick();
    return { close, get networkAddress() { return network.address(); }, socketPath, info, store, uiUrl: webConsole.url, uiTailnetUrl: webConsole.tailnetUrl, issueUiToken: webConsole.issueToken };
  } catch (error) { await close(); throw error; }
}

function stripSecret(session) {
  const { token, ...result } = session;
  return result;
}
function stripWorkerFields(envelope) {
  const { attempts, next_attempt_at, status, ...result } = envelope;
  return result;
}
