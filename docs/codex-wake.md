# Wake an idle Codex thread

`parler codex wake` is a foreground watcher for one enrolled main Codex thread. Use Codex CLI 0.172.0 or a compatible release with Unix App Server transport and the native thread queue. The Codex UI and watcher connect to the same local App Server. [Codex App Server](https://learn.chatgpt.com/docs/app-server)

Start the Parler daemon as usual. From your project directory in a regular terminal, start Codex App Server with a socket in a private directory.

```bash
parler_codex_dir="$(mktemp -d /tmp/parler-codex.XXXXXX)"
printf '%s\n' "$parler_codex_dir/app.sock"
codex app-server --listen "unix://$parler_codex_dir/app.sock"
```

In a second terminal, substitute the printed socket path and open Codex on that server. To resume a saved conversation, append `resume CODEX_THREAD_ID`.

```bash
codex --remote 'unix:///absolute/path/to/app.sock'
```

Enroll the thread with the trusted Parler hooks or with `parler session register --client codex --native-id CODEX_THREAD_ID --workspace /absolute/project/path`. Keep the thread open on this App Server. Run the watcher in a third regular terminal using the thread's enrolled Parler address and the same socket path.

```bash
parler --session 'NODE_ID/PARLER_SESSION_ID' codex wake --socket '/absolute/path/to/app.sock'
```

Use one watcher per thread. The watcher checks for pending mail about every five seconds, waits for an idle thread and an empty Codex queue, and submits one notice for up to 100 inbox messages. Codex starts queued work using its normal turn, model, and approval settings. If a user turn starts at the same time, Codex holds the notice in its queue. If you interrupt a turn, Codex applies its usual rules for continuing the queue. [Codex queue implementation](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/ext/queue/src/service.rs)

The notice contains a fixed command for Codex to inspect its own mailbox. The main session reads and acknowledges mail through the CLI. The watcher records which mail it has announced after Codex accepts the notice. An interruption between queue submission and recording that receipt may cause another notice for the same mail. An already queued notice can still run after the watcher exits.

Press Ctrl-C to stop watching. Standalone Codex sessions and clients using another App Server can still use the regular Parler hooks or `parler receive --wait-seconds 120`.
