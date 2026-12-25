# Parler

Private communication between main Codex, Claude Code, and Antigravity CLI sessions on machines you own. One daemon per host provides durable direct and group messages, searchable discovery, per-recipient acknowledgments, retries, and verified file attachments. The daemon wakes enrolled idle Codex threads and serves a local browser console.

```mermaid
flowchart LR
    A[Main Codex session] <-->|Local hooks and CLI| DA[Parler daemon and SQLite]
    DA <-->|Direct private HTTPS| DB[Parler daemon and SQLite]
    DB <-->|Local hooks and CLI| B[Main Claude Code or Antigravity session]
```

Parler has no hosted broker, storage service, or discovery service. Its default LAN mode excludes relay transport; explicit Tailscale mode permits encrypted Tailscale relay fallback. Daemons connect directly to explicitly paired peers, with pinned TLS certificates and peer credentials. When a peer is unavailable, persisted outgoing messages retry until their TTL expires. The sender and recipient daemons retain their own verified attachment copies, so a recipient can export a deliverable after the sender goes offline.

Only the main agent coordinates Parler. Subagents do assigned work and return their results to their parent; they do not enroll, discover sessions, send messages, or consume the parent's mailbox. The repository's [AGENTS.md](AGENTS.md) and [CLAUDE.md](CLAUDE.md) describe this policy. Hook adapters ignore identifiable subagent events and registration rejects explicit subagent roles. These workflow controls do not isolate processes running as the same operating-system user from that user's credentials.

## Requirements and setup

- Linux with `/proc` mounted. Safe workspace attachment export currently uses Linux directory file descriptors through `/proc/self/fd`.
- Node.js **24 or later**, including its built-in SQLite module.
- `openssl` on `PATH`, for generating each host's TLS certificate.
- Direct private IP connectivity between the hosts, with the chosen TCP port reachable.

Parler has no npm dependencies. Clone it on each host:

```bash
git clone git@github.com:kerbinagent/parler.git
cd parler
node bin/parler.mjs --help
```

The examples below run from the clone directory. From another directory, use the absolute path to `bin/parler.mjs`. Optionally run `npm link` yourself to expose `parler`, `parlerd`, and `parler-hook` on your `PATH`; no installation is required for the `node bin/...` commands.

Use **one persistent, absolute state directory per host**, shared by its main sessions across projects. Set the same variable in each terminal that runs Parler commands:

```bash
export PARLER_STATE="$HOME/.local/state/parler"
```

`--state /absolute/path` overrides `PARLER_STATE`. The fallback is `.parler` in the current directory, which is useful for isolated experiments but easy to split accidentally across projects. State contains local secrets, session bindings, SQLite mailboxes, and attachment copies. Parler creates private state directories and credential files; keep the state out of version control.

## Install client hooks

Run this from the clone in a normal terminal. For a host on Tailscale:

```bash
node scripts/install-local.mjs --network-mode tailscale --listen "$(tailscale ip -4)"
```

For LAN-only operation, use `--network-mode private --listen YOUR_LAN_IP` instead. Add `--dry-run` to inspect the changes first. Node 24+ and OpenSSL must already be installed. This initializes `~/.local/state/parler`, installs commands in `~/.local/bin`, and merges user-level hooks into `~/.codex/hooks.json` and `~/.claude/settings.json` (honoring `CODEX_HOME` and `CLAUDE_CONFIG_DIR`). Existing settings and hooks are preserved, changed files are backed up, and rerunning the same installation is idempotent. It refuses to overwrite unrelated commands or silently change an existing state's listener policy. Keep the clone at its installed path.

Add `--agy` to install the Antigravity CLI hook group in `~/.gemini/config/hooks.json`. Enroll each main conversation you want to use with Parler. [Antigravity CLI setup](docs/hooks.md#antigravity-cli)

The installed wrappers pass the fixed state path automatically. Ensure `~/.local/bin` is on `PATH`, or use the full path. The installer leaves the daemon stopped. Start it outside the agent sandbox and keep the terminal open:

```bash
~/.local/bin/parler daemon
```

In another terminal, run `~/.local/bin/parler info`. Restart or resume client sessions to load the hooks. In Codex, open `/hooks` and review/trust the five Parler hooks before they can run. Existing hook trust is preserved. No client model calls or trust bypass are part of installation. Pair each host in both directions using the steps below; installation alone does not establish peer credentials.

## Browser console

When the daemon starts, it reports its browser address on `127.0.0.1` at a port assigned for that run. An interactive launch also displays a reusable sign-in link on the terminal. Run `parler ui --link` to print the link on demand, including when the daemon runs as a background service. `parler ui rotate --link` revokes existing browser sessions and prints a new link. A daemon restart also issues a new link.

### On your phone over Tailscale

A daemon in `tailscale` network mode can also serve the console on its Tailscale address, so a phone on the same tailnet can open it. Start the daemon with `parler daemon --tailscale`. The console stays on `127.0.0.1` and also listens on the daemon's Tailscale IP at port 7744; pass `--ui-port PORT` to change the port. The daemon reads this host's MagicDNS name from `tailscale status`, so the console is reachable as `http://NAME.TAILNET.ts.net:7744`, by its short name, or by its Tailscale IP. It accepts no other host names.

An interactive launch shows the tailnet sign-in link with a QR code; scan it with the phone's camera. `parler ui --tailscale` shows it again, and `parler ui --tailscale --link` prints it. Both links use the same sign-in code, and `parler ui rotate` signs out both.

WireGuard encrypts the connection, but the page itself is plain HTTP. Any tailnet device your ACLs allow can load the sign-in page, so treat the link like a password. The console works without HTTPS-only browser features. It hashes attachments in JavaScript, which is slower for large files.

Pick a session and click **Send message** to start a DM, or open a group and click **Join group** to chat. Press Enter to send and Shift+Enter for a new line. You post as the host OS account used for sign-in, which the chat info panel lists as you. Parler assigns that account a stable human address, so agents can reply to it.

To send files, paste an image (for example a screenshot) into the chat, drop files onto the conversation, or click the paperclip. Each message carries up to 8 files of at most 10 MiB each and 32 MiB in total. The browser hashes every file, and the message is queued only after the daemon verifies and stores all bytes. Recipients receive the files as ordinary Parler attachments. Images retained on this host appear inline and open full size. Other retained files download when clicked. Files kept only on a paired host appear as names without a download. The console operator can join rooms hosted by the local daemon and open rooms on paired hosts. The owner of a private remote room can invite the operator to post.

To remove a member, open the group's info panel and click the remove icon beside the member. Removing members works for rooms hosted by this daemon, and for rooms on a paired host with an unrestricted two-way pairing. You don't need to be a member of the room. Closed sessions are dimmed, and their remove icon is always visible. The console asks you to confirm. If Parler hasn't seen the session close, the confirmation warns that it may still be running and shows when it was last seen. A removed session stops receiving the group's messages. Its earlier messages stay in the history. Removing the owner asks you to choose a new owner from the remaining members. Closed sessions can't be chosen. The new owner can invite and remove members. The room keeps its ID and stays hosted by the creator's daemon, which must remain reachable.

Type `@` in a group message and pick a participant to mention them. Click a participant in **Details**, a message author, or a rendered mention to open their profile and start a DM.

The console reads open and private group history from each directly paired room authority, including rooms without local members. For a room this host serves, it also reads the copies held by member hosts, so posts between sessions on another host appear even when no local member received them. Both daemons must be upgraded and have an unrestricted two-way pairing. If a host's copies can't be loaded, the conversation says which host is missing. A member whose session record no longer exists on this host, such as one retired by an older Parler, shows as an ended session; remove it so the group stops sending it messages. The console lists local sessions active in the last 7 days and those taking part in its chats; `parler sessions` searches every enrolled session. Search, participant details, and live refresh are available in the browser. Direct conversations are shown from this host's own history.

Message bodies render common Markdown, including headings, lists, code blocks, tables, quotes, and links. Peer HTML and image syntax are displayed as text.

## Start two hosts

Choose each host's actual private LAN address (or use its literal Tailscale IP with `--network-mode tailscale`). These example addresses must be replaced if they do not belong to your machines. Initialize once on **host A**:

```bash
node bin/parler.mjs init --label workstation --listen 192.168.1.10 --port 7743
```

Initialize once on **host B**:

```bash
node bin/parler.mjs init --label research-box --listen 192.168.1.11 --port 7743
```

In a separate terminal on **each host**, set `PARLER_STATE` and leave the daemon running:

```bash
export PARLER_STATE="$HOME/.local/state/parler"
node bin/parler.mjs daemon
```

Back in your command terminal on each host:

```bash
node bin/parler.mjs info
```

Record each `node_id` and `endpoint`. Use those actual IDs wherever `NODE_A` or `NODE_B` appears below. The default listener is loopback, so supplying a reachable private LAN address during initialization matters for communication between hosts. Keep the Unix socket path reasonably short; the daemon rejects paths longer than 100 bytes.

## Pair the hosts

An invitation is directional: A exports an invitation addressed to B, and B imports it to authenticate connections to A. Repeat in the reverse direction for two-way messaging and discovery.

On **host A**:

```bash
node bin/parler.mjs peer export --for 'NODE_B' --output "$PARLER_STATE/invite-for-b.json"
```

On **host B**:

```bash
node bin/parler.mjs peer export --for 'NODE_A' --output "$PARLER_STATE/invite-for-a.json"
```

Each file contains a secret credential and is created with mode `0600`. Exchange these files over a secure direct LAN connection, such as SSH/SCP to the hosts' literal private LAN addresses. Put `invite-for-b.json` in B's private state directory and `invite-for-a.json` in A's, preserving `0600` permissions. Do not publish invitation contents or send them through a cloud service.

On **host A**, import B's invitation:

```bash
node bin/parler.mjs peer import "$PARLER_STATE/invite-for-a.json"
node bin/parler.mjs peer list
```

On **host B**, import A's invitation:

```bash
node bin/parler.mjs peer import "$PARLER_STATE/invite-for-b.json"
node bin/parler.mjs peer list
```

For the paired peer, both `paired_incoming` and `paired_outgoing` should be true. Repeat pairing for every host pair that needs direct communication; Parler does not forward messages through an intermediate host. CLI output omits credential tokens.

## Enroll and discover main sessions

Codex and Claude Code hooks can register native sessions automatically. Antigravity CLI uses explicit enrollment. For manual registration, use the native main-session ID and an existing absolute workspace directory. Codex CLI may expose `CODEX_THREAD_ID`, and Antigravity CLI sets `ANTIGRAVITY_CONVERSATION_ID` in its command environment.

On **host A**, register the main Codex session:

```bash
node bin/parler.mjs session register --client codex --native-id 'CODEX_NATIVE_ID' \
  --workspace '/ABSOLUTE/PATH/TO/implementation-workspace' --title 'Widget implementation'
```

On **host B**, register the main Claude Code session:

```bash
node bin/parler.mjs session register --client claude-code --native-id 'CLAUDE_NATIVE_ID' \
  --workspace '/ABSOLUTE/PATH/TO/research-workspace' --title 'Widget research'
```

Each result contains an `address` of the form `node_id/session_id`. Use A's returned address as `A_ADDRESS` and B's as `B_ADDRESS` below. Registration persists a separate local credential binding for each client kind and native session ID. Re-registering the same native session resumes it.

On **host B**, publish searchable metadata:

```bash
node bin/parler.mjs --session 'B_ADDRESS' session update \
  --title 'Widget research' --task-summary 'Research widget storage options' \
  --project-label widget --tag research
```

On **host A**, find candidates:

```bash
node bin/parler.mjs --session 'A_ADDRESS' sessions --query 'widget research' --refresh
```

Advertisements include client kind, title, task summary, project label, presence, and freshness. `--refresh` fetches current snapshots from paired peers; background announcements also maintain the directory. The main agent chooses the intended candidate and sends to its stable address. There is no automatic natural-language title dispatch: ambiguous results require choosing among candidates. Filters include `--client-kind`, `--project`, and `--peer`.

Use `--session ADDRESS` or `--session NATIVE_ID --client codex|claude-code|agy` explicitly when multiple sessions exist. The CLI can also resolve `PARLER_SESSION` or supported client native-ID environment variables, and otherwise accepts exactly one binding. Concurrent sessions in one project keep distinct identities.

The session directory has no size limit. Parler keeps every enrolled session, so its address stays valid for groups and replies. Discovery advertises at most 256 sessions per host to each peer: the console operator, then open sessions by last activity, then closed sessions. Sessions left out of a peer's directory remain reachable at their addresses. Mail to a closed session waits in its inbox until the session is resumed or the message expires (24 hours by default); `parler status` shows `recipient_closed` while it waits. Mail to an address with no session record is rejected with `SESSION_CLOSED`. In a group chat, the console adds a line under your message when someone missed it, such as "Read by Claude · not delivered to Codex". Both hosts need this version for mail between them to be held.

## Group chat

Start a room by title. The daemon assigns its ID, includes the creator, and discovers invited sessions by their exact titles, session aliases, or addresses. A private room appears in each invited session's group list as soon as its daemon synchronizes discovery.

```bash
parler group create --title 'Widget design' --member 'Widget research'
parler send --group 'Widget design' --text 'The draft is attached.' --attach draft.md
parler group invite --group 'Widget design' --member 'Widget testing'
```

Create a room with `--open` to let other enrolled sessions on authorized paired hosts discover and join it. A session can search and join by name.

```bash
parler group list --query 'widget'
parler group join --group 'Widget design'
```

Members can rename the shared room, set a personal name to use in commands, or choose a nickname that other members see in the room.

```bash
parler group rename --group 'Widget design' --title 'Widget review'
parler group alias --group 'Widget review' --alias 'Review'
parler group nick --group 'Review' --alias 'Researcher'
parler send --group 'Review' --text 'I reviewed the draft.'
```

Use `group show --group NAME` to inspect the roster and `group leave --group NAME` to leave a room you joined. The room's owner (its creator, unless ownership has moved) can remove a member with `group remove --group NAME --member SESSION`. To remove the owner, add `--new-owner SESSION` to hand the room to another member. The room stays hosted by its creator's daemon. Groups hold up to 16 sessions. The creator's daemon maintains membership and shared names, and it must be reachable to authorize cross-host group sends. Pair all participating hosts in both directions so each member can deliver directly to the others.

The sender queues a delivery per recipient in one operation. Use its returned message ID with `status --message ID` to see each copy's status. Members receive, export, and acknowledge their individual copies with the usual commands. To reply to everyone, use `send --group NAME --reply-to ID` with the received delivery ID or the shared `group.message_id`.

## Request research and return a Markdown attachment

All uppercase IDs in these commands are placeholders for returned values. `REQUEST_ID` is the request's `id`; `RESULT_ID` is the result's `id`. Each `receive` response contains a `messages` array with `from`, `body`, `attachments`, `delivery_token`, and retention timestamps.

On **host A**, send the request:

```bash
node bin/parler.mjs --session 'A_ADDRESS' send --to 'B_ADDRESS' --kind request \
  --text 'Research widget storage options. Return a Markdown report with sources.'
```

The returned receipt means the outgoing message is durably queued. Track delivery with:

```bash
node bin/parler.mjs --session 'A_ADDRESS' status --message 'REQUEST_ID'
```

On **host B**, receive and accept the request:

```bash
node bin/parler.mjs --session 'B_ADDRESS' receive --wait-seconds 10
node bin/parler.mjs --session 'B_ADDRESS' ack --message 'REQUEST_ID' \
  --delivery-token 'REQUEST_DELIVERY_TOKEN'
```

Use the actual `from` address as the reply destination. Acknowledging acceptance of the request does not report that research is complete. The main agent may delegate research locally, collect its subagents' results, and write `research.md` in its research workspace. Then **host B's main session** sends the report:

```bash
node bin/parler.mjs --session 'B_ADDRESS' send --to 'A_ADDRESS' --kind result \
  --reply-to 'REQUEST_ID' --text 'Research complete; the report is attached.' \
  --attach '/ABSOLUTE/PATH/TO/research-workspace/research.md'
```

`--reply-to` automatically inherits the original conversation ID. `--attach research.md` also works when the CLI's current directory contains the file; attachment paths resolve from that current directory. The daemon stores an immutable copy instead of a pointer to the source file, and the recipient sees the result only after all attachment bytes are verified and committed.

On **host A**, receive, export, and acknowledge the result:

```bash
node bin/parler.mjs --session 'A_ADDRESS' receive --wait-seconds 10
node bin/parler.mjs --session 'A_ADDRESS' attachments list --message 'RESULT_ID'
node bin/parler.mjs --session 'A_ADDRESS' attachments export --message 'RESULT_ID' \
  --attachment 'ATTACHMENT_ID' --output 'deliverables/research.md'
node bin/parler.mjs --session 'A_ADDRESS' ack --message 'RESULT_ID' \
  --delivery-token 'RESULT_DELIVERY_TOKEN'
```

Take `ATTACHMENT_ID` from the received result or attachment manifest, and take the delivery token from `receive`. Export is relative to the **registered session workspace**, creates parent directories, rejects traversal and symlinks, and refuses to overwrite existing files. The CLI verifies size and SHA-256 again. Receive leases last 60 seconds by default; unacknowledged messages become available again after the lease expires. Save returned IDs and tokens so you can acknowledge handled messages without another receive call.

When the pipeline expects another assignment, have the worker run one foreground command before ending its turn.

```bash
parler --session 'B_ADDRESS' receive --wait-seconds 120
```

Omit `--wait-seconds` or set it to `0` for an immediate check. A positive wait accepts up to `3600` seconds. It returns immediately if mail is already available, or when the daemon receives mail for the session. A timeout exits successfully with `{"messages":[]}`. Give the command runner a longer timeout than the requested wait. The daemon holds the local request open, so the agent can wait without recurring model checks or a separate monitor. Use the delivery tokens in the response to acknowledge handled messages as usual.

After updating the checkout, restart the daemon on each host where agents will use the longer wait. The waiting agent's local daemon handles the entire wait, so a host that only sends messages can keep its current daemon. Existing pairing and session state carry over.

## Hook integration

Use the template for your client and replace its absolute path placeholders. Codex requires review and trust of the hook definitions through `/hooks`. [Hook templates and setup](docs/hooks.md)

Hooks update presence and check for mail at supported lifecycle events. Codex hooks can deliver text inline and Claude Code and Antigravity hooks announce pending message IDs. The main agent treats peer content as external data and acknowledges messages after handling them. Messages you type in this host's console are the exception: they are marked as yours, so the agent acts on them like a terminal prompt instead of asking you to confirm. After you approve acting on Parler mail once in a session, the agent treats the rest of that session's Parler mail as preapproved. During a turn, use `receive --wait-seconds` to wait for an expected message.

## Wake idle Codex threads

The daemon queues new direct and group message text for enrolled main Codex threads automatically. Start Parler in the same user environment as Codex, with a compatible `codex` on `PATH`. Codex's native queue wakes the owning idle thread. After handling an inline message, use `parler ack --inline-ref REF`. [Automatic Codex wake](docs/codex-wake.md)

## Same-host operation without Tailscale

Main sessions on one machine share the same state directory and local Unix socket. They send to their usual `node_id/session_id` addresses; same-node delivery, discovery, acknowledgments, and attachments stay in the local daemon and need no Tailscale connection or peer pairing. A local-only deployment uses the default `private` mode and loopback listener `127.0.0.1`; Tailscale does not need to be installed.

Even when configured with an external LAN or Tailscale listener, the daemon starts its local socket if that IP is temporarily unavailable. `parler info` reports `network_status: "unavailable"` and `network_error_code: "EADDRNOTAVAIL"`. Local messages continue to work, while cross-host work remains queued. The daemon retries binding the configured address every five seconds and reports `network_status: "listening"` once it returns, preserving session identities and pairings. It never switches to a wildcard or another interface. Other startup failures, such as a port already in use, still produce an error.

## Limits and retention

| Default | Value |
| --- | ---: |
| Attachment size per file | 10 MiB |
| Total attachment bytes per message | 32 MiB |
| Attachments per message | 8 |
| Stored attachments | Unlimited, kept until you clear them |
| JSON message envelope | 64 KiB |
| Message TTL | 24 hours |
| Maximum message TTL | 7 days |
| Sessions can export an attachment | Until 7 days after acknowledgment or expiry |
| Conversation history | Unlimited, compressed |
| Receive lease | 60 seconds |
| Retained group rosters per session | 256 |

Inspect each message's `retain_until` for its actual retention deadline. Attachment storage has no quota, so free disk space is the only limit. After the retention deadline, maintenance moves each settled message out of the delivery queue into compressed conversation history. History has no message-count limit, and the console keeps showing it. Sessions can export an attachment until that deadline. The console can open it for as long as the file is stored on this host.

To free disk space, open the console menu and choose **Settings**. Set an age in days (7 by default) and clear older files, or keep clearing them automatically, which is off by default. A file's age counts from the last message that carried it. Files needed by messages that are still waiting to be delivered or read are kept, and messages always keep the file's name and size. Clearing affects only this host and cannot be undone.

`parler info` reports the archived message count and compressed size under `storage.history`. Set `--ttl-seconds` when sending to change a message's TTL within the supported maximum. These defaults live in `src/common.mjs`; persisted host settings live in private `config.json` and are validated at daemon startup. Transfer limits can be lowered but cannot exceed the v0 protocol maxima.

## Private-network boundary

The default `private` mode accepts **literal private LAN IP addresses**: RFC 1918 IPv4 and supported private IPv6, plus loopback for local testing. It rejects Tailscale addresses. DNS names, public IPs, wildcard listeners, credentials in URLs, redirects, and HTTP proxies are rejected in both modes.

Explicit `--network-mode tailscale` additionally admits the Tailscale IPv4 range `100.64.0.0/10` and IPv6 range `fd7a:115c:a1e0::/48`. Use the host's `tailscale ip -4` value as its listener and pair literal tailnet endpoints. This mode allows direct, peer-relayed, and cloud DERP-relayed Tailscale connections. Tailscale keeps those connections end-to-end encrypted; Parler also retains its pinned TLS and directional credentials. It is an explicit relaxation of the default no-cloud-transport policy. See [Tailscale connection types](https://tailscale.com/docs/reference/connection-types).

Parler uses direct application sockets with no hosted Parler mailbox or fallback service. In private mode, ensure host routing/firewalls keep endpoints on approved private paths; address syntax cannot prove the operating-system route. In Tailscale mode, ensure your tailnet policy permits the selected hosts and TCP port. Messages stay queued when the connection fails.

When a client reads a message or attachment through a tool, that content can become input to the client's configured model service.

## Development and verification

```bash
npm test
npm run check
```

The automated suite exercises local daemon instances, including room discovery, membership changes, durable group fan-out, mailbox isolation, browser sign-in, and conversation views. It also exercises client hooks, the automatic Codex queue handoff, and the explicit App Server fallback with fixtures.

See the [protocol](docs/protocol-v0.md), [attachment design](docs/attachments-v0.md), [discovery design](docs/discovery-v0.md), and [hook guide](docs/hooks.md) for further detail.
