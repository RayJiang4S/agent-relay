import fs from 'node:fs';
import { getRuntimeAdapter } from '../adapters/runtime/registry.mjs';
import { resolveEffectiveVoiceConfig, VoiceUsageTracker } from '../adapters/voice/router.mjs';

export function safeRuntimeStatus(id, agent, store) {
  const runtimeName = agent?.runtime || 'wait-queue';
  try {
    const runtime = getRuntimeAdapter(runtimeName);
    return {
      runtimeName,
      runtimeMode: runtime.mode || 'pull',
      status: runtime.getStatus(id, agent, store),
    };
  } catch {
    return {
      runtimeName,
      runtimeMode: 'unknown',
      status: store.getListenerStatus(id),
    };
  }
}

function countOutboxPending(store) {
  try {
    if (!store?.outboxDir || !fs.existsSync(store.outboxDir)) return 0;
    return fs.readdirSync(store.outboxDir).filter((f) => f.endsWith('.json') && !f.includes('.tmp.')).length;
  } catch {
    return 0;
  }
}

/**
 * Collect a structured relay runtime snapshot shared by CLI `status` and Discord `/status`.
 */
export function collectStatusSummary({ config, store }) {
  const agents = Object.entries(config.agents || {}).map(([id, agent]) => {
    const { runtimeName, runtimeMode, status: st } = safeRuntimeStatus(id, agent, store);
    const queued = store.peekCount(id);
    return {
      id,
      name: agent.name || id,
      runtime: runtimeName,
      runtime_mode: runtimeMode,
      listener: st.mode,
      alive: Boolean(st.alive),
      ...(st.pid ? { pid: st.pid } : {}),
      ...(st.busy_until ? { busy_until: st.busy_until } : {}),
      ...(st.runs_total !== undefined ? { runs_total: st.runs_total } : {}),
      ...(st.consecutive_failures !== undefined ? { consecutive_failures: st.consecutive_failures } : {}),
      ...(st.last_run_at ? { last_run_at: st.last_run_at } : {}),
      ...(st.last_duration_ms !== undefined ? { last_duration_ms: st.last_duration_ms } : {}),
      ...(st.last_exit_code !== undefined ? { last_exit_code: st.last_exit_code } : {}),
      ...(st.last_error ? { last_error: st.last_error } : {}),
      queued,
    };
  });

  const daemon = store.getDaemonStatus();
  const discordBindings = config.channels?.discord?.bindings || [];
  const enabledDiscordBindings = discordBindings.filter((b) => b.enabled !== false).length;
  const dynamicBindings = typeof store.readDynamicBindings === 'function' ? store.readDynamicBindings() : [];
  const hasVoice = Boolean(config.voice && Object.keys(config.voice).length > 0);
  const voice = hasVoice
    ? (() => {
        const eff = resolveEffectiveVoiceConfig(config, '');
        const usage = new VoiceUsageTracker(config.state_dir).getToday();
        return {
          mode: eff.mode,
          premium: {
            model: eff.premium.model,
            voice: eff.premium.voice,
            daily_char_limit: eff.premium.daily_char_limit,
            today_chars: usage.premium_chars,
          },
          free: {
            provider: eff.free.provider,
            voice: eff.free.voice,
            today_chars: usage.free_chars,
          },
        };
      })()
    : null;

  return {
    config_path: config.configPath,
    state_dir: config.state_dir,
    daemon,
    outbox_pending: countOutboxPending(store),
    agents,
    channels: {
      discord: {
        enabled: Boolean(config.channels?.discord?.enabled),
        enabled_bindings: enabledDiscordBindings,
        total_bindings: discordBindings.length,
        dynamic_bindings: dynamicBindings.length,
      },
    },
    ...(voice ? { voice } : {}),
  };
}
