/**
 * Adapter contracts for agent-relay.
 *
 * Adding a new external IM platform (Telegram, Slack, Feishu, WeCom, iMessage, Webhook)
 * ONLY requires implementing a ChannelAdapter under src/adapters/channel/<name>.mjs.
 *
 * Adding a new AI agent runtime (Codex `codex queue`, Grok Build `grok -p -c`,
 * Antigravity CLI `agy -p --conversation`, Claude Code `claude -p --resume`, or future
 * official Antigravity SendMessage RPC) ONLY requires implementing a RuntimeAdapter
 * under src/adapters/runtime/<name>.mjs.
 */

export class ChannelAdapter {
  constructor(name) {
    this.name = name;
  }

  /**
   * Start listening for external events and push normalized Envelope v1 objects via ctx.deliver(envelope).
   * @param {{ config: object, store: object, deliver: (env: object) => Promise<object> }} _ctx
   */
  async start(_ctx) {
    throw new Error(`ChannelAdapter(${this.name}).start() not implemented`);
  }

  /**
   * Send an outbound message/reply/reaction to this channel.
   */
  async send(_opts) {
    throw new Error(`ChannelAdapter(${this.name}).send() not implemented`);
  }

  /**
   * Stop background listeners/timers gracefully.
   */
  stop() {}
}

export class RuntimeAdapter {
  constructor(name, mode = 'pull') {
    this.name = name;
    this.mode = mode;
  }

  /**
   * Deliver an Envelope v1 into the target agent's live session.
   * @returns {Promise<{ delivered: string, status: object }>}
   */
  async deliver(_agentId, _agentCfg, _envelope, _store) {
    throw new Error(`RuntimeAdapter(${this.name}).deliver() not implemented`);
  }

  /**
   * Report live runtime status for `status`, `watchdog`, and channel ack reactions.
   */
  getStatus(agentId, _agentCfg, store) {
    return store.getListenerStatus(agentId);
  }
}

export class VoiceAdapter {
  constructor(name, tier = 'free') {
    this.name = name;
    this.tier = tier;
  }

  /**
   * Synthesize spoken text into an audio file under outDir.
   * @returns {Promise<{ audioPath: string, format: string, provider: string, tier: string, voice: string, model?: string }>}
   */
  async synthesize(_opts) {
    throw new Error(`VoiceAdapter(${this.name}).synthesize() not implemented`);
  }
}
