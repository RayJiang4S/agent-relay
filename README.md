# agent-relay

**Zero-dependency, zero-CDP live-session relay bus** connecting external IM channels (Discord, and extensible to Telegram/Slack/Feishu) and **cross-project / cross-tool AI agent sessions** (Antigravity Desktop 2.0, with pluggable runtime adapters for Codex, Grok Build, Antigravity CLI, and Claude Code).

## Why `agent-relay`?

Most existing bridges either:
- Spawn isolated headless CLI sessions (disconnected from your long-lived desktop GUI conversations, skills, and OAuth plugins), **or**
- Inject into Electron via Chrome DevTools Protocol (CDP) / DOM clicking (fragile across app updates and risky).

`agent-relay` takes a cleaner path:
1. **Zero CDP / Zero DOM Hacking**: Wakes your *existing* standing Antigravity Desktop conversations through native background-task completion notifications (`0% CPU`, `0 tokens` while idle).
2. **Unified Local Peer Bus**: Lets standing conversations across **different projects** talk to each other directly over localhost (`agent-relay send` ↔ `agent-relay wait`) with built-in anti-loop protection (`max_hops`).
3. **Zero External Dependencies**: Pure Node.js `>= 22` ESM using built-in `WebSocket` and `fetch`.
4. **Production Ergonomics Built In**:
   - Compact 1-line OpenClaw/Hermes-style identity & channel envelope (`from`, `role`, `channel`, `msg_id`, `soft_hint`).
   - Per-sender debounce merging (rapid photo + caption merges into 1 turn; concurrent messages from different people stay strictly separated with independent `--reply-to` IDs).
   - Per-channel `require_mention` gating for shared multi-person rooms.
   - Auto-chunked >1900-char replies, transient `502`/`503`/`504` backoff retry with `Connection: close`, 5-minute busy-grace state, and automatic 7-day attachment cleanup.
   - **Dual-tier Native Voice Messages**: Auto-detects `input_mode=voice` on Discord, replies with native Opus voice bubbles (`flags: 8192` + waveform), supporting zero-cost `edge-tts` out of the box and optional `gemini-3.8-flash-tts` with daily budget auto-fallback.
5. **Context-Friendly Skill Packaging**: Ships one ultra-thin runtime `skills/agent-relay/SKILL.md` (~100 tokens) while keeping installation/onboarding in on-demand `references/setup.md`.

## Architecture

```text
  [Channel Adapters]                   [Core Engine]                    [Runtime / Voice Adapters]
  ├─ local-peer  (built-in) ──┐   • Envelope v1 & Policy Gate     ┌──► wait-queue  (Antigravity Desktop)
  ├─ discord     (built-in) ──┼─► • Per-Sender Debounce Queue     ├──► codex-queue / cli-resume (roadmap)
  └─ telegram / slack (ext) ──┘   • Anti-Loop Hop Guard (max=3)   └──► voice-router (Gemini TTS ⇄ edge-tts)
```

## Quick Start

```bash
ln -sf "$(pwd)/bin/agent-relay.mjs" ~/.local/bin/agent-relay
agent-relay init
agent-relay status
```

Run tests:

```bash
npm test
```

See [skills/agent-relay/references/setup.md](skills/agent-relay/references/setup.md) for full Discord & LaunchAgent/systemd setup.

## License

MIT
