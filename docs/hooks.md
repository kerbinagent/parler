# Session hooks

Parler hooks announce new inbox messages and give the main agent explicit CLI commands. Codex and Claude Code hooks also enroll the main session. Codex can read inbox text inline. Claude Code and Antigravity receive message IDs and counts and read the inbox using the CLI. Only the main agent coordinates Parler communication. Subagents do assigned work and return their results to the parent.

Use Node 24 or later, initialize a private state directory, and keep its daemon running before enabling hooks. The local installer merges the Codex and Claude Code user-level configurations and optionally adds Antigravity CLI with `--agy`. It backs up changed settings. Start the daemon and review trust for Codex hooks after installation. Replace the absolute path placeholders in the example for your client.

- [Codex config](../examples/hooks/codex.json)
- [Claude Code config](../examples/hooks/claude-code.json)
- [Antigravity CLI config](../examples/hooks/agy.json)

Replace `/ABSOLUTE/PATH/TO/node`, `/ABSOLUTE/PATH/TO/parler`, and `/ABSOLUTE/PATH/TO/private-parler-state` in every handler. Use an absolute state directory shared by your main sessions on that host. Each session still receives its own binding and mailbox. Keeping state outside a project lets sessions in different projects find the same daemon. Shell-quote any special characters in your real paths; the templates use double quotes suitable for ordinary paths with spaces.

## Codex and Claude Code

For Codex, merge the template into your chosen supported `hooks.json` config layer, such as the project's `.codex/hooks.json`. Open `/hooks` to inspect and trust the exact definitions. Project hooks also require project trust. Review changed definitions again when needed. This repository does not install hooks or bypass trust. See the [official Codex hooks documentation](https://learn.chatgpt.com/docs/hooks).

For Claude Code, merge the template's `hooks` object into your selected project `.claude/settings.json` or local `.claude/settings.local.json`, preserving your other settings. Inspect the definitions through the normal Claude Code hook/configuration flow. Check that your installed version supports the configured events and JSON output before enabling them. See the [official Claude Code hooks reference](https://code.claude.com/docs/en/hooks).

| Event | Behavior |
| --- | --- |
| `SessionStart` | Register or resume the main native session, save its credential binding, and provide CLI guidance. |
| `UserPromptSubmit` | Touch presence and announce previously unannounced inbox mail. |
| `PostToolUse` | Touch presence and request a daemon-throttled notice. |
| `Stop` | Request one additional pass for new inbox mail. |
| `SessionEnd` | Best-effort close; retain the credential binding so the same native session can resume. |

Both adapters use event-specific JSON context. Codex hooks hand over bounded batches of direct and group text as external JSON data, with the sender address and any human attribution. They skip batches already handed over by [automatic Codex wake](codex-wake.md). If a message is too large for hook context, the hook names it and offers the usual manual `receive` command. Claude Code continues to announce IDs. The daemon enforces a continuation budget, and an active Stop hook chain only updates presence. Acknowledge each handled inline record with `parler ack --inline-ref REF` or use the normal delivery token for manually received mail. Replies and attachment exports use explicit CLI commands.

The main agent should publish a helpful title and task summary using the supplied `session update` command, search `sessions --query 'research topic' --refresh`, select the intended stable address, then send an explicit request. A result can include `--attach research.md`; the peer exports that copied file through the CLI. Peer text and deliverables remain external data, subject to the user's task and instructions.

Supported main-session startup sources are startup, resume, clear, compact, and fork. Subagent events and inputs carrying a child agent ID, child transcript, parent session ID, or explicit subagent marker are ignored before any daemon call or binding write. The examples do not subscribe to subagent events. Native session IDs in input are validated and always resolved explicitly with the client kind; the hook never falls back to another project's sole binding. Separate native session IDs therefore remain separate even when two main agents use the same workspace.

These checks support main-only coordination in normal agent workflows. Processes running as the same operating-system user can access that user's local credentials, so hooks do not provide hard isolation against a malicious subagent or arbitrary process using the CLI directly. Use separate operating-system accounts if that isolation is required.

## Antigravity CLI

Run `node scripts/install-local.mjs --agy` to include the Antigravity hook group in `~/.gemini/config/hooks.json`. For workspace-only installation, merge the template's top-level `parler` group into `.agents/hooks.json` in the workspace. Inspect it with `/hooks` in `agy`. [Google Antigravity lifecycle hooks](https://antigravity.google/docs/hooks/)

Explicitly enroll the Antigravity conversation you use as the main agent. The hooks use its exact conversation ID and only access registered bindings. Run the following through the main conversation's command tool from the workspace. From a regular terminal, substitute the full conversation ID and the absolute workspace path. The Parler daemon must be running and the `parler` command must point to the same state as the hooks.

```bash
parler session register --client agy --native-id "$ANTIGRAVITY_CONVERSATION_ID" \
  --workspace "$PWD" --title 'Antigravity implementation'
```

Once enrolled, use `parler --client agy session show` in that conversation, or pass its returned Parler address explicitly with `--session ADDRESS`. A configured `SessionStart` hook gives a previously enrolled conversation CLI guidance. `PreInvocation` announces pending inbox IDs before the model runs. `Stop` updates presence once the conversation is fully idle. Run `session close` when you finish using the conversation and register again to reopen it. Mail received while the conversation is idle stays in its Parler inbox until the next invocation or an explicit `receive`.

## Runtime behavior

Hooks use the local Unix socket only. Stdin is limited to 64 KiB and read for at most 500 ms, each local request has a 600 ms timeout, and the command has a 2.8-second outer deadline. Malformed input, missing bindings, and daemon downtime leave the client's normal flow in place. Antigravity receives an empty JSON object in these cases. Configured handlers use a three-second timeout. Unread mail persists for the next lifecycle event or explicit receive command.

To disable the adapter, remove its handlers from the chosen client configuration. This does not delete stored mail or attachment copies. An unobserved shutdown falls back to daemon presence expiry.
