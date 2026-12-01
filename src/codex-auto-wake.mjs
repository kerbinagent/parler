import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { address } from './common.mjs';
import { notificationText } from './codex-wake.mjs';

const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const WAKE_COOLDOWN_MS = 10_000;
const MAX_RETRY_MS = 60_000;

function queueNotice(command, threadId, notice, { signal, timeoutMs }) {
  return new Promise(resolve => {
    const processGroup = process.platform !== 'win32';
    const child = spawn(command, ['queue', '--thread', threadId, '--message', notice], {
      cwd: homedir(), detached: processGroup, stdio: 'ignore', windowsHide: true,
    });
    let unavailable = false;
    const stop = () => {
      if (child.pid === undefined) return;
      try {
        if (processGroup) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* The command can exit before cancellation reaches it. */ }
    };
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', error => { unavailable = ['ENOENT', 'EACCES'].includes(error.code); });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(code === 0 ? 'queued' : unavailable ? 'unavailable' : 'failed');
    });
  });
}

export function createCodexWakeWorker({ stateDir, store, command = 'codex', now = Date.now, timeoutMs = 10_000 }) {
  const shutdown = new AbortController();
  const attempts = new Map();
  let active, lastSessionId, commandUnavailableUntil = 0;

  function retry(attempt) {
    attempt.nextAt = now() + Math.min(MAX_RETRY_MS, 1000 * 2 ** attempt.failures);
    attempt.failures = Math.min(attempt.failures + 1, 6);
  }

  function recordWake(sessionId, attempt) {
    try { store.markWakeIds(sessionId, attempt.accepted); }
    catch { retry(attempt); return; }
    attempt.accepted = undefined;
    attempt.failures = 0;
    attempt.nextAt = now() + WAKE_COOLDOWN_MS;
  }

  async function run() {
    const timestamp = now();
    const candidates = store.listCodexWakeSessions();
    const pendingSessions = new Set(candidates.map(session => session.session_id));
    for (const [sessionId, attempt] of attempts) {
      if (attempt.nextAt > timestamp) continue;
      if (attempt.accepted) recordWake(sessionId, attempt);
      else if (!pendingSessions.has(sessionId)) attempts.delete(sessionId);
    }
    if (timestamp < commandUnavailableUntil) return;

    const nextIndex = candidates.findIndex(session => session.session_id === lastSessionId) + 1;
    for (const { session_id: sessionId } of [...candidates.slice(nextIndex), ...candidates.slice(0, nextIndex)]) {
      const attempt = attempts.get(sessionId) ?? { nextAt: 0, failures: 0 };
      if (attempt.nextAt > timestamp || attempt.accepted) continue;
      const session = store.getSession(sessionId);
      if (session.client_kind !== 'codex' || session.coordinator_role !== 'main' ||
          session.presence === 'closed' || session.closed || !THREAD_ID.test(session.native_id)) continue;
      const { wake_ids: ids } = store.pendingWakeIds(sessionId);
      if (!ids.length) continue;

      address(session.address);
      const notice = notificationText(stateDir, session.address);
      attempts.set(sessionId, attempt);
      lastSessionId = sessionId;
      const result = await queueNotice(command, session.native_id, notice, { signal: shutdown.signal, timeoutMs });
      if (result === 'queued') {
        attempt.accepted = ids;
        recordWake(sessionId, attempt);
      } else if (!shutdown.signal.aborted) {
        retry(attempt);
        if (result === 'unavailable') commandUnavailableUntil = now() + MAX_RETRY_MS;
      }
      // Leave the next session to the next tick, even when the child fails.
      return;
    }
  }

  return {
    tick() {
      if (shutdown.signal.aborted) return Promise.resolve();
      active ??= run().finally(() => { active = undefined; });
      return active;
    },
    async close() {
      shutdown.abort();
      await active;
    },
  };
}
