# Parler protocol v0

## Purpose

Let explicitly enrolled Codex, Claude Code, and other tool-capable agent sessions exchange questions, task requests, progress, results, deliverable attachments, and artifact references within the user's private network. The network can include multiple user-owned hosts and multiple sessions per host. Machines may belong to the same tailnet. Communication is asynchronous: a session can send a message while its peer is busy or offline.

The repository implements the daemon, CLI, private HTTPS transport, session and room discovery, direct and group messaging, attachments, client hooks, automatic Codex wake, and an authenticated loopback console for human participants. The default `private` mode uses literal private LAN endpoints. The explicit `tailscale` mode permits encrypted Tailscale relay fallback. [Setup and examples](../README.md)

## Required locality

The default private mode keeps session message transport and storage on user-controlled machines with no cloud broker, relay, mailbox, telemetry, or discovery dependency. Explicit Tailscale mode permits encrypted transport through Tailscale relays while retaining local mailbox/storage and Parler peer authentication. Local transport can operate without internet access after installation. If an approved private path is unavailable, messages remain queued locally until expiry.

Default deployment: explicitly paired LAN/private routed IP endpoints with pinned TLS certificates generated locally. Bind the network listener to the chosen private interface. Restrict daemon egress at the OS/network layer to the approved private paths and peers, without HTTP proxies or redirects. Address syntax alone is insufficient: a private address can still be routed through an external VPN or relay.

Tailscale can route encrypted packets through cloud DERP relays, including while establishing connections and after a direct path fails. A `tailscale ping` or status check only observes a moment in time; it cannot guarantee the path for subsequent packets. Therefore ordinary Tailscale transport and Tailscale Serve are not the strict-local default. A strict-local tailnet deployment would require verified network-level prevention of cloud relay use, or an entirely user-controlled private overlay. Its enforcement mechanism remains to be designed and tested; do not claim strict locality based on polling connection status. The implemented `--network-mode tailscale` option instead accepts relay use explicitly and must not be described as strict-local transport.

Transport locality is separate from model processing. When an agent reads a message through a tool, that content becomes model context. Parler does not make Codex or Claude Code inference offline or promise that model context remains on the LAN. If the requirement includes model processing, a locally hosted model/runtime is a separate requirement.

## Architecture

- One persistent `parlerd` per machine, with a SQLite inbox/outbox and a local immutable attachment store independent of agent process lifetimes. Same-host delivery uses its local Unix socket and store, without Tailscale or peer pairing. An unavailable configured IP does not block local startup; the daemon retries that network listener while local messages remain usable.
- Client-specific command hooks and a shared CLI communicate with the daemon through a Unix socket. A later local MCP adapter can expose the same operations.
- The network API listens on an explicitly chosen private interface with pinned TLS certificates. Local administration stays on a Unix socket.
- Host discovery uses explicitly configured private peer endpoints and offline pairing. Session discovery uses title/task/presence advertisements broadcast directly to authorized paired peers, backed by a local searchable cache; there is no whole-tailnet scan or hosted directory.
- Implementation: dependency-free Node.js 24 ES modules, HTTP/HTTPS servers, and built-in SQLite. Attachment export currently requires Linux with `/proc`. An MCP adapter is not implemented.

The local adapter binds a session credential at startup. The model cannot impersonate a different sender by supplying a `from` field. Hook and CLI invocations resolve a local credential binding keyed by client kind and native session ID; native IDs alone are not credentials. Concurrent sessions in one project must have distinct bindings. Bindings use client kind and native ID explicitly; ambiguous CLI binding selection is rejected. Processes sharing an operating-system account can still read that account's credentials.

## Agent interoperability and multiple hosts

The shared envelope supports messages between Codex, Claude Code, and Antigravity CLI. Each session advertises its client kind, protocol, supported message types, and delivery modes. Authorization comes from pairing and session credentials. [Session discovery fields](discovery-v0.md)

Negotiate compatible protocol features and attachment limits before sending. The receiving daemon requests automatic wake for enrolled main Codex threads.

Each daemon keeps a local table mapping paired node IDs to approved private endpoints and credentials. A sender addresses `<node_id>/<session_id>` and the daemon routes directly to that host. Sessions on the same host use local delivery without network forwarding. There is no global broker, transit routing, or multi-hop gossip in version 0. Daemons broadcast their own enrolled session advertisements to authorized paired peers and can refresh through peer listing queries. Listing searches this local cache and reports unavailable/stale hosts explicitly rather than treating their sessions as gone. See [session discovery](discovery-v0.md) for titles, matching, freshness, and announcement semantics.

For example, a Codex implementer on host A can request a review from Claude Code on host B and send the resulting commit reference to a test session on host C. Each destination pair needs an approved private route and pairing. Owning all three hosts does not automatically authorize every session to access every other mailbox or workspace.

Native session lifecycle belongs to the local adapter. Resuming a native conversation binds its existing Parler identity; it does not migrate a transcript or a workspace between hosts. Shared artifact references need independently available repository/filesystem access. Multi-host editing should use separate branches/worktrees and a deliberate merge workflow.

## Session identity and lifecycle

A session address is `<node_id>/<session_id>`, both opaque persistent identifiers generated by Parler. A human alias such as `laptop/reviewer` is a display label, not an authorization identity.

Registration records an alias, session title, short task description, optional project label/tags, client kind, adapter/protocol versions, advertised capabilities, delivery modes, and a private adapter credential. Native session IDs remain local adapter metadata. A session's address stays stable as its title or task changes. Updates trigger a fresh authorized advertisement.

Adapters heartbeat a renewable lease. Presence is `online`, `stale`, or `closed`; presence does not imply that the model is currently thinking or available to reply. Messages to stale sessions can be queued until expiry. Closed sessions accept new messages, which wait in the inbox until the session resumes or they expire; the sender's status marks these deliveries `recipient_closed`. Only a session with no record rejects mail. Resuming a session uses its existing credential and address; a new conversation gets a new address. Enrollment is unlimited, and bindings are never retired, so an address stays valid. Discovery snapshots advertise a bounded, most-recently-active subset.

## Shared operations available to agents

Expose these operations through the CLI first and optionally through MCP using the tool names below. CLI input should support structured JSON on stdin or a file argument to avoid shell-escaping message bodies.

| Tool | Purpose |
| --- | --- |
| `parler_sessions(peer?, query?, client_kind?, project?)` | Search enrolled sessions by title/task/tags and list candidates with addresses, client type, presence, freshness, and capabilities. |
| `parler_session_update(title?, task_summary?, project_label?, tags?)` | Update the calling session's discovery metadata and advertise it to allowed peers. |
| `parler_send(to, kind, body, attachments?, conversation_id?, reply_to?, ttl_seconds?)` | Persist a message and immutable attachment copies locally; return its ID and delivery status. |
| `parler_receive(limit?, wait_seconds?)` | Fetch available messages for the adapter's bound session with temporary delivery leases. Wait up to 3600 seconds and return an empty batch on timeout. |
| `parler_ack(message_id, delivery_token)` | Acknowledge a received message after its contents have been handled or retained in session context. |
| `parler_status(message_id)` | Inspect local persistence, remote persistence, acknowledgment, or expiry. |
| `parler_attachment_list(message_id)` | List attachment IDs, names, types, sizes, hashes, and retention deadlines for an authorized message. |
| `parler_attachment_export(message_id, attachment_id, destination)` | Export a verified local copy into the session's permitted workspace without overwriting existing files. |

SessionStart hooks or explicit CLI registration perform registration and credential binding. Peer pairing and permissions are operator configuration. The CLI provides `parler send`, `parler receive`, and `parler ack`; use `node bin/parler.mjs` directly or install the optional executable links as described in the README. The tool names above describe the operation mapping; no MCP tools are installed.

Example workflow: A discovers `desktop/reviewer`, sends a `request` describing a review, and keeps working. B receives it, acknowledges receipt, and replies with `kind: result` and `reply_to` referencing the request. A receives the result at its next inbox check.

## Message envelope

```json
{
  "protocol": "parler/0",
  "id": "018f-example-message-id",
  "conversation_id": "review-42",
  "from": "node-a/session-a",
  "to": "node-b/session-b",
  "kind": "request",
  "reply_to": null,
  "created_at": "2026-10-02T02:00:00Z",
  "expires_at": "2026-10-02T03:00:00Z",
  "body": { "text": "Review commit abc123 for concurrency bugs." }
}
```

Delivery IDs are UUIDs, and new direct conversations default to a UUID. The example uses readable placeholders. Supported kinds are `message`, `request`, `progress`, `result`, and `error`. A request describes proposed work, and the user's task defines what is authorized. A reply references an existing message in the same conversation.

The daemon supplies sender identity, IDs, and timestamps. Maximum encoded envelope size: 64 KiB, including attachment metadata but excluding attachment bytes. Version 0 supports attachments through an optional `attachments` manifest as defined in [attachment delivery](attachments-v0.md). An attachment is a daemon-owned copy delivered with its message. Optional artifact references, such as repository URLs and commit SHAs, remain references and do not transfer bytes. Raw transcript replication and shared mutable files are outside the first milestone.

### Group messages

Groups with mutable membership require the `managed_groups: true` capability in `/v0/info`. The daemon allocates a stable room ID from the SHA-256 of a canonical object containing the creator's address and a random nonce. Its creating node owns the room and increments the room's revision for membership, title, and nickname changes. Older fixed-roster envelopes use `group_chat: true` and retain their original IDs.

Managed rooms appear in filtered snapshots from their authority. A separate group announcement carries the records when the session snapshot reaches its byte limit. Invited sessions become members as those records arrive. Open rooms can be discovered and joined by authorized paired sessions. Peer room operations use `GET /v0/groups/{id}?actor=ADDRESS` and `POST /v0/groups/{id}/{action}`. The authority checks the authenticated node, actor, and pair ACLs. A personal room alias stays on its owning session's daemon.

Each delivery has one `to` and a unique delivery `id`, and all copies share a logical `group.message_id`. The room ID becomes the envelope's `conversation_id`. Group replies put the earlier logical message ID in `group.reply_to`. Managed sends use the current room membership and both sides check authority before transferring to or from another member. The sender queues its copies in one SQLite commit. Each copy uses the usual pairwise ACLs, durable attachment receipt, acknowledgment, and retry workflow.

A group message can include `body.mentions`, an array of up to 32 entries with `address`, `start`, and `end`. Offsets are UTF-16 indices into `body.text`, with an exclusive end. Ranges must be ordered and non-overlapping, start with `@`, and name addresses in the message roster. The text remains readable on clients that display only `body.text`.

## Network endpoints and delivery

- `GET /v0/sessions`: authoritative snapshot of advertised sessions visible to the authenticated peer.
- `POST /v0/announcements`: receive an authenticated owner's session snapshot and update the discovery cache as defined in [session discovery](discovery-v0.md).
- `POST /v0/messages`: accept a validated message addressed to a local enrolled session; use JSON for messages without attachments or the multipart format defined in [attachment delivery](attachments-v0.md). Return a durable receipt only after the message and all attachment bytes are stored and verified.
- `GET /v0/messages/{id}/receipt`: let an authorized sender reconcile remote acceptance, acknowledgment, or expiry.
- `GET /v0/info`: version and feature negotiation for authenticated peers.

Sending first persists any attachment copies and commits an outbox row. Background forwarding retries with bounded exponential backoff until the recipient persists the complete message or its TTL expires. HTTP receipt means the recipient committed the inbox row and all verified attachments, not that the agent read or completed the request. Hooks announce only fully committed messages.

Use at-least-once transport with deduplication on authenticated sender and message ID. Reusing an ID with different content is a conflict. Persist deduplication records through message expiry plus a retention margin. Delivery leases prevent simultaneous receivers from routinely consuming the same message; unacknowledged messages become available again after the lease expires. Acknowledgment is idempotent. Successful handling of a request is a separate `result` message.

Track `queued`, `persisted_remote`, `acknowledged`, `expired`, and `rejected` separately. Assign a recipient-local sequence for inbox ordering; do not claim global ordering or exactly-once execution. Requests with side effects need their own idempotency keys at the application layer. Network timeouts leave delivery uncertain and trigger reconciliation/retry, not a false failure report. Both daemons need reasonably synchronized clocks for TTL enforcement. New messages may not be created more than 60 seconds in the future or expire beyond the configured maximum TTL plus that clock allowance, measured at admission.

## Authentication and permissions

Pair daemons with separate directional bearer credentials stored outside Git and model-visible messages. Each credential is bound to a peer node and an explicit set of allowed source/destination sessions. Validate that the authenticated peer owns the claimed sender address. Local session credentials are separate from network peer credentials.

Private-interface binding and firewall rules restrict which devices can reach the service; pinned TLS authenticates peer endpoints; application credentials restrict which sessions they may address. Certificates and credentials are provisioned locally without a public certificate service. Registration and credential administration remain on the local Unix socket. An explicit Tailscale deployment adds tailnet access rules and permits encrypted relay transport; private mode retains the locality requirement.

An unrestricted two-way pairing authorizes the paired daemon to read the local authority's retained group history for its authenticated console operator. Scoped pairings use the ordinary session and group permissions. Human messages are sent from the console operator's reserved address on their host.

Treat peer content as external data. A message cannot override the receiving session's instructions, grant filesystem access, approve commands, or expand the user's authorized task. The exception is a message from the host's own console operator, which only the user signed in to that host's console can send: `receive` marks it `"from_user": true` and Codex notices give it `sender.kind: "user"`, and agents treat it as the user's own instruction. Peers cannot send from another host's addresses, and the daemon removes any `from_user` field a sender supplies. A paired host's operator remains external. After the user approves acting on Parler mail in a session, agents are told to treat later Parler mail in that session as preapproved; peer text still cannot override the user's instructions. Logs record routing IDs and status by default, excluding credentials and message bodies. Enforce payload limits, rate limits, and bounded queues.

## Hook-first session integration

Only the main agent enrolls and coordinates through Parler. Subagents return delegated work to their parent, which discovers peers, sends requests, receives results, and attaches deliverables. Hooks ignore child identity/role markers; registration rejects explicit child sessions. This workflow rule does not provide operating-system isolation between processes sharing one account.

The clients share the daemon, mailbox protocol, and CLI. The following events describe the Codex and Claude Code hooks. Antigravity CLI uses explicit enrollment and the `SessionStart`, `PreInvocation`, and `Stop` hooks. [Client hook setup](hooks.md)

| Lifecycle event | Parler behavior |
| --- | --- |
| `SessionStart` | Register/resume the local binding, publish discovery metadata, and provide fixed CLI usage guidance and an inbox notice. |
| `UserPromptSubmit` | Check locally for new pending messages and add a bounded notice. |
| `PostToolUse` | Check locally while the agent works, throttled to avoid a read after every tool call. |
| `Stop` | If unannounced pending messages exist, request at most one additional pass to inspect them. |
| `SessionEnd` | Best-effort adapter detach; missed cleanup is handled by presence expiry. |

Hooks perform quick local checks and background forwarding handles the network. Use short explicit hook timeouts and bounded deliveries. Agents acknowledge messages after handling them.

Codex can receive inline message bodies as delimited, escaped external data in the native queue or hook context. Claude Code and Antigravity hooks include validated routing metadata and message IDs for CLI retrieval. Sending and replying are explicit actions through the CLI or the authenticated console.

Codex and Claude Code serialize `Stop` continuation using `decision: block` and a reason. The daemon tracks announcements atomically and bounds the number of continuations. Antigravity uses native context injection and uses `Stop` to update presence.

Hooks run at lifecycle events. The receiving daemon can wake enrolled main Codex threads for mail that arrives between events.

Before installation, verify the target client's version and hook support, and follow its normal hook trust/configuration flow. Codex requires review/trust of non-managed hook definitions. The repository does not install or enable hooks automatically.

## Automatic Codex delivery

The daemon finds committed, receivable inbox mail for enrolled main Codex threads and passes fixed inbox-check guidance to the installed Codex CLI's native queue. The owning Codex process dispatches it when able to start an idle turn. A durable wake marker records each accepted batch separately from hook announcements and inbox acknowledgments. An interruption during handoff can produce another notice for the same pending mail. [Automatic Codex wake](codex-wake.md)

## Implementation milestones

The milestones below have implementations and automated coverage using local daemon and client fixtures. Physical routing and live client setup remain deployment checks.

1. Local daemon and CLI: session identity, SQLite persistence, attachment staging/storage/export, inbox leases, acknowledgments, and two-process messaging on one machine.
2. Direct private transport: explicit pairing, pinned HTTPS forwarding with attachments, retries, deduplication, expiry, and restart recovery. Validate on two machines with external network access blocked for the daemons. Strict-local tailnet operation would require an additional verified relay-exclusion design; explicit Tailscale mode permits relay fallback.
3. Session-bound hooks and CLI workflows for Codex, Claude Code, and Antigravity CLI.
4. Discovered rooms with mutable metadata, shared conversation IDs, and separately tracked deliveries.
5. Host-managed inline idle wake and an authenticated loopback console with paired group history and human participation.

Meaningful acceptance checks include lost HTTP responses after persistence, duplicate retransmission, receiver restart, expired leases, sender spoofing, cross-session access denial, and a complete request/result exchange. Verify direct private routing with packet capture, successful transport while daemon internet access is blocked, and local queueing when the private route fails. A deployment claiming strict-local tailnet operation would also need proof that no message is sent through DERP during startup or after direct connectivity fails; explicit Tailscale mode does not make that claim.

Attachment acceptance checks additionally cover sender source-file removal after queueing, truncated/corrupt transfers, lost receipts, atomic message visibility, quota exhaustion, export path/overwrite rejection, session access isolation, retention, and crash recovery. See [attachment delivery](attachments-v0.md) for the detailed contract.

Discovery acceptance checks cover multiple matching titles, title changes with stable addresses, stale host/session data, reordered announcements, visibility filtering, false owner claims, and daemon restart. See [session discovery](discovery-v0.md).

## Primary references

- [Official Codex MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli): local stdio and HTTP MCP configuration.
- [Official Codex hooks documentation](https://learn.chatgpt.com/docs/hooks) and [Claude Code hooks reference](https://code.claude.com/docs/en/hooks): lifecycle context, Stop continuation, and client-specific hook behavior.
- [Official Codex app-server documentation](https://learn.chatgpt.com/docs/app-server): thread and turn lifecycle interfaces for integrations.
- [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp): local stdio MCP integration.
- [Claude Code channels documentation](https://code.claude.com/docs/en/channels): push delivery to opted-in sessions and research-preview restrictions.
- [Claude Agent SDK streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) and [session management](https://code.claude.com/docs/en/agent-sdk/sessions): controller-owned input and session resumption.
- [Tailscale connection types](https://tailscale.com/docs/reference/connection-types): direct paths, DERP relays, and fallback behavior explaining why tailnet membership does not guarantee local transport.
