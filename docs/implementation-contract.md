# Initial module contracts

Implementation uses dependency-free ESM on Node 24+, `node:sqlite`, local Unix-socket HTTP, and private HTTPS. Secrets/state live under the selected state directory (0700); socket and credential files are 0600. Public HTTP JSON uses snake_case. Module functions use the signatures below. Errors use `AppError(code, message, status, retryable)` from `src/common.mjs`.

## Storage (`src/store.mjs`)

Export `Store`, constructed with `{ stateDir, nodeId, limits = LIMITS, now = () => Date.now() }`. It owns `stateDir/store.sqlite`, `stateDir/blobs`, and `stateDir/staging`. Methods are synchronous unless explicitly stated otherwise. Agents receive UUID session IDs. The host's authenticated browser operator uses the reserved `console-operator` ID. Public session records have `address`, `session_id`, `client_kind`, title/task/project/tags, presence/activity/timestamps/capabilities. `token`, `native_id`, and `workspace` are local only.

- `registerSession({client_kind,native_id,workspace, ...sessionPatch})` returns a local record including `token`; native-kind/id registration is idempotent.
- `authenticateSession(token)` returns its local record or throws 401.
- `getSession(sessionId)`, `updateSession(sessionId, patch)`, `touchSession(sessionId,event)`, `closeSession(sessionId)`.
- `listLocalSessions(peerId?)` returns public records, respecting `visible_peers` when peerId is given.
- `createSnapshot(peerId)` returns `{node_id,revision,published_at,sessions}` with persisted monotonically increasing revision.
- `applySnapshot(peerId,snapshot)` validates owner/records/revision and persists cache; returns `{applied:boolean}`.
- `listSessions({query?,peer?,client_kind?,project?,limit?})` returns `{sessions, truncated}` with freshness and match metadata.
- `Groups` in `src/groups.mjs` owns the managed room directory, authority records, and personal aliases. The Store's legacy roster methods preserve fixed-roster groups from earlier versions.
- `reserveBytes(sessionId,totalBytes,physicalBytes=totalBytes,copies=1)` records a transfer in progress and returns a reservation ID. There is no storage quota. Logical bytes count each delivery copy. Use `releaseReservation(id)` to release it.
- `putMessage({direction,envelope,stagedAttachments=[],reservationId})` durably promotes private staging paths and commits metadata; returns `{id,status,attachment_ids,...}`. Direction is `outbox` or `inbox`. Ownership is sender/recipient respectively. Incoming duplicates are idempotent on sender+id and conflicting envelopes throw 409. Each staged attachment is its manifest descriptor plus `path` within store staging. Only receive-ready messages are committed.
- `putMessages({direction:'outbox',envelopes,stagedAttachments,reservationId})` commits one group send's outbox rows together using the shared manifest and staged bytes.
- `receive(sessionId,{limit=20,leaseSeconds=60})` returns `{messages:[{...envelope,delivery_token,retain_until}],...}`.
- `ack(sessionId,messageId,deliveryToken)` returns receipt; valid acknowledgments are idempotent.
- `messageStatus(sessionId,messageId)` returns local message or group send status and attachment metadata. Group send status includes each member's delivery status.
- `getReceipt(peerId,messageId)` returns inbox receipt only for messages sent by that peer.
- `attachment(sessionId,messageId,attachmentId)` returns authorized descriptor plus daemon-local blob `path`, integrity checked. No filesystem paths go in normal network JSON.
- `pendingNotice(sessionId,{event,stop_hook_active=false,inline=false})` announces pending mail. A Codex hook can request bounded inline text and acknowledgment references. ID-only notices return `{message_ids,attachment_count}`. The daemon throttles PostToolUse notifications and allows one Stop continuation per active hook chain.
- `listCodexWakeSessions()` finds open main Codex sessions with receivable inbox mail awaiting inline delivery. `claimCodexNotice` excludes concurrent hook delivery of that batch. `completeCodexNotice` records successful queueing and releases the claim. `ackInline` acknowledges mail by reference within the authenticated session.
- `dueOutbox(limit=20)` returns complete envelopes with `attempts`, `next_attempt_at`, and `status`; queued/retry and persisted_remote records needing receipt reconciliation are included.
- `setDeliveryResult(messageId,{status,error?,retryAt?})` updates own outbox, including attempts/backoff and acknowledgment retention.
- `attachmentUsage(days)`, `clearAttachments(days)`, and `setAutoClearDays(days|null)` report and clear stored files by age. Files that pending mail needs are kept.
- `maintenance()` expires messages, expires delivery leases, cleans stale staging and unlisted blobs, and applies automatic attachment clearing at most hourly. `close()` closes DB.

## Transport (`src/transport.mjs`)

- `readJson(stream, maxBytes)` returns parsed object, enforcing streaming byte limit.
- `readMultipart(stream, contentType, {stagingDir,limits,reserve})` streams envelope first then binary `attachment:<id>` parts, returning `{envelope, stagedAttachments, reservationId}`. `reserve(envelope)` called after validated manifest and before attachment bodies. Enforce envelope/header/part/count/hash/size limits; delete owned staging paths on any error. `reserve` may return a reservation ID; daemon releases reservations on error.
- `multipartBody(envelope, attachments)` returns `{contentType,body}` where body is an async iterable of bounded chunks. Attachments are manifest descriptors plus file `path`.
- `requestPeer(peer,{method='GET',path,body?,contentType?,nodeId,timeoutMs=10000,maxResponseBytes=LIMITS.snapshotBytes})` returns parsed JSON or throws AppError with status/retryability. Peer is `{node_id,endpoint,certificate,token}`. Reject non-private endpoints and redirects; verify exact pinned TLS certificate before writing request body; no proxies. Body may be object or async iterable. Authentication headers `Authorization: Bearer TOKEN`, `X-Parler-Node: NODEID`. Request path fixed by daemon. Never log secrets/body.

## Local daemon routes

Unix socket at `stateDir/daemon.sock`. CLI reads `stateDir/admin.token` for admin calls and `stateDir/bindings/*.json` for a bound session token. All body responses JSON, errors `{error:{code,message,retryable}}` with appropriate status.

Admin token routes:
- `GET /local/info`: public node info `{node_id,label,endpoint,certificate,limits,version}`.
- `POST /local/ui/token` returns the reusable sign-in code for the console, its loopback `url`, and its `tailnet_url` when served on Tailscale. `POST /local/ui/token/rotate` replaces the code and revokes existing browser sessions.
- `POST /local/sessions/register`: native registration input; returns local session including token/workspace.
- `POST /local/peers/export`: `{for_node_id}` returns private invitation `{node_id,label,endpoint,certificate,for_node_id,token}`. Save to file 0600, do not print token.
- `POST /local/peers/import`: invitation object; returns public peer info without token.
- `GET /local/peers`: configured public peers.

Session Bearer token routes:
- `GET /local/session`: current local session.
- `PATCH /local/session`: title/task/project/tags patch.
- `POST /local/session/touch`: `{event}`; observe lifecycle.
- `POST /local/session/close`.
- `GET /local/sessions?query=&client_kind=&project=&peer=&refresh=1`: search/refresh discovery.
- `GET /local/groups` lists joined or discoverable rooms and takes `query` and `refresh`. `POST /local/groups` allocates a managed room from `{title,members,open}`. `GET /local/groups/resolve?name=SELECTOR` resolves a title, private alias, or ID. `POST /local/groups/actions` accepts `group`, `action`, and action-specific fields. `DELETE /local/groups/:id` forgets a legacy roster.
- `POST /local/messages` accepts JSON or multipart with `to` for one recipient or `group_id` for a group selector, plus `kind`, `body: {text}`, and optional `attachments`, `reply_to`, `conversation_id`, and `ttl_seconds`. The daemon supplies sender, IDs, and timestamps. A group send returns the logical message ID and a `deliveries` array.
- `GET /local/messages?limit=&wait_seconds=` leases available inbox messages. An optional wait of up to 3600 seconds ends when mail is available or the deadline is reached. A timeout with no available mail returns `{"messages":[]}`.
- `GET /local/messages/:id`: status.
- `POST /local/messages/:id/ack`: `{delivery_token}`.
- `GET /local/messages/:id/attachments`: authorized manifest/retention.
- `GET /local/messages/:id/attachments/:attachmentId`: verified raw bytes (export via CLI).
- `POST /local/notices`: `{event,stop_hook_active,inline}` supplies either IDs and a count or bounded Codex inbox content.
- `POST /local/messages/inline-ack`: `{inline_ref}` acknowledges an inline Codex delivery.
- `GET /local/notices/codex`, `POST /local/notices/codex/claim`, and `POST /local/notices/codex/complete` serve the explicit socket watcher when automatic wake is disabled. Older watchers can use `GET /local/notices` and `POST /local/notices/wake` for ID-only notices.

## CLI (`src/cli.mjs`, `src/local-client.mjs`, `bin/parler.mjs`)

Root options `--state` (or PARLER_STATE, default `.parler`), `--session`, `--client`, `--format json` may appear before/after subcommand. `--session` accepts address or native ID; session bindings under `stateDir/bindings` store 0600 JSON records. Resolve explicit binding, PARLER_SESSION, CODEX_THREAD_ID for Codex, CLAUDE_SESSION_ID for Claude Code, ANTIGRAVITY_CONVERSATION_ID for Antigravity CLI, or exactly one binding. Reject ambiguity. Never print tokens. CLI copies sender file bytes through multipart local API, not daemon-side arbitrary path opening. Full envelope input can be `--json FILE` or JSON stdin; `--text` convenience supports UTF-8 text. Attachment export uses session workspace as allowed root, rejects traversal/symlink/overwrite, and writes exclusively with current process permissions.

Run `parler --help` for command syntax. `parler ui` displays the reusable console sign-in link on an interactive terminal. `parler ui --link` explicitly writes it to stdout. With `--tailscale`, both show the tailnet link instead, and the terminal display adds a QR code. Codex idle wake runs in the daemon by default. [Automatic Codex wake](codex-wake.md)

## Loopback console

The browser server binds `127.0.0.1` on an OS-assigned port. `parler daemon --tailscale [--ui-port PORT]` adds a second listener on the configured Tailscale IPv4 `listen` address, port 7744 by default. It requires `network_mode: "tailscale"` and a `listen` address in 100.64.0.0/10, and it never binds a wildcard address. Each listener accepts only its own `Host` values: the loopback listener `127.0.0.1:PORT`, the tailnet listener the Tailscale IP and, when `tailscale status --json` reports them for that IP, the MagicDNS name and its short form. The expected `Origin` is `http://` plus the request's accepted `Host`. Both listeners share one sign-in code and one set of browser sessions. `/local/info` adds `ui_tailnet_url` and `/local/ui/token` adds `tailnet_url` while the tailnet listener runs. `POST /api/login` exchanges the daemon's reusable sign-in code for an origin-scoped browser session. `GET /api/overview` shows known sessions and conversations, and `GET /api/conversations/:id` pages through queued and archived messages with an opaque `before` cursor. API reads leave mailbox leases and acknowledgments untouched. Authenticated, same-origin `POST /api/groups/join` accepts `{group_id}`. `POST /api/groups/remove` accepts `{group_id,member,new_owner?}` and returns the updated `members` and `owner`; it works for rooms hosted locally, or by a paired authority with an unrestricted two-way pairing, where the operator's request goes to `POST /v0/groups/:id/remove`. Overview group entries carry the current `owner` and `can_remove`. Removing the current owner requires `new_owner`, another current member. A managed room's `owner` field stays the creator, which fixes its ID and authority host; an optional `admin` field records the current owner once ownership moves. `POST /api/messages` accepts `{to,text}` or `{group_id,text,mentions?}`. The daemon assigns the operator as sender and uses normal delivery and membership checks. A local operator can join any managed room hosted by that daemon.

For unrestricted two-way pairings, `GET /v0/console/groups` lists the paired authority's managed rooms and `GET /v0/console/groups/:id` reads a page of its group history. A member host also serves its copies of rooms hosted by the requesting daemon: the directory adds `member_rooms` (`{id,last_message,message_count}` for those rooms), and `GET /v0/console/groups/:id` serves those rooms to their authority only. The console combines the authority's page, each member host's page for rooms it hosts, and local copies by sender and logical message ID. A page lists `unavailable_hosts` when a source could not be read. Overview group entries carry `ended_members`: roster members on this host whose session record no longer exists. Inbound and same-host delivery to a missing session fails with `SESSION_CLOSED` (410); a closed session's inbox still accepts mail. For group messages sent from this host, a conversation page adds `deliveries` (`{to,status}` per recipient). Archived messages keep only the recipients whose copy was rejected or expired. The endpoints serve group history to paired daemons over the authenticated private transport.

CLI/init invokes root `initState({stateDir,label,listen,port})` from config.mjs. `daemon` invokes `startDaemon({stateDir,workerIntervalMs})` from daemon.mjs. startDaemon returns `{close,networkAddress,socketPath}` and keeps services alive. Main daemon wrapper handles signals.

## Hooks (`src/hooks.mjs`, `bin/parler-hook.mjs`)

Read one bounded JSON object from stdin. Specify `--client codex|claude-code|agy` and use `--state` or `PARLER_STATE` to select the daemon. `SessionStart` registers and saves a binding for Codex and Claude Code. Antigravity hooks require an existing `agy` binding for the input `conversationId` and take their event name through `--event`. Guidance includes validated message IDs, attachment counts, and concrete CLI state/session flags. Codex and Claude Code can request a bounded Stop continuation. Antigravity updates presence when it stops. [Client hook contracts and templates](hooks.md)
