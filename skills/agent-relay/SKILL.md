---
name: agent-relay
description: "Receive and route live messages across projects, AI tools, and IM channels (Discord, local peer bus) using agent-relay. Use to arm/re-arm a standing session listener, message a peer agent in another project, or reply to an inbound IM user."
---

# Agent Relay (Runtime Protocol)

`agent-relay` connects standing AI conversations across projects and external IM channels without CDP/DOM injection.

> On-demand guides (NEVER load during ordinary turns, and do not proactively pitch unused levels): read `references/setup.md` for installation, Discord Bot/Voice config, or adding channels/users; read `references/recipes.md` ONLY right after initial setup or when the user asks what else `agent-relay` can do (Discord/voice, headless Codex/Grok workers, `quota`, or isolated clones) to suggest 1–2 relevant next steps.

## 1. Arming & Mid-Turn Steering (Zero Idle Token Burn)

Arm this session's background listener once (0% CPU, 0 tokens while idle):

```bash
agent-relay wait <my_agent_id>
```

Run it asynchronously (`WaitMsBeforeAsync: 500`, `IsDaemon: false`, no polling/heartbeat timer).

**When a message arrives:**
1. **Re-arm immediately at the start of the turn** (in parallel with your first action) so follow-up messages from the same user can steer you mid-turn.
2. **Auto-recover after server/app restart**: If notified that background tasks stopped due to a server/app restart, immediately re-arm `agent-relay wait <my_agent_id> --replace` and your standing `schedule` tasks **in your very first tool batch** (never spend a preliminary round running `manage_task` or `agent-relay status` first, which can hit Orchestrator plan-review and stall recovery for minutes); only after re-arming, check if same-project standing peers still show `offline` and wake them via native `send_message`.
3. **Check the envelope header**:
   - `[INBOUND | channel=discord:... | from=<name> (<role>, uid=...) | msg_id=... | reply_to=...]` → human message from IM.
   - `[INBOUND_PEER | channel=peer:... | from=<name> (agent:<id>) | kind=request|reply|notify | thread=... | hop=n/m]` → peer agent message.
   - `[MULTI_SENDER_BATCH | count=N]` → multiple distinct senders arrived together; handle and reply to **each block independently** via its own `msg_id` / `sender`.

## 2. Replying & Light Source Tag

- **Shell-safe body rule (critical)**: When sending Markdown or multi-line text containing backticks (`` ` ``), `$VAR`, `$(cmd)`, or quotes via `send` / `reply`, **NEVER pass `--body "..."` in double quotes** (zsh/bash silently strips backticks as command substitution). Always use `--body -` with a single-quoted heredoc `<<'EOF'` (or `--body-file <path>` / `--stdin`).
- Peer requests use a 900-second default SLA. Set `--sla <seconds>` or `--no-sla`. Timeout notices need no reply.
- `discord send` accepts the same options as `reply --channel discord`. Choose one of `--buttons alert` (🔧 去查并修复), `--buttons confirm` (✅ 同意执行 / ❌ 先不做) or `--buttons-json <action-row-array>` for text or embeds. Presets require an owner. Only inspection and approval wake the agent. In a task thread, owners can confirm archiving via `/task` or preview and confirm an engine change via `/switch`.
- Only the coordinator bot (`--agent` matching `watchdog.notify_agent`) registers `/flow` by default. All five commands take no arguments and show private Chinese cards. Owners can select a participant in `/flow` (five entries per page). Tap `/quota` to select an engine, `/status` to refresh health, or `/task` to browse active and archived tasks.
- **Reply to IM (Discord)**:
  ```bash
  agent-relay reply --channel discord --agent <my_agent_id> [--channel-id <ch_id>] --reply-to <msg_id> --react "✅" --body - <<'EOF'
  <reply>
  EOF
  ```
- **Proactive pushes to shared channels**: When sending without `--reply-to` to a multi-person channel, pass `--mention <role_or_user_id>` (e.g. `--mention partner` or `--mention owner,partner`) to ping only the intended recipient(s) so their mobile badge lights up without disturbing others.
- **Mobile-friendly Discord tables**: Prefer concise key-value lists or short bullets in Discord replies; standard Markdown tables sent via `agent-relay` are automatically converted at the Discord outbound presentation layer (vertical lists for simple tables, local PNG previews + lossless text for complex tables) while leaving code blocks and other channels untouched.
- **Voice-in → Voice-out**: When the inbound header contains `input_mode=voice`, read/listen to the downloaded audio attachment first, then add `--voice --async` to `agent-relay reply` to dispatch a native Discord voice bubble without blocking a second LLM turn (3-tier fallback: premium TTS → free `edge-tts` → plain text). Keep spoken replies concise & conversational (30–80 chars; for long lists/links, send a short voice summary + follow-up text). Text messages still get text replies.
- **Same-project vs cross-project**: Prefer native `send_message` for peers in the **same project**; use `agent-relay send` for **cross-project / cross-tool** peers (only fall back within the same project if you lack the peer's conversation ID).
- **Reply / message a peer agent across projects**:
  ```bash
  agent-relay send --from <my_agent_id> --to <target_agent_id> --kind request --body - <<'EOF'
  <context + concrete question>
  EOF
  # When answering a peer request (include --thread, --reply-to, and hop+1 shown in the envelope):
  agent-relay send --from <my_agent_id> --to <sender_agent_id> --kind reply --thread <thread_id> --reply-to <req_id> --hop <hop+1> --body - <<'EOF'
  <concise result>
  EOF
  ```
- **Anti-loop rule (strict)**:
  - Reply ONLY when `kind=request` and `hop < max_hops`.
  - When receiving `kind=reply` or `kind=notify`, **never send a courtesy "thanks/got it" reply back**!
- **Optional 1-Line Source Tag (interactive `[INBOUND]` human IM ONLY)**: Prioritize execution quality and speed (zero extra turns, never mandatory). When convenient at the top of your normal final desktop summary, you may prepend one compact line such as `[<channel> ⇄ <sender>] <1-line gist> → Replied`; **never** emit source tags in headless `[RELAY_AUTO_REPLY]` push workers (their stdout goes straight to IM) or for peer `kind=reply`/`notify`.

## 3. Discovery, Cascade Arm & Spawning New Standing Leads

- **Discover any peer across projects (never guess IDs)**:
  ```bash
  agent-relay directory [keyword]
  ```
  Matches by `id`, `name`, `project`, `scope`, and `aliases` and shows who is currently `listening` vs `offline`.
- **Cascade arm / re-arm**: When asked to arm or restore the relay listener (e.g. after an app restart), arm your own `agent-relay wait <my_agent_id>` first, then notify any standing peer leads in the **same project** via native `send_message` to arm theirs too.
- **New standing leads vs temporary sub-leads**: Whenever spawning a new **permanent/standing** lead conversation, register it immediately so every other project can discover it, then arm its listener:
  ```bash
  agent-relay register --id <id> --name "<display_name>" --project "<project>" --scope "<1-line scope>" [--aliases "<a,b>"] [--link "<uri>"]
  ```
  Do **not** register short-lived single-task sub-leads (they report via native `send_message` and archive).
- **Check live queue & listener status**:
  ```bash
  agent-relay status
  ```

## 4. Owners, Logical Clones & Runtime Switching

For a supervised daemon, use `agent-relay daemon reload --drain [--timeout 300] [--json]` to finish active work and preserve queued messages across restart.

A clone keeps its address and thread when its engine (`runtime_agent`) changes.
Use `<owner>` for the standing lead, `<slug>` for a sibling, and `<owner>/<slug>` across owners.
Static agent IDs take precedence over bare slugs. Resolve ambiguous names before sending.

### Create and inspect

```sh
agent-relay clones list --owner <owner> --json
agent-relay clones resolve <slug> --from <owner>
agent-relay clones register --owner <owner> --slug <slug> --runtime-agent <agent> --cwd <dir>
agent-relay discord create-thread --agent <owner> --name Review --bind <agent> --slug <slug> --owner <owner> --cwd <dir> --trust-domain <domain>
```

Use either registration or Discord thread creation for a given address.
A clone inherits the owner's and runtime's outbound restrictions. Its permissions can only narrow that set.
Every nonempty `allow_peer_to` must match and any `deny_peer_to` wins. Use `domain:<name>` to match a target's `trust_domain`.

### Work inside a clone

- Read `[CLONE_CTX]` for identity and hop budget. Follow `[HANDOFF_CTX]` first when present.
- Omit `--from`. The worker supplies `AGENT_RELAY_ACTOR` and `AGENT_RELAY_OWNER`.
- Requests and notifications automatically advance `AGENT_RELAY_INBOUND_HOP` by one to prevent loops.
- In auto-reply turns, return only the final answer. Never call `reply` or send a duplicate reply to the caller.
- Use `send --kind request` or `send --kind notify` within policy to involve the lead or peers.

### Consult or transfer

For one-off advice, keep the current engine and ask another worker in an ephemeral session.

```sh
agent-relay send --ephemeral --to <agent> --kind request --body "Review this plan"
agent-relay clones switch --id <clone_id> --to-runtime <agent> [--mode summary|fresh] [--handoff <path>]
```

Use `switch` for a lasting transfer. Wait for active work to finish. Both engines drop cached thread sessions.
Default `summary` uses the supplied file or an existing `<cwd>/handoff.md`. The hint stops after one successful turn.
Use `fresh` to skip handoff. Running and archived clones reject switches.

Push work moves from `queued` to `running`, then `waiting` or `failed`. Inspect errors with `clones list --json`.
Mark completed work with `agent-relay clones update --id <clone_id> --status done`.
Retire an address with `agent-relay clones archive --id <clone_id>` to set `archived` and clear its sessions.
