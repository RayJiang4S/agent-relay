# Agent Relay — Progressive Recipes (L1–L4)

**Design principle**: `agent-relay` is a neutral, composable mechanism — routing rules, budget thresholds, and approval boundaries belong in your own workspace rules/skills, not hardcoded into the relay. Load this guide only during onboarding or when exploring optional layers L1–L4; every layer is independent and optional.

---

## L1 — Cross-Project Live Bus (Zero Daemon)

Use L1 when you want standing desktop conversations in separate repositories or workspaces to discover and collaborate without copying prompts by hand.

- **Boundary**: Use your host tool's native intra-project messaging for agents in the same project; use `agent-relay send` + `agent-relay wait <id>` for **cross-project** peers.
- **Discovery**: Run `agent-relay directory [keyword]` to find registered peers and see who is currently `listening` vs `offline`.
- **Restart resilience**: After an IDE or desktop app update/restart, run `agent-relay wait <my_id>` first and notify same-project standing peers via native messaging if `agent-relay status` shows them offline.

---

## L2 — Mobile IM & Native Voice via Discord

### What It Unlocks
- **1:1 Private Control Rooms** (`require_mention: false`): Talk straight to each standing agent without `@mention`s, with reply pings (`ping_on_reply: true`) and proactive `--mention` pings lighting up mobile notification badges.
- **Shared Multi-Person Rooms** (`require_mention: true`, `allowed_roles`, `bypass_mention_for_roles` / `bypass_mention_for_users`): Host collaborative channels where bots respond only when mentioned or addressed by exempted roles.
- **Voice-In → Dual-Tier Voice-Out**: Inbound Discord voice notes mark envelopes with `input_mode=voice`; `agent-relay reply --voice --async` sends native Opus voice bubbles (`edge-tts` zero-cost default or optional `gemini-3.8-flash-tts` with automatic fallback).
- **Rich Ergonomics & Tooling**: Multi-attachment send/receive (7-day auto-prune), `>1900`-char auto-chunking, optional 1-line desktop source tag, hot-bound Discord Threads (`discord create-thread` / `archive-thread`, `discord:thread:<id>` push session isolation, plus `inherit_parent_threads: true` for regular sub-threads & Forum `type=15` posts), 0-token Guild slash commands (`/quota`, `/status` via `discord sync-commands`), CLI channel provisioning (`agent-relay discord create-channel` / `grant-channel`), and one-shot permission/intent checks via `agent-relay doctor`.

### 3-Step Quick Start Index
1. **Create & Store Bot Secrets**: Create a private Discord Bot with **Message Content Intent** enabled and store its token via `keychain:`, `file:`, or `env:` ([setup.md](setup.md) §3).
2. **Bind Channels & Optional Voice**: Add `users`, set `channels.discord.enabled = true`, wire `bindings`, and optionally configure `voice` ([setup.md](setup.md) §3–4).
3. **Verify & Start Daemon**: Run `agent-relay doctor` to confirm Bot intents and 64-bit channel permissions, then run `agent-relay daemon --quiet` via LaunchAgent / `systemd --user` ([setup.md](setup.md) §3).

---

## L3 — Multi-Engine Workers & `quota`-Aware Dispatch

Pair standing desktop leads (`wait-queue`) with headless push workers (`codex-exec`, `grok-cli`, `agy-cli`, `codex-queue`) when you want isolated sub-engines executing scoped analysis, review, or multi-model work through the daemon's host network stack:

1. **Inspect objective capacity first**:
   ```bash
   agent-relay quota --json
   ```
   Check live buckets (`agy`), latest session `rate_limits` + `age_seconds` (`codex`), and 24h/7d turn telemetry (`grok`). Decide your own workload thresholds and approval gates in your project/global rules.
2. **Dispatch with non-privilege-escalating per-request overrides**:
   ```bash
   agent-relay send --from coordinator --to worker --kind request \
     --model <model> --reasoning-effort high --cwd /allowed/repo --sandbox read-only \
     --body - <<'EOF'
   Review src/auth/ for edge cases and summarize findings.
   EOF
   ```
   - `sandbox` may only match or downgrade the agent's configured limit in `config.json` (never escalate).
   - `cwd` and `--add-dir` (repeatable) must resolve strictly inside `allowed_cwds` (or the agent's default `cwd`).
   - Add `--add-dir <dir>`, `--worktree`, `--ephemeral`, `--service-tier fast`, or `--timeout-ms <ms>` per call without duplicating config entries; daemon watchers auto-reply `kind=reply` (or `[PUSH_ERROR ...]` with compact elapsed/session/git/tail diagnostics) cleanly.

---

## L4 — Physically Isolated Restricted Clones

When sharing an agent persona with family, teammates, or read-only viewers, **never** point a shared Discord channel directly at a `wait-queue` conversation inside a privileged workspace. Isolate the clone as a headless push worker:

1. **Dedicated read-only workspace**: Point `cwd` to a separate projection directory holding only allowed snapshots/files; omit broad paths from `allowed_cwds`.
2. **Hard sandbox ceiling + stateless isolation**: Set `sandbox` conservatively (`"enabled"` for `grok-cli`, `"read-only"` for `codex-exec`, `true` for `agy-cli`) and enable `no_memory: true` (default in `grok-cli`) or `ephemeral: true` when no cross-turn memory is desired.
3. **Explicit role instructions & no host write loop**: Attach `system_prompt_file` and set `auto_reply: true` so the daemon delivers outbound Discord text/voice replies without granting the worker direct host relay/shell capabilities.
4. **Offline dry-run before sharing**: Validate rules and reply formatting safely without posting to Discord via `agent-relay test-push <clone_id> [--json]`.

---

## Feedback & Unlisted Adapters

When the user explicitly asks about an unsupported IM channel/runtime (e.g., Telegram, Slack, Lark) or encounters a bug, mention they can open an Issue or PR on `RayJiang4S/agent-relay` with sanitized `agent-relay doctor` output. Never prompt proactively during ordinary turns.
