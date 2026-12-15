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
2. **Auto-recover after server/app restart**: If notified that background tasks stopped due to a server/app restart, immediately re-arm `agent-relay wait <my_agent_id>` first; if same-project standing peers still show `offline` in `agent-relay status`, wake them via native `send_message`.
3. **Check the envelope header**:
   - `[INBOUND | channel=discord:... | from=<name> (<role>, uid=...) | msg_id=... | reply_to=...]` → human message from IM.
   - `[INBOUND_PEER | channel=peer:... | from=<name> (agent:<id>) | kind=request|reply|notify | thread=... | hop=n/m]` → peer agent message.
   - `[MULTI_SENDER_BATCH | count=N]` → multiple distinct senders arrived together; handle and reply to **each block independently** via its own `msg_id` / `sender`.

## 2. Replying & Main-Chat Mirroring

- **Shell-safe body rule (critical)**: When sending Markdown or multi-line text containing backticks (`` ` ``), `$VAR`, `$(cmd)`, or quotes via `send` / `reply`, **NEVER pass `--body "..."` in double quotes** (zsh/bash silently strips backticks as command substitution). Always use `--body -` with a single-quoted heredoc `<<'EOF'` (or `--body-file <path>` / `--stdin`).
- **Reply to IM (Discord)**:
  ```bash
  agent-relay reply --channel discord --agent <my_agent_id> [--channel-id <ch_id>] --reply-to <msg_id> --react "✅" --body - <<'EOF'
  <reply>
  EOF
  ```
- **Proactive pushes to shared channels**: When sending without `--reply-to` to a multi-person channel, pass `--mention <role_or_user_id>` (e.g. `--mention partner` or `--mention owner,partner`) to ping only the intended recipient(s) so their mobile badge lights up without disturbing others.
- **Voice-in → Voice-out**: When the inbound header contains `input_mode=voice`, read/listen to the downloaded audio attachment first, then add `--voice --async` to `agent-relay reply` to dispatch a native Discord voice bubble without blocking a second LLM turn (3-tier fallback: premium TTS → free `edge-tts` → plain text). Keep spoken replies concise & conversational (30–80 chars; for long lists/links, send a short voice summary + follow-up text). Text messages still get text replies.
- **Same-project vs cross-project**: Prefer native `send_message` for peers in the **same project**; use `agent-relay send` for **cross-project / cross-tool** peers (only fall back within the same project if you lack the peer's conversation ID).
- **Reply / message a peer agent across projects**:
  ```bash
  agent-relay send --from <my_agent_id> --to <target_agent_id> --kind request --body - <<'EOF'
  <context + concrete question>
  EOF
  # When answering a peer request (use the thread & hop+1 shown in the envelope):
  agent-relay send --from <my_agent_id> --to <sender_agent_id> --kind reply --thread <thread_id> --hop <hop+1> --body - <<'EOF'
  <concise result>
  EOF
  ```
- **Anti-loop rule (strict)**:
  - Reply ONLY when `kind=request` and `hop < max_hops`.
  - When receiving `kind=reply` or `kind=notify`, **never send a courtesy "thanks/got it" reply back**!
- **2-Phase Main-Chat Mirror (standing `wait-queue` human `[INBOUND]` ONLY)**:
  Applies strictly to interactive desktop sessions receiving `[INBOUND]` human IM messages. **NEVER** emit `📥`/`📤` tags in headless `[RELAY_AUTO_REPLY]` push workers (their stdout goes straight to IM) or for peer `kind=reply`/`notify`. Match labels to the conversation's language (e.g., `已收到` / `听取要点` / `已回复` for Chinese):
  1. **On wake (emit 1 line in the SAME first turn alongside re-arming `agent-relay wait` + your first work/audio tool, 0 extra turns)**:
     - Text: `> 📥 **Received** [<channel>｜<sender>]: <text (truncate >80 chars with …)>`
     - Voice (`input_mode=voice`): `> 📥 **Received** [<channel>｜<sender>｜🎤 <Ns>] (voice downloaded, listening & processing…)`
     - Multi-sender (`[MULTI_SENDER_BATCH]`): `> 📥 **Received N messages** (<sender1>, <sender2>)`
  2. **After `agent-relay reply` succeeds**:
     - Text: `📤 **Replied**: <exact reply>` (label each `📤 **Replied [<sender>]**` for batches; do not repeat original input).
     - Voice: `🎤 **Heard**: <1-sentence gist>` + `📤 **Replied (voice)**: <spoken text>` (append `+ text details` if companion text was sent).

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
