import http from 'node:http';
import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { address, AppError, cleanText, sha256, VERSION } from './common.mjs';
import { localRequest } from './local-client.mjs';
import { codexInboxText } from './codex-inbox.mjs';

const CLI_PATH = fileURLToPath(new URL('../bin/parler.mjs', import.meta.url));
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RPC_TIMEOUT_MS = 5000;
const MAX_RPC_BYTES = 1024 * 1024;
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const unavailable = () => new AppError('CODEX_UNAVAILABLE', 'Cannot reach the local Codex App Server', 503, true);
const protocolError = () => new AppError('CODEX_PROTOCOL', 'Invalid response from the local Codex App Server', 502);

export function defaultCodexSocket() {
  return resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock');
}

async function inspectCodexSocket(socketPath, verifyDefault) {
  validateCodexSocket(socketPath);
  try {
    const [target, aliasDirectory] = await Promise.all([realpath(socketPath), realpath(dirname(socketPath))]);
    const [details, parent, aliasParent] = await Promise.all([stat(target), stat(dirname(target)), stat(aliasDirectory)]);
    const uid = process.getuid?.();
    const protectedDirectory = directory => directory.isDirectory() &&
      (uid === undefined || directory.uid === uid || directory.uid === 0) &&
      (!(directory.mode & 0o022) || !!(directory.mode & 0o1000));
    const invalid = () => new AppError('INVALID_CODEX_SOCKET', 'The local Codex App Server socket must be user-owned and protected');
    if (!details.isSocket() || (uid !== undefined && details.uid !== uid) || !protectedDirectory(parent) || !protectedDirectory(aliasParent)) throw invalid();
    if (verifyDefault && uid !== undefined) {
      // Match Codex's native local rendezvous check. A forwarded socket bound
      // directly at the default path is not the local Codex daemon.
      const nativeDirectory = join(await realpath('/tmp'), `codex-daemon-${uid}`);
      const expected = join(nativeDirectory, sha256(join(aliasDirectory, basename(socketPath))));
      if (target !== expected || parent.uid !== uid || (parent.mode & 0o777) !== 0o700) throw invalid();
    }
    return validateCodexSocket(target);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error.code === 'ENOENT') return undefined;
    throw unavailable();
  }
}

function rpcConnection(send, signal) {
  let nextId = 0, pending;
  const fail = error => pending?.finish(error);
  return {
    fail,
    receive(data) {
      if (!pending) return;
      if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_RPC_BYTES) { fail(protocolError()); return; }
      let message;
      try { message = JSON.parse(data); } catch { fail(protocolError()); return; }
      if (!message || message.method !== undefined || message.id !== pending.id) return;
      if (message.error) {
        if (message.error.code === -32601) fail(new AppError('CODEX_UNSUPPORTED', 'The local Codex App Server does not support the requested wake RPC', 501));
        // Codex error payloads can include prompt and tool data.
        else fail(new AppError('CODEX_REJECTED', 'The local Codex App Server rejected the wake request', 502, true));
      } else if (message.result && typeof message.result === 'object') pending.finish(undefined, message.result);
      else fail(protocolError());
    },
    notify(method) { signal.throwIfAborted(); send(JSON.stringify({ method })); },
    request(method, params) {
      signal.throwIfAborted();
      const id = ++nextId;
      return new Promise((resolveRequest, reject) => {
        const timer = setTimeout(() => fail(unavailable()), RPC_TIMEOUT_MS);
        pending = { id, finish(error, result) {
          clearTimeout(timer);
          pending = undefined;
          if (error) reject(error);
          else resolveRequest(result);
        } };
        try { send(JSON.stringify({ id, method, params })); } catch { fail(unavailable()); }
      });
    },
  };
}

export function validateCodexSocket(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\u0000-\u001f\u007f]/u.test(path) || Buffer.byteLength(path) > 107) {
    throw new AppError('INVALID_INPUT', 'Codex wake requires an absolute Unix socket path of at most 107 bytes');
  }
  return path;
}

/** Use Node's WebSocket framing with an HTTP upgrade carried over a Unix socket. */
async function connectCodex(socketPath, signal) {
  let stream, request, finishOpen;
  const dispatcher = {
    dispatch({ path, method, headers }, handler) {
      const handshakeHeaders = { ...headers, connection: 'Upgrade', upgrade: 'websocket' };
      request = http.request({ socketPath, path, method, headers: handshakeHeaders, agent: false });
      const controller = { abort: error => request.destroy(error), rawHeaders: undefined };
      // Node exposes the WebSocket dispatcher through Undici, which changed
      // the dispatch callbacks in newer releases.
      if (handler.onRequestStart) handler.onRequestStart(controller);
      else handler.onConnect(controller.abort);
      const onError = error => {
        if (handler.onResponseError) handler.onResponseError(controller, error);
        else handler.onError(error);
      };
      request.on('error', onError);
      request.on('response', response => {
        response.destroy();
        onError(unavailable());
      });
      request.on('upgrade', (response, socket, head) => {
        stream = socket;
        socket.pause();
        socket.on('error', () => {});
        controller.rawHeaders = response.rawHeaders.map(value => Buffer.from(value, 'latin1'));
        if (handler.onRequestUpgrade) handler.onRequestUpgrade(controller, response.statusCode, response.headers, socket);
        else handler.onUpgrade(response.statusCode, controller.rawHeaders, socket);
        setImmediate(() => {
          if (head.length) socket.unshift(head);
          socket.resume();
        });
      });
      request.end();
      return true;
    },
  };
  signal.throwIfAborted();
  const socket = new WebSocket('ws://localhost/', { dispatcher });
  const rpc = rpcConnection(text => {
    if (socket.readyState !== WebSocket.OPEN) throw unavailable();
    socket.send(text);
  }, signal);
  const disconnected = () => { finishOpen?.(unavailable()); rpc.fail(unavailable()); };
  const close = () => {
    request?.destroy();
    stream?.destroy();
    socket.close();
    disconnected();
    signal.removeEventListener('abort', close);
  };
  socket.addEventListener('open', () => finishOpen?.(stream ? undefined : unavailable()), { once: true });
  socket.addEventListener('error', disconnected);
  socket.addEventListener('close', disconnected);
  socket.addEventListener('message', ({ data }) => rpc.receive(data));
  signal.addEventListener('abort', close, { once: true });
  try {
    await new Promise((opened, reject) => {
      const timer = setTimeout(disconnected, RPC_TIMEOUT_MS);
      finishOpen = error => { clearTimeout(timer); finishOpen = undefined; if (error) reject(error); else opened(); };
    });
  } catch (error) { close(); throw error; }
  return { ...rpc, close };
}

function connectCodexStdio(command, signal) {
  signal.throwIfAborted();
  const processGroup = process.platform !== 'win32';
  const child = spawn(command, ['app-server', '--listen', 'stdio://'], {
    cwd: homedir(), detached: processGroup, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const rpc = rpcConnection(text => child.stdin.write(`${text}\n`), signal);
  const stop = () => {
    rpc.fail(unavailable());
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    try { if (processGroup) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
    catch { /* The child can exit before cancellation reaches it. */ }
  };
  signal.addEventListener('abort', stop, { once: true });
  let buffer = Buffer.alloc(0);
  child.stdout.on('data', bytes => {
    buffer = Buffer.concat([buffer, bytes]);
    let newline;
    while ((newline = buffer.indexOf(0x0a)) >= 0) {
      if (newline > MAX_RPC_BYTES) { rpc.fail(protocolError()); stop(); return; }
      if (newline > 0) rpc.receive(buffer.subarray(0, newline).toString('utf8'));
      buffer = buffer.subarray(newline + 1);
    }
    if (buffer.length > MAX_RPC_BYTES) { rpc.fail(protocolError()); stop(); }
  });
  child.stdin.on('error', () => rpc.fail(unavailable()));
  child.stdout.on('error', () => rpc.fail(unavailable()));
  child.once('error', error => rpc.fail(['ENOENT', 'EACCES'].includes(error.code)
    ? new AppError('CODEX_BINARY_UNAVAILABLE', 'The local Codex executable is unavailable', 503, true) : unavailable()));
  const closed = new Promise(done => child.once('close', () => { rpc.fail(unavailable()); done(); }));
  return { ...rpc, embedded: true, async close() { signal.removeEventListener('abort', stop); stop(); await closed; } };
}

async function connectWakeTransport({ socketPath, command, signal, sharedOnly }) {
  if (socketPath) {
    const target = await inspectCodexSocket(socketPath, command === 'codex' && socketPath === defaultCodexSocket());
    if (target) return connectCodex(target, signal);
  }
  if (command && !sharedOnly) return connectCodexStdio(command, signal);
  throw unavailable();
}

export async function queueCodexNotice({ socketPath, command, signal, threadId, stateDir, sessionAddress, claim, release, idleOnly = false, loadedOnly = false }) {
  // Only the shared server knows whether a thread is loaded.
  const client = await connectWakeTransport({ socketPath, command, signal, sharedOnly: loadedOnly });
  let claimId, accepted = false, uncertain = false;
  try {
    await client.request('initialize', {
      clientInfo: { name: 'parler', title: 'Parler', version: VERSION },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    client.notify('initialized');
    const { thread } = await client.request('thread/read', { threadId, includeTurns: false });
    if (thread?.id !== threadId) throw protocolError();
    if (thread.ephemeral !== false || thread.parentThreadId != null || thread.agentRole != null ||
        thread.agentNickname != null || (thread.source && typeof thread.source === 'object' && 'subAgent' in thread.source)) {
      throw new AppError('CODEX_THREAD_UNSUPPORTED', 'Codex wake requires a durable main Codex thread');
    }
    if ((idleOnly || loadedOnly) && thread.status?.type === 'notLoaded') return { status: 'thread_not_loaded' };
    if (idleOnly && thread.status?.type === 'active') return { status: 'thread_busy' };
    if (!['idle', ...(idleOnly ? [] : ['active', 'notLoaded'])].includes(thread.status?.type)) return { status: 'thread_unavailable' };

    // Codex dispatches queued input only when idle. A normal turn starting after
    // thread/read cannot be steered by this RPC.
    const queue = await client.request('thread/queue/list', { threadId, limit: 1 });
    if (!Array.isArray(queue.data) || queue.data.length > 1) throw protocolError();
    if (client.embedded && socketPath && await inspectCodexSocket(socketPath, socketPath === defaultCodexSocket())) {
      // The normal local server can start while the stdio process initializes.
      // Retry using the shared server when it becomes available.
      throw unavailable();
    }
    // The claim prevents a lifecycle hook from injecting the same mail while
    // the App Server is accepting the queue request.
    const batch = await claim();
    if (!Array.isArray(batch?.messages)) throw protocolError();
    if (!batch.messages.length) return { status: 'watching' };
    if (!UUID.test(batch.claim_id)) throw protocolError();
    claimId = batch.claim_id;
    const prefix = `${quote(process.execPath)} ${quote(CLI_PATH)} --state ${quote(stateDir)} --client codex --session ${quote(sessionAddress)}`;
    const notice = codexInboxText(prefix, batch.messages);
    const ids = batch.messages.map(item => item.inline_ref).sort();
    const clientUserMessageId = `parler-wake-${sha256(JSON.stringify(ids))}`;
    const queued = queue.data[0];
    if (!(queued?.clientUserMessageId === clientUserMessageId && queued.input?.length === 1 &&
        queued.input[0]?.type === 'text' && queued.input[0].text === notice)) {
      if (idleOnly && queued) return { status: 'queue_busy' };
      uncertain = true;
      try {
        const { queuedSubmission } = await client.request('thread/queue/add', {
          threadId, clientUserMessageId, input: [{ type: 'text', text: notice, text_elements: [] }],
        });
        if (typeof queuedSubmission?.id !== 'string' || !queuedSubmission.id || queuedSubmission.clientUserMessageId !== clientUserMessageId) throw protocolError();
      } catch (error) {
        if (['CODEX_REJECTED', 'CODEX_UNSUPPORTED'].includes(error.code)) uncertain = false;
        throw error;
      }
    }
    accepted = true;
    return { status: 'wake_queued', claimId, messageCount: batch.messages.length };
  } finally {
    await client.close();
    if (claimId && !accepted && !uncertain) await release(claimId);
  }
}

export async function watchCodexInbox({ stateDir, binding, socketPath, signal = new AbortController().signal, onStatus = () => {}, intervalMs = 5000 }) {
  validateCodexSocket(socketPath);
  cleanText(stateDir, 'Parler state directory', 4096);
  if (!isAbsolute(stateDir) || binding?.client_kind !== 'codex' || !UUID.test(binding.native_id) ||
      typeof binding.token !== 'string' || !binding.token) {
    throw new AppError('INVALID_INPUT', 'Codex wake requires the binding of an enrolled Codex thread');
  }
  address(binding.address);
  const request = (requestPath, options) => localRequest(stateDir, { path: requestPath, token: binding.token, ...options });
  const peek = async () => {
    const result = await request('/local/notices/codex');
    if (typeof result?.pending !== 'boolean') throw new AppError('DAEMON_RESPONSE', 'Parler daemon returned an invalid wake status', 502);
    return result.pending;
  };
  const claim = () => request('/local/notices/codex/claim', { method: 'POST', body: {} });
  const complete = (id, queued) => request('/local/notices/codex/complete', { method: 'POST', body: { claim_id: id, queued } });
  let previousStatus;
  const report = (status, details = {}) => {
    const value = { status, ...details };
    const key = JSON.stringify(value);
    if (status === 'wake_queued' || key !== previousStatus) onStatus(value);
    previousStatus = key;
  };
  let verified = false;
  let pendingMark;
  const mark = async () => {
    const receipt = await complete(pendingMark.claimId, true);
    const marked = receipt?.marked;
    if (!Number.isInteger(marked) || marked < 0 || marked > pendingMark.messageCount) {
      throw new AppError('DAEMON_RESPONSE', 'Parler daemon returned an invalid wake receipt', 502, true);
    }
    report('wake_queued', { message_count: pendingMark.messageCount });
    pendingMark = undefined;
  };
  while (!signal.aborted) {
    try {
      if (!verified) {
        const session = await request('/local/session');
        if (session?.client_kind !== 'codex' || session.coordinator_role !== 'main' ||
            session.native_id !== binding.native_id || session.address !== binding.address) {
          throw new AppError('INVALID_BINDING', 'Codex wake binding does not match the enrolled main session');
        }
        verified = true;
      }
      if (pendingMark) await mark();
      if (signal.aborted) return;
      if (!await peek()) report('watching');
      else if (!signal.aborted) {
        const result = await queueCodexNotice({ socketPath, threadId: binding.native_id, stateDir,
          sessionAddress: binding.address, claim, release: id => complete(id, false), signal, idleOnly: true });
        if (result.claimId) {
          // A transient Parler outage after Codex accepts the notice must only
          // retry the marker, without sending the notice twice.
          pendingMark = result;
          await mark();
        } else report(result.status);
      }
    } catch (error) {
      if (error.code === 'SESSION_CLOSED') { report('session_closed'); return; }
      if (signal.aborted) return;
      if (!error.retryable) throw error;
      report('retrying', { code: error.code });
    }
    try { await delay(intervalMs, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}
