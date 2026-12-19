# Agent Relay — Setup & Onboarding Guide

Load this file ONLY when installing `agent-relay`, adding a new agent/user, or configuring an external IM channel (such as Discord).

## 1. Prerequisites

- Node.js `>= 22.0.0` (uses native `WebSocket` and `fetch` — zero npm packages required).
- Optional: macOS Keychain (`security`), or `0600` secret files / environment variables on Linux and Windows.

## 2. Install CLI & Initialize Config

```bash
git clone https://github.com/RayJiang4S/agent-relay.git ~/Repositories/agent-relay
mkdir -p ~/.local/bin
ln -sf ~/Repositories/agent-relay/bin/agent-relay.mjs ~/.local/bin/agent-relay
chmod +x ~/Repositories/agent-relay/bin/agent-relay.mjs
export PATH="$HOME/.local/bin:$PATH"

agent-relay init --empty
agent-relay install-skill
```

Use `agent-relay install-skill --target agents` or `--target codex` (or `--dir <path>`) if your setup discovers skills from `~/.agents/skills` or `~/.codex/skills`.

Register standing conversations in `~/.config/agent-relay/config.json` (or via CLI):
1. Run `agent-relay register --id <id> --name "<display_name>" --project "<project>" --scope "<1-line scope>"` (remove with `agent-relay unregister --id <id>`).
2. Local cross-project peer messaging (`agent-relay send` + `agent-relay wait` + `agent-relay directory`) works immediately with **zero daemon and zero IM configuration**.
3. **Optional standalone Watchdog (without Discord)**: Set `watchdog.enabled = true`, keep `channels.discord.enabled = false`, and set `watchdog.notify_channel = "cmd"` with `watchdog.notify_cmd` (or `"log"`). Running `agent-relay daemon` skips Discord and pipes drop-alert JSON (`dropped_agents`, `body`, plus `AGENT_RELAY_*` env vars) to your command.

## 3. Optional: Enable Discord Channel Adapter

1. Create a private Discord Server and one or more Private Bots in the Discord Developer Portal:
   - Turn **Public Bot** OFF, **User Install** OFF.
   - Turn **Message Content Intent** ON.
   - Invite each Bot to its dedicated private channel with `View Channel`, `Send Messages`, `Embed Links`, `Attach Files`, `Read Message History`, `Add Reactions`.
2. Store each Bot token securely (never commit plaintext tokens to Git):
   - macOS Keychain: `security add-generic-password -U -a <agent> -s agent-relay-discord -w '<TOKEN>'` → reference as `"keychain:agent-relay-discord/<agent>"`
   - Cross-platform secret file (`chmod 600`): `"file:~/.config/agent-relay/secrets/<agent>.token"`
   - Environment variable: `"env:DISCORD_CHIEF_BOT_TOKEN"`
3. Add your Discord User ID under `users` and set `channels.discord.enabled = true` with your `bindings`.
   - Set `"require_mention": false` for private 1:1 channels.
   - Set `"require_mention": true` for shared multi-person channels so the bot only responds when `@mentioned` or directly replied to; optionally set `"bypass_mention_for_roles": ["..."]` or `"bypass_mention_for_users": ["..."]` to exempt specific roles/users from `@mention`, and `"allowed_roles": ["..."]` to lock private channels to specific roles.
   - Multiple bindings sharing the same `bot_token_ref` automatically share a single Gateway WebSocket connection and route by `channel_id`.
   - Grant Read Message History for one fallback lookup when Discord omits a quoted message. Missing references never prevent delivery. Short quotes use `reply_ctx`. Longer or multiline quotes use a `[QUOTED_REPLY]` block (4,000 characters including embed text and filenames).
   - For thread callbacks, enable `runtime_options.auto_reply` on the push worker and keep request SLA tracking enabled. The owner bot posts the clone’s review. A callback stops timeout alerts immediately. Failed or stopped reviews and outbox failures leave delivery pending until successful enqueue or seven-day cleanup. Notifications never trigger a post.
   - Replies default to `"ping_on_reply": true` so mobile/iPad Discord icons show red numeric badges on replies (set `"ping_on_reply": false` on a binding to mute reply pings). Proactive pushes (without `--reply-to`) trigger mobile red badges via `--mention <user_id_or_alias>` or binding-level `"default_mention_users": ["<user_id>"]`.
   - Outbound replies support `--attach <path>` (repeatable) and status inspection supports `agent-relay status --json` and `agent-relay doctor [--json]` (verifies Bot intents, 64-bit channel permissions including `SEND_VOICE_MESSAGES`, voice binaries/keys, and skill symlinks).
   - Inbound attachments are automatically pruned after `defaults.attachment_retention_days` (default `7` days, including empty channel subdirectories).
   - Discord channel provisioning (requires Bot role `Manage Channels` + `Manage Permissions`): inspect guilds/channels with `agent-relay discord guilds` and `agent-relay discord channels --agent <id>`, create private voice-enabled channels idempotently with `agent-relay discord create-channel --agent <id> --category "<category>" --name "<name>" --private --allow-user <user_id>`, and add members later with `agent-relay discord grant-channel --agent <id> --channel-id <id> --allow-user <user_id>`.
   - **Discord Threads & Hot Dynamic Bindings (zero daemon restart)**: mirror temporary sub-leads 1:1 onto Threads under an existing parent Bot channel without registering new Bots or restarting `daemon`:
     - Create & hot-bind: `agent-relay discord create-thread --agent <parent_agent> --name "<title>" --bind <sub_agent> [--starter "<msg>"] [--from-message <id>] [--private] [--auto-archive-minutes 1440]` (bindings persist in `state_dir/discord-dynamic-bindings.json` and hot-reload on inbound messages, `reply`, and `--async` outbox; inbound messages use `thread_id="discord:thread:<thread_id>"` so push workers isolate `thread_sessions` per thread).
     - Archive & unbind: `agent-relay discord archive-thread --agent <parent_agent> --thread-id <id> [--summary "<msg>"] [--lock]` (`--lock` requires `MANAGE_THREADS`; omitting `--lock` archives cleanly with `SEND_MESSAGES_IN_THREADS`). Archiving via CLI, `THREAD_DELETE`, `THREAD_UPDATE` (`archived: true`), or `unregister` cleans up both dynamic bindings and push `thread_sessions`.
     - **Parent thread & Forum post inheritance**: set `"inherit_parent_threads": true` on a parent channel or Discord Forum (`type=15`) binding to automatically route any unbound child thread / forum post to that parent agent with isolated `discord:thread:<thread_id>` context (explicit dynamic bindings always take precedence).
   - `agent-relay stats --json` reports Gateway socket errors as `discord_ws_err` and failed REST operations as `discord_rest_err`. Both contribute to the existing `discord_error` total. Human output uses `ws_err`, `rest_err` and `err`.
   - Run `agent-relay discord sync-commands --agent <agent> --guild <guild> [--commands quota,status,task,switch,flow] [--json]` with the `applications.commands` scope. `--clear` empties the Guild command set. **`--clear-global` removes every application-wide command** and reports the previous names and count. It also syncs the specified Guild or the one resolved from the agent’s bound channel. Use `--token-ref <ref> --clear-global` without a Guild for global cleanup alone.
   - Omit `--commands` to register `/flow` only on the bot selected by `--agent` matching `watchdog.notify_agent`. An explicit list replaces the defaults. Other bound bots reject `/flow` when a coordinator is configured.
   - Re-sync after upgrading. All five commands take no arguments and open private Chinese cards. Owners can use `/flow` on the coordinator to select a principal with its clones, a specific clone or another endpoint. Both endpoints are checked. Results show five entries per page, newest first. Changing option groups keeps the current page. The local `peer-flow.jsonl` stores up to 120 characters per summary and trims to 200 records after exceeding 300.
   - `/quota` offers all engines or an individual engine. It and `/status` support refresh. Access follows `allowed_agents: ["*"]` or the Discord slash allowlists. `/task` separates active and archived tasks. Single-owner bots stay scoped to that owner. Coordinator and multi-owner bots offer a filter when at least two owners have tasks in the selected view.
   - Owners can confirm archiving the current task in `/task` or use `/switch` in an idle task thread to select an engine, choose summary handoff or a fresh start, and confirm or cancel. These actions and both button presets require role `owner` or membership in `channels.discord.slash_commands.owner_users`.
   - `agent-relay discord send --agent <agent> --body <text> --buttons alert --async` also works as `reply --channel discord`. The single 🔧 去查并修复 button dispatches investigation and repair. Legacy Resolve and Defer clicks only update Discord.
   - Use `--buttons confirm` for a decision. ✅ 同意执行 sends approval, the message ID and a summary to the agent. ❌ 先不做 cancels without waking it. Either choice disables both buttons and adds the matching reaction. Custom rows via `--buttons-json <json-array>` are mutually exclusive with `--buttons`.
   - Set `watchdog.enabled` to scan `sla-requests.json` each watchdog tick. `watchdog.default_request_sla_sec` defaults to 900 (zero disables tracking by default). Override per request with `--sla <positive-seconds>` or `--no-sla`. Replies and push errors cancel the thread deadline. A timeout increments `sla_alert` once and never queues a push turn.
4. Run `agent-relay daemon --quiet` persistently via macOS LaunchAgent (`~/Library/LaunchAgents/com.agent-relay.daemon.plist`) or Linux `systemd --user` (`--quiet` keeps rotating logs in `state/relay.log` only, preventing duplicate unrotated `stdout.log` growth).

### Graceful daemon reload

Run `agent-relay daemon reload --drain [--timeout 300] [--json]` with the same `--config <path>` as the daemon. Bare `daemon reload` also drains. Use this only after the running daemon has the SIGUSR1 handler. Older Node processes may start the debugger on SIGUSR1.

The CLI signals the daemon locally without invoking a model. New push messages and pending outbox jobs stay on disk. Active workers and the current send share a 300-second deadline. On timeout the daemon exits even if work is unfinished. Check `DAEMON_DRAIN_COMPLETE` in `relay.log` for timeouts. Work already claimed may be interrupted.

Configure launchd `KeepAlive` or systemd `Restart=always` to restart after exit code 0. The CLI waits another 15 seconds for a replacement (override with `--respawn-timeout <sec>`). If it reports `daemon_not_respawned`, start `agent-relay daemon` manually. Direct SIGUSR1 drains and exits without checking for a replacement.

## 4. Optional: Dual-Tier Voice Replies (`VoiceAdapter`)

`agent-relay` detects native Discord voice messages (`flags: 8192` or audio attachments), downloads the audio file for the agent's native multimodal audio understanding, and marks the envelope header with `input_mode=voice`.

When the agent calls `agent-relay reply --voice`, `DualTierVoiceRouter` synthesizes a native Discord Voice Message (OGG/Opus + 256-bin waveform):
- **Zero-cost default (`edge-tts`)**: Works with no paid API key (requires `ffmpeg`/`ffprobe` and `edge-tts` or `uvx edge-tts`).
- **Optional premium tier (`gemini-3.8-flash-tts`)**: Set `voice.premium.api_key_ref` (e.g. `env:GEMINI_API_KEY` or `keychain:...`) and `voice.premium.daily_char_limit`. In `mode: "auto"`, missing keys, budget limits, or transient API errors seamlessly fall back to `edge-tts`. Per-agent voice overrides go under `agents.<id>.voice`.
- **Style language consistency tip**: Write `voice.premium.style` in the **same language** as the target spoken output (e.g., use natural Chinese pacing/tone cues for Chinese voices rather than English words like `deliberate`, which can introduce a slight English accent or overly slow pacing).

## 5. Arm Standing Conversations

In each standing Antigravity (or other supported) conversation, run once:

```bash
agent-relay wait <agent_id>
```

When handing the activation prompt to the user to paste into another project, **always wrap it in a fenced `text` code block** so the chat UI renders a one-click Copy button:

```text
Please follow the global `agent-relay` skill to arm your own background `agent-relay wait` listener (processing any queued messages if present), and notify all other standing leads in this project via native `send_message` to arm theirs too.
```

Verify live status anytime with `agent-relay status` (or `agent-relay status --json`), and inspect 30-day rolling reliability counters (`metrics-daily.json`) plus zero-token state hygiene (stale listeners, orphan queues, and expired dynamic threads) with `agent-relay stats [--days 7] [--json]`.

## 6. Optional: Headless Push Runtimes (`agy-cli` / `grok-cli` / `codex-exec` / `codex-queue`)

Push agents run one batch at a time by default (`runtime_options.max_concurrency` defaults to `1`, range `1–16`). Set it to `2` to let a Discord thread run alongside a background request. Turns in the same thread always run serially, and peer and human messages get separate replies.

For isolated background worker agents (running in sandboxed directories with no GUI window), set `"runtime"` in `~/.config/agent-relay/config.json` and configure `"runtime_options"`:
- **`codex-exec`**: `{ "cwd": "/path/to/repo", "allowed_cwds": ["/path/to/workspace"], "sandbox": "read-only", "model": "<model>", "reasoning_effort": "high", "service_tier": "default", "skip_git_repo_check": true, "auto_reply": true, "timeout_ms": 600000 }`
  - Runs non-interactive `codex exec` via stdin + `-o <outputFile>` + `--json` event capture, automatically passes image attachments (`-i <path>`), supports `worktree`, `ephemeral`, `add_dirs`, `profile`, `enable_features`/`disable_features`, `output_schema`, `remote`, and per-thread `codex exec resume <thread_id> -` (`session_mode: "thread" | "single" | "none"`).
  - Supports **non-privilege-escalating per-request overrides** via `agent-relay send` (`--model`, `--reasoning-effort`, `--service-tier`, `--cwd`, repeatable `--add-dir`, `--sandbox`, `--worktree`, `--ephemeral`, `--timeout-ms`). Caller `sandbox` overrides may only match or downgrade the configured ceiling (never escalate), and caller `cwd` / `--add-dir` overrides must resolve strictly inside `allowed_cwds` (or the agent's default `cwd`).
  - **Daemon Peer Auto-Reply**: When the daemon is running, `agent-relay send --from <caller> --to <codex-exec-agent> --kind request` enqueues immediately (`delivered=queued_daemon`), executes inside the daemon's clean host network stack, and returns `kind=reply` on the same `thread_id` with `hop + 1`. On timeout or failure, `[PUSH_ERROR ...]` includes a compact diagnostic summary (`elapsed`, captured `session`, git dirty file count if in a repo, and last `agent_message`/output tail, capped <=600 chars).
- **`agy-cli`**: `{ "cwd": "/path/to/sandbox", "allowed_cwds": ["/path/to/workspace"], "sandbox": true, "mode": "auto", "output_format": "json", "system_prompt_file": "/path/to/sandbox/RULES.md", "auto_reply": true }` (omitting `conversation_id` starts clean on first run, captures `session_id` from JSON output, and resumes via `-r` automatically; supports `add_dirs` for channel-scoped voice/image attachments and non-privilege-escalating `send` overrides `--cwd`, repeatable `--add-dir`, `--model`, `--reasoning-effort`, `--sandbox`, `--ephemeral`, `--timeout-ms`).
- **`grok-cli`**: `{ "cwd": "/path/to/repo", "allowed_cwds": ["/path/to/workspace"], "sandbox": "enabled", "model": "<model>", "reasoning_effort": "high", "no_memory": true, "auto_reply": true, "timeout_ms": 600000 }`
  - Passes prompt via temp `--prompt-file` (auto-cleaned), defaults to `--no-memory` and `--output-format json`, disables implicit `-c` continuation unless `continue: true` is explicitly configured, and manages multi-turn sessions per `thread_id` via `-r <session_id>` (`session_mode: "thread" | "single" | "none"`).
  - Supports **non-privilege-escalating per-request overrides** via `agent-relay send` (`--model`, `--reasoning-effort`, `--cwd` and repeatable `--add-dir` strictly inside `allowed_cwds`, downgrade-only `--sandbox`, `--worktree`, `--ephemeral` forcing stateless `--no-memory`, `--timeout-ms`).
- **`codex-queue`**: `{ "thread": "<thread_uuid_or_name>", "cd": "/path/to/sandbox", "resume": true }`.

### Restricted / Shared Clones Best Practice
Primary leads run as interactive `wait-queue` sessions inside their main project. Restricted or shared clones (such as family or read-only guest views) MUST NOT run as `wait-queue` conversations inside the primary project — isolate them as headless push workers:
1. Create a dedicated projection directory (`cwd`) containing only explicitly allowed read-only snapshots/rules.
2. Enable `sandbox: true`, set `system_prompt_file`, and scope `add_dirs` strictly to the channel's own attachment directory (e.g. `/tmp/agent-relay-attachments/<channel_id>`) when multimodal voice/image reading is needed.
3. Enable `auto_reply: true` so the daemon delivers outbound Discord text and custom TTS voice replies (`input_mode=voice`) without giving the sandboxed worker host write access (`agent-relay` injects `[RELAY_AUTO_REPLY]` so the worker outputs its reply directly rather than calling `agent-relay reply`).

During a headless Discord `push` run, the bot adds 🟥 to the latest request. An owner can tap 🟥 to stop the worker. The bot marks the message ⏹️ and confirms in a reply. The next request to the same agent in that thread or channel receives the interrupted text once. This in-memory context expires after 30 minutes or on daemon restart. Desktop `wait-queue` sessions are unaffected.

Verify any headless push agent offline without posting to Discord using `agent-relay test-push <agent_id> [--json]`. Push runtimes serialize deliveries per agent via an exclusive lockfile, skip offline-drop checks, alert via Watchdog when consecutive failures reach `watchdog.push_failure_threshold` (default `1`) and clear automatically on recovery, and report `runs_total`, `consecutive_failures`, `last_run_at`, `last_duration_ms`, and `last_error` in `agent-relay status --json`.

## 7. Cross-Engine Quota Check (`agent-relay quota [--json]`)

Inspect remaining quota and recent local usage across `agy`, `codex`, and `grok` (alias `agent-relay usage`) before dispatching heavy jobs:

```bash
agent-relay quota
agent-relay quota --json --engine agy,codex
```

Data sources (zero scraping/bypass):
- **`agy`**: `agy usage --json` live bucket fractions & reset timestamps plus objective pacing metrics (`resets_in_seconds`, `window_seconds`, `window_remaining_percent`, `pace_ratio`, `reset_passed`).
- **`codex`**: latest `rate_limits` snapshot (`primary`/`secondary` windows with objective `resets_in_seconds`/`window_seconds`/`window_remaining_percent`/`pace_ratio`/`reset_passed`, `credits`, `plan_type`, `observed_at`, `age_seconds`) from `~/.codex/sessions/**/rollout-*.jsonl` (selected by newest event timestamp).
- **`grok`**: tries `grok usage --json` first (captures `live_plan` when supported upstream) and aggregates 24h/7d turn telemetry (`sessions`, `turns`, `model_calls`, `total_tokens`, raw `cost_usd_ticks`, per-model breakdown) from `~/.grok/sessions/**/usage.json`.
- **Optional delivery hints** — Set `quota.hint_file` to a trusted local JSON file (supports `~/`) containing `{"mode":"imbalance","hint_line":"Prefer spare capacity"}`. Only a nonempty inbound batch triggers a read. A fresh, nonblank line appears as `[QUOTA_HINT] Prefer spare capacity`. Missing, malformed or stale files add no output. Set `quota.hint_max_age_sec` to a positive age in seconds (default 86400). Freshness uses `updated_at` (ISO string or epoch milliseconds) or file modification time when omitted.
- **Optional External Cache (`quota.cache_files`)**: Any engine whose native CLI does not expose live plan limits non-interactively (or when local CLI telemetry is absent) can read an externally refreshed JSON cache configured in `config.json`:
  ```json
  "quota": {
    "cache_max_age_seconds": 86400,
    "cache_files": {
      "grok": "~/.local/share/agent-relay/grok-quota-cache.json"
    }
  }
  ```
  Cache JSON contract (`schema_version: 1`): `{ "schema_version": 1, "observed_at": "<ISO>", "plan_type": "<plan>", "windows": [{ "id": "weekly", "remaining_percent": 91.53, "period_start": "<ISO>", "reset_time": "<ISO>", "by_product": { "product-a": 4.5 } }] }`. `agent-relay quota` derives `window_seconds` (via `window_seconds`, `window_minutes`, `reset_time - period_start`, or `id`), runs `computeWindowPacing`, and flags `stale: true` if `reset_passed` or `age_seconds > cache_max_age_seconds`.

## Logical clones

Register both the owner and runtime agent first. Use thread session mode on shared push engines. Start the daemon for queued delivery and enable `runtime_options.auto_reply` on the worker for automatic request replies.

```sh
agent-relay clones register --owner coordinator --runtime-agent worker --name "Review" --deny-peer-to domain:work
agent-relay clones resolve review --from coordinator
agent-relay clones update --id coordinator/review --cwd /path/to/project
agent-relay send --from coordinator/review --to other/check --kind request --body "Check the change"
agent-relay clones switch --id coordinator/review --to-runtime alternate --mode summary
agent-relay clones archive --id coordinator/review
agent-relay clones list --all --json
```

Configure `alternate` before switching. Wait for queued work to drain. A switch rejects running or archived clones and conflicting target threads. It preserves the address and clears cached thread sessions on both agents. A failed clone returns to waiting.

```sh
agent-relay clones switch --id <clone_id> --to-runtime <agent> [--mode summary|fresh] [--handoff <path>] [--json] [--config <path>]
```

Default `summary` uses an explicit path or looks for `handoff.md` in the clone's working directory. Prepare the file yourself and ensure the target can read it. Without either file reference, the worker starts without a hint. With a reference, `[HANDOFF_CTX]` follows `[CLONE_CTX]` until the first successful turn. Use `fresh` to ignore both sources. For a single consultation use `send --ephemeral`.

Push workers set `queued`, `running`, then `waiting` or `failed`. Use `clones update --id <clone_id> --status <st>` for any of these states, `done` or `archived`. Inspect `last_run_at`, `last_error`, `handoff_path` and `pending_handoff` with `clones list --all --json`.

Omitting `--slug` generates one from the name and adds a numeric suffix on collision. A bare target first matches a static agent, then a sibling under the caller's owner. Without owner context only a globally unique slug resolves. Use the full ID to disambiguate. In a push subprocess, omit `--from` to use the injected actor. Requests and notifications advance the hop count even with `--hop 0`. Leave the inbound reply to the daemon.

To bind a new Discord thread, run `agent-relay discord create-thread --agent coordinator --name Checks --bind worker --slug checks --owner coordinator --cwd /path/to/project --trust-domain lab`. The owner defaults to the parent agent, then the bound agent. Runtime path restrictions still apply. Local and Discord records share `discord-dynamic-bindings.json`. Archiving drops cached sessions and keeps up to 200 archived records. Use `discord archive-thread` to archive the remote thread as well.

Set `trust_domain` on an agent or clone. Lookup checks the clone, owner and runtime in order, then uses `default`. Rules in `allow_peer_to` and `deny_peer_to` accept agent IDs, owner IDs, full clone IDs, `*` and `domain:<name>`. For example, an owner with `"deny_peer_to": ["domain:work"]` blocks every child from sending to that domain, even if the child allows `*`. Every nonempty outbound allowlist on the owner, runtime and clone must match. Receiver `allow_peer_from` and mesh settings still apply. These rules govern relay routing and assume trusted local CLI callers.

## Headless Main-Channel Continuity, Request-ID Correlation & Out-of-Band Reload

### 1. Dedicated Push Coordinator Continuity & Legacy Verification
- Human Discord messages targeting a bound headless agent (e.g. `codex-exec`, `agy-cli`) run on the isolated `__main__` session (`main_session`), serialized by `session:__main__`. Same-domain (`trust_domain: "personal"`, non-restricted) peers share that `__main__` session lock while keeping separate reply origins; cross-domain (`work`, `family_restricted`) peers and `discord:thread:<id>` child threads stay isolated and never share or overwrite `main_session`.
- Legacy listener states (`listeners/<id>.json`) are verified on first resume: entries backed only by peer/non-main records (`unverified_legacy_main_session`) or conflicting `cwd` / `trust_domain` / `sandbox` / `add_dirs` pause cleanly without overwriting history or leaking into an unintended session. To migrate or recover an unverified legacy entry, either pin an explicit verified `session_id` in `runtime_options` or archive/clear the stale listener file before resuming.
- Child threads under `inherit_parent_threads: true` require at least one headless pool matching the owner's `trust_domain`, role, `cwd`, and `sandbox` constraints; if none matches, thread routing pauses explicitly rather than falling back to desktop `wait-queue` or crossing domains.

### 2. Multi-Request Correlation (`--reply-to <req_id>`) & Single-Delivery SLA Surfacing
- Every `[INBOUND_PEER | ...]` header includes `req_id=<id>`, and `reply_cmd` pre-fills `--reply-to <id>`. Daemon `auto_reply` also attaches `replyTo: <id>` automatically.
- `claimSlaSurface` and `resolveSla` prioritize exact `req_id` matches so out-of-order replies on a shared Discord thread resolve and surface **only** the targeted request once (`surface_claimed_at`), never clearing or re-delivering sibling requests.
- When `--reply-to` is omitted, thread/actor matching proceeds only if an unambiguous single candidate exists on that thread (or matching `discord:thread:<origin_channel_id>`); ambiguous multi-request or mismatched cross-thread replies leave open SLA entries untouched.

### 3. Out-of-Band Reload, Doctor Check & Failure / Rollback Recovery
- **Never call `agent-relay daemon reload` synchronously inside a daemon-managed worker turn**: daemon-spawned push workers receive `AGENT_RELAY_DAEMON_PID`, causing `daemon reload` to fail fast with `daemon_self_reload_blocked` instead of blocking the worker queue until drain timeout.
- Trigger reloads from an **external operator shell** (LaunchAgent / `systemd --user` supervisor required for automatic respawn):
  ```sh
  agent-relay daemon reload --drain --timeout 300 --respawn-timeout 15 --json
  agent-relay doctor --json
  ```
- **Failure recovery & rollback**:
  - If `daemon reload` exits with `daemon_not_respawned` (missing supervisor) or `daemon_drain_timeout`, queued messages, `main_session`, `discord-dynamic-bindings.json`, `thread-routes.json`, and `switch-drafts.json` remain intact on disk; start the daemon cleanly (`agent-relay daemon`) or run `agent-relay doctor --json` to verify config health.
  - To roll back a coordinator config change (e.g. reverting a push coordinator runtime back to `wait-queue`), restore the previous `config.json` entry and run an external `agent-relay daemon reload --drain` — persisted state files remain readable across reload without re-initializing existing clones or drafts.
