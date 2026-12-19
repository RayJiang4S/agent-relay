# agent-relay

**Zero-dependency, zero-CDP live-session relay bus** connecting **standing AI agent conversations across projects** (`local-peer` bus, works out of the box with **zero daemon and zero IM setup**) and optional external IM channels (Discord, with extensible adapters for Telegram, Slack, etc.).

Discord replies carry up to 4,000 Unicode characters of quoted text, embed titles and descriptions, and filenames. When a Discord thread clone delegates a tracked request, the daemon posts the clone’s completed review back to that thread. Notifications and unrelated peer requests stay off Discord.

## Why `agent-relay`?

Most existing bridges either:
- Spawn isolated headless CLI sessions (disconnected from your long-lived desktop GUI conversations, skills, and OAuth plugins), **or**
- Inject into Electron via Chrome DevTools Protocol (CDP) / DOM clicking (fragile across app updates and risky).

`agent-relay` takes a cleaner path:
1. **Zero CDP / Zero DOM Hacking**: Wakes your *existing* standing Antigravity Desktop conversations through native background-task completion notifications (`0% CPU`, `0 tokens` while idle).
2. **Instant Cross-Project Peer Bus**: Let standing conversations across **different projects** discover and talk to each other directly over localhost (`agent-relay register` / `directory` / `send` ↔ `wait`) with built-in anti-loop protection (`max_hops`). **No daemon, no bot token, and no IM server required.**
3. **Zero External Dependencies**: Pure Node.js `>= 22` ESM using built-in `WebSocket` and `fetch`.
4. **Production Ergonomics Built In (for optional Discord & Voice)**:
   - Compact 1-line OpenClaw/Hermes-style identity & channel envelope (`from`, `role`, `channel`, `msg_id`, `soft_hint`).
   - Per-sender debounce merging (rapid photo + caption merges into 1 turn; concurrent messages from different people stay strictly separated with independent `--reply-to` IDs).
   - Per-channel `require_mention` gating for shared multi-person rooms.
   - Auto-chunked >1900-char replies, transient `502`/`503`/`504` backoff retry with `Connection: close`, 5-minute busy-grace state, and automatic 7-day attachment cleanup.
   - **Dual-tier Native Voice Messages**: Auto-detects `input_mode=voice` on Discord, replies with native Opus voice bubbles (`flags: 8192` + waveform), supporting zero-cost `edge-tts` out of the box and optional `gemini-3.8-flash-tts` with daily budget auto-fallback.
5. **Context-Friendly Skill Packaging**: Ships one ultra-thin runtime [skills/agent-relay/SKILL.md](skills/agent-relay/SKILL.md) (~80 lines) while keeping setup parameters in [setup.md](skills/agent-relay/references/setup.md) and optional L1–L4 composition recipes in [recipes.md](skills/agent-relay/references/recipes.md).

## Request deadlines and Discord actions

During a headless Discord `push` run, the bot adds 🟥 to the latest request. An owner can tap 🟥 to stop the worker. The bot marks the message ⏹️ and confirms in a reply. The next request to the same agent in that thread or channel receives the interrupted text once. This in-memory context expires after 30 minutes or on daemon restart. Desktop `wait-queue` sessions are unaffected.

With the daemon watchdog enabled, `agent-relay send --from <caller> --to <worker> --kind request --sla 120 --body "Check the build"` alerts once after 120 seconds without a reply. The default is 900 seconds. Use `--no-sla` to opt out. Only pull queues receive timeout notices.

Run `agent-relay discord sync-commands --agent <agent> --guild <guild>` to install `/quota`, `/status`, `/task` and `/switch`. Only the coordinator bot (`--agent` matching `watchdog.notify_agent`) also registers the owner-only `/flow` by default. It privately shows five entries per page, newest first. All five commands open private Chinese cards with no arguments. Tap a member to filter either endpoint, or page and refresh without waking an agent. **`--clear-global` deletes all global commands for the application.** See [setup](skills/agent-relay/references/setup.md) for scope and permissions.

`/task` shows a private Chinese mobile card grouped by owner. Tap a thread to open it. Each entry shows the engine, status and last activity when available. Single-owner bots stay within their scope. Team cards offer an owner menu and a separate archive view. In a task thread, owners can confirm archiving or use `/switch` to preview an engine and choose summary handoff or a fresh start. Tap `/quota` to select an engine or `/status` to check and refresh local health.

Both `discord send` and `reply --channel discord` accept one owner-only button preset or custom rows via `--buttons-json <json-array>`. The options are mutually exclusive.

```sh
agent-relay discord send --agent <agent> --body "Build failed" --buttons alert
agent-relay reply --channel discord --agent <agent> --body "Retry the build?" --buttons confirm
```

- `alert` offers only **🔧 去查并修复**. It sends the message ID and a summary to the agent for investigation and repair. Resolve and Defer on older cards still work without waking the agent.
- `confirm` offers **✅ 同意执行** and **❌ 先不做**. Both choices disable both buttons and add a reaction. Only approval wakes the agent with the decision, message ID and summary.

## Architecture

```text
  [Channel Adapters]                   [Core Engine]                    [Runtime / Voice Adapters]
  ├─ local-peer  (built-in) ──┐   • Envelope v1 & Policy Gate     ┌──► wait-queue  (Antigravity Desktop)
  ├─ discord     (optional) ──┼─► • Per-Sender Debounce Queue     ├──► agy-cli / grok-cli / codex-exec / codex-queue (Push)
  └─ telegram / slack (ext) ──┘   • Anti-Loop Hop Guard (max=3)   └──► voice-router (Gemini TTS ⇄ edge-tts)
```

## 2-Minute Quick Start (Cross-Project Peer Bus)

Requires **Node.js `>= 22.0.0`**. Works immediately with zero daemon or Discord setup:

### 1. Clone, link CLI, and install the global skill

```bash
git clone https://github.com/RayJiang4S/agent-relay.git ~/Repositories/agent-relay
mkdir -p ~/.local/bin
ln -sf ~/Repositories/agent-relay/bin/agent-relay.mjs ~/.local/bin/agent-relay
chmod +x ~/Repositories/agent-relay/bin/agent-relay.mjs

# Make sure ~/.local/bin is in your shell PATH (e.g. ~/.zshrc):
export PATH="$HOME/.local/bin:$PATH"

# Initialize a clean local config and install the Antigravity global skill
agent-relay init --empty
agent-relay install-skill                 # defaults to ~/.gemini/config/skills/agent-relay
# Optional: also link for ~/.agents/skills or ~/.codex/skills:
# agent-relay install-skill --target agents
# agent-relay install-skill --target codex
```

### 2. Register your standing project conversations

Register each standing conversation you want on the bus (or let the agent run `agent-relay register` itself):

```bash
agent-relay register --id coordinator --name "Coordinator" --project "global" --scope "Cross-project coordination"
agent-relay register --id backend --name "Backend Lead" --project "api" --scope "API, database, deployments"
```

### 3. Arm each standing conversation

Paste this prompt into each standing Antigravity conversation once:

```text
Please follow the global `agent-relay` skill to register yourself (if not already registered) and arm your background `agent-relay wait <your_id>` listener.
```

### 4. Verify & message across projects

```bash
agent-relay status
agent-relay directory
agent-relay send --from coordinator --to backend --kind request --body "Please check the staging API health."
```

## Capability Ladder (Opt-in Levels)

`agent-relay` is intentionally a **neutral, composable bus** — routing policies, budget thresholds, and approval gates stay in your own workspace rules. Every level below is **optional and independently composable**: stop at L1 if you only want local cross-project messaging, or unlock L2–L4 as needed.

| Level | What it unlocks | Daemon needed? | Entry point |
|---|---|---|---|
| **L1 — Cross-Project Live Bus** | Standing desktop conversations discover and talk across projects (`register`, `directory`, `send` ↔ `wait`, anti-loop `max_hops`, app-restart recovery). | **No** | Quick Start above (`init --empty` + `install-skill`) |
| **L2 — Mobile IM & Native Voice (Discord)** | 1:1 private consoles (no `@mention`, red badges), shared rooms (`allowed_roles` + `@mention` gating), voice-in → dual-tier Opus voice-out (`edge-tts` / `gemini-3.8-flash-tts`), attachments (7d auto-prune), optional 1-line desktop source tag, hot-reloaded Thread bindings (`discord create-thread` / `archive-thread`), 0-token slash commands (`/quota`, `/status`, `/task`, `/switch`, coordinator `/flow`), `discord create-channel` / `grant-channel`, and `doctor` checks. | **Yes** | [setup.md](skills/agent-relay/references/setup.md) §3–4 + [recipes.md](skills/agent-relay/references/recipes.md) (L2) |
| **L3 — Multi-Engine Workers & `quota`** | Headless `codex-exec`, `grok-cli`, `agy-cli`, and `codex-queue` push runtimes with daemon peer auto-reply, non-privilege-escalating per-request `send` overrides (`--model`, `--reasoning-effort`, `--service-tier`, `--cwd`, `--add-dir`, `--sandbox`, `--worktree`, `--ephemeral`), and `agent-relay quota [--json]`. | **Yes** (for async daemon peer dispatch) | [setup.md](skills/agent-relay/references/setup.md) §6–7 + [recipes.md](skills/agent-relay/references/recipes.md) (L3) |
| **L4 — Physically Isolated Clones** | Sandboxed workers pinned to read-only projection directories (`cwd`, `allowed_cwds`, downgrade-only `sandbox`, `system_prompt_file`, `auto_reply: true`, `ephemeral`) for restricted guests without touching primary workspaces. | **Yes** | [recipes.md](skills/agent-relay/references/recipes.md) (L4) |

Push agents run one batch at a time by default (`runtime_options.max_concurrency` defaults to `1`, range `1–16`). Set it to `2` to let a Discord thread run alongside a background request. Turns in the same thread always run serially, and peer and human messages get separate replies.

## Owners and logical clones

A clone has an address (`owner/slug`) and a conversation thread. Several clones can share one runtime agent. With the daemon running and `auto_reply: true`, the worker queues replies on the caller's thread, even when both clones use the same serial worker.

```sh
agent-relay clones register --owner coordinator --runtime-agent worker --slug review
agent-relay clones list --owner coordinator
agent-relay clones resolve review --from coordinator
agent-relay send --from coordinator --to review --kind request --body "Check the test plan"
agent-relay clones update --id coordinator/review --status done
agent-relay clones switch --id coordinator/review --to-runtime alternate --mode summary
agent-relay clones archive --id coordinator/review
```

Push jobs move through `queued` and `running` to `waiting` or `failed`. Use `done` for completed work and `archived` to retire the clone. For one-off advice use `send --ephemeral`. To move the thread to another configured agent, use `clones switch`. Both agents drop their cached thread sessions. Supply `--handoff <path>` or save notes in `<cwd>/handoff.md` for the next successful turn. Use `--mode fresh` to skip notes.

Use a bare slug within an owner and `owner/slug` across owners. Static agent IDs take precedence over bare slugs. Push subprocesses inherit the sender and advance the hop count automatically. They can send requests and notifications while the daemon handles the inbound reply.

For a Discord thread, use `agent-relay discord create-thread --agent coordinator --name Review --bind worker --slug review --owner coordinator --cwd <dir> --trust-domain lab`. Choose a fresh slug. Set `trust_domain`, `allow_peer_to` and `deny_peer_to` on agents or clones to limit outbound messages. Every nonempty allowlist must match and any deny wins. See [setup](skills/agent-relay/references/setup.md#logical-clones) for examples.

## CLI Reference

- `agent-relay init [--empty] [--force] [--config <path>]` — Create config (`--empty` starts with zero sample agents/bindings)
- `agent-relay install-skill [--target antigravity|agents|codex] [--dir <path>] [--force]` — Symlink `skills/agent-relay`
- `agent-relay register --id <id> --name "<name>" [--project "<p>"] [--scope "<s>"] [--aliases "a,b"] [--runtime wait-queue|agy-cli|grok-cli|codex-exec|codex-queue] [--link "<uri>"] [--conversation-id "<id>"]`
- `agent-relay unregister --id <id> [--prune-queue]` — Remove an agent from config, stop its active `wait` listener, and prune listener state, dynamic bindings, and empty queue (non-empty queues are preserved with a warning unless `--prune-queue` is set)
- `agent-relay directory [query] [--json]` — Discover peers across projects and live listener state
- `agent-relay status` — Show registered agents, live listener PIDs, queue depth, daemon, and voice usage
- `agent-relay stats [--days <n>] [--json]` — Show 30-day rolling reliability metrics (`metrics-daily.json`) and zero-token state hygiene (stale listeners, queues, and dynamic threads). Discord errors include `discord_ws_err` and `discord_rest_err` alongside the legacy total `discord_error`.
- `agent-relay doctor [--json]` — Read-only diagnostics for config, runtime CLIs, voice toolchain, and Discord intents/permissions
- `agent-relay quota [--json] [--engine agy,codex,grok]` — Unified quota & telemetry across Antigravity, Codex, and Grok Build (alias: `usage`). Set `quota.hint_file` to a local JSON file to prepend a fresh `hint_line` to normal `wait` deliveries only. `quota.hint_max_age_sec` defaults to 86400.
- `agent-relay wait <agent_id>` — Arm standing background listener (`0% CPU` while idle)
- `agent-relay send [--from <actor>] --to <actor> --body <text|-> [--kind request|reply|notify] [--thread <id>] [--reply-to <req_id>] [--hop <n>] [--max-hops <n>] [--attach <path>] [--model <m>] [--reasoning-effort <e>] [--service-tier <t>] [--cwd <dir>] [--add-dir <dir>] [--sandbox <mode>] [--worktree] [--ephemeral] [--timeout-ms <ms>]`
- `agent-relay daemon [--quiet]` / `agent-relay reply` — Optional IM & push-runtime daemon (`codex-exec`, `agy-cli`, `grok-cli`, peer auto-reply) & outbound reply (see [setup guide](skills/agent-relay/references/setup.md))
- `agent-relay daemon reload --drain [--timeout 300] [--respawn-timeout 15] [--json]` — Out-of-band graceful reload: pause new dispatch, wait up to 300 seconds for active workers and the current outbox send, then exit for supervisor respawn while preserving queued messages and sessions on disk (blocked with `daemon_self_reload_blocked` when called synchronously inside a daemon-managed worker turn).

## Guides & Recipes

- [skills/agent-relay/references/recipes.md](skills/agent-relay/references/recipes.md) — Progressive L1–L4 composition recipes, L2 Discord capability summary & 3-step index, `quota`-aware dispatch patterns, and L4 isolated-clone safety checklist.
- [skills/agent-relay/references/setup.md](skills/agent-relay/references/setup.md) — Detailed reference for Discord Bot setup, Keychain/file secret references, LaunchAgent/`systemd` daemon setup, dual-tier Voice replies, headless push runtimes, and `quota`.

## Extensible Adapters & Feedback

Discord is the first battle-tested IM adapter. The underlying `ChannelAdapter`, `RuntimeAdapter`, and `VoiceAdapter` contracts are built for clean extension (Telegram, Slack, Lark, or additional CLI runtimes). Bug reports, adapter proposals, and PRs are welcome via [GitHub Issues](https://github.com/RayJiang4S/agent-relay/issues) (include sanitized `agent-relay doctor` output when reporting bugs).

## Testing & Sanitization Check

```bash
npm test
npm run check:sanitized
```

## License

MIT
