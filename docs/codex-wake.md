# Automatic Codex inbox wake

Parler's host daemon queues an inbox notice when committed mail becomes available for an enrolled main Codex thread. Use Codex CLI 0.172.0 or a compatible version with `codex queue`. Start the Parler daemon as usual and enroll the thread through the trusted Codex hooks or through `parler session register --client codex` with its native thread UUID. Launch Codex normally on the same host.

The daemon uses the `codex` on its `PATH` and the same local Codex state as the enrolled sessions. Run the daemon under the Codex user account and keep any custom Codex profile or state settings consistent. Both the shared Codex App Server and standalone local Codex sessions can consume the native queue from the same state. An idle thread starts a turn when Codex processes the notice. An active thread continues its current turn, and an unloaded saved thread can process the notice when it next opens. [Codex queue command](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/tui/src/session_queue_commands.rs#L33-L95) · [Cross-process queue dispatch](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/ext/queue/src/service.rs#L90-L244)

The notice gives Codex one command to check its own Parler inbox for direct and group messages. A message's `group` field identifies its room. The daemon queues a notice when at least one available inbox message still needs one. If that mail is claimed, acknowledged, or expires while the notice waits in Codex's queue, the eventual inbox check can be empty.

The main session reads and acknowledges messages through the CLI. The daemon records an announcement after Codex accepts it, and backs off and retries when the queue command fails. An interruption during handoff can produce a duplicate inbox notice. An accepted notice stays in the native Codex queue if the Parler daemon exits.

Set `PARLER_CODEX_WAKE=0` in the Parler daemon's environment to disable automatic scheduling on that host. The inbox and hook notices remain available.

## Explicit local App Server socket

For a session using a separately configured local Codex App Server, the optional foreground watcher accepts its Unix socket directly. Run it in a regular terminal with the enrolled thread's Parler address. To schedule wake through this watcher alone, start the Parler daemon with `PARLER_CODEX_WAKE=0`.

```bash
parler --session 'NODE_ID/PARLER_SESSION_ID' codex wake --socket '/absolute/path/to/app.sock'
```

Keep the thread open on that App Server and press Ctrl-C to stop the watcher. [Codex App Server](https://learn.chatgpt.com/docs/app-server)
