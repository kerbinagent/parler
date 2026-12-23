import { address } from './common.mjs';
import { defaultCodexSocket, queueCodexNotice } from './codex-wake.mjs';

const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const WAKE_COOLDOWN_MS = 10_000;
const MAX_RETRY_MS = 60_000;

export function createCodexWakeWorker({ stateDir, store, command = 'codex',
  socketPath = command === 'codex' ? defaultCodexSocket() : undefined, now = Date.now, timeoutMs = 10_000 }) {
  const shutdown = new AbortController();
  const attempts = new Map();
  let active, lastSessionId, commandUnavailableUntil = 0;

  function retry(attempt) {
    attempt.nextAt = now() + Math.min(MAX_RETRY_MS, 1000 * 2 ** attempt.failures);
    attempt.failures = Math.min(attempt.failures + 1, 6);
  }

  function recordWake(sessionId, attempt) {
    try { store.completeCodexNotice(sessionId, attempt.accepted, true); }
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
    const isClosed = ({ session_id: id }) => Number(store.getSession(id).presence === 'closed');
    const queue = [...candidates.slice(nextIndex), ...candidates.slice(0, nextIndex)].sort((a, b) => isClosed(a) - isClosed(b));
    for (const { session_id: sessionId } of queue) {
      const attempt = attempts.get(sessionId) ?? { nextAt: 0, failures: 0 };
      if (attempt.nextAt > timestamp || attempt.accepted) continue;
      const session = store.getSession(sessionId);
      if (session.client_kind !== 'codex' || session.coordinator_role !== 'main' ||
          !THREAD_ID.test(session.native_id)) continue;
      if (!store.hasCodexNotice(sessionId)) continue;

      address(session.address);
      // Codex runs its start hook at the next prompt, so a reopened thread still
      // looks closed here. The shared server knows whether it is loaded; a
      // private process can't tell, so mail then waits for the hook.
      const reopenedOnly = session.presence === 'closed';
      attempts.set(sessionId, attempt);
      lastSessionId = sessionId;
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutMs)]);
      try {
        const result = await queueCodexNotice({ socketPath, command, signal, loadedOnly: reopenedOnly, threadId: session.native_id, stateDir,
          sessionAddress: session.address, claim: () => store.claimCodexNotice(sessionId),
          release: id => store.completeCodexNotice(sessionId, id, false) });
        if (result.claimId) {
          attempt.accepted = result.claimId;
          recordWake(sessionId, attempt);
        } else retry(attempt);
      } catch (error) {
        if (!shutdown.signal.aborted) retry(attempt);
        if (error.code === 'CODEX_BINARY_UNAVAILABLE') commandUnavailableUntil = now() + MAX_RETRY_MS;
      }
      // Leave the next session to the next tick, even when Codex fails.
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
