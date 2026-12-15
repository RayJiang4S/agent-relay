import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeChannelPermissions,
  DISCORD_APP_FLAG_MESSAGE_CONTENT,
  DISCORD_APP_FLAG_MESSAGE_CONTENT_LIMITED,
  DiscordChannelAdapter,
  missingChannelPermissions,
} from '../adapters/channel/discord.mjs';
import { getRuntimeAdapter } from '../adapters/runtime/registry.mjs';
import { expandPath } from './config.mjs';
import { resolveSecret } from './secrets.mjs';
import { RelayStateStore } from './state.mjs';

function commandExists(cmd) {
  const clean = String(cmd || '').trim();
  if (!clean) return false;
  const expanded = expandPath(clean);
  if (expanded.includes(path.sep) || expanded.includes('/')) {
    return fs.existsSync(expanded);
  }
  const res = spawnSync('which', [clean], { encoding: 'utf8' });
  return res.status === 0 && Boolean((res.stdout || '').trim());
}

const DEFAULT_SKILL_CANDIDATES = [
  '~/.codex/skills/agent-relay',
  '~/.gemini/config/skills/agent-relay',
  '~/.agents/skills/agent-relay',
];

const DEFAULT_PUSH_BIN = {
  'agy-cli': 'agy',
  'grok-cli': 'grok',
  'codex-queue': 'codex',
  'codex-exec': 'codex',
};

/**
 * Run non-destructive, read-only diagnostics across config, daemon, runtimes, skills, voice, and Discord bots/channels.
 */
export async function runDoctor({ config, configPath, repoRoot, apiBase, skillCandidates = DEFAULT_SKILL_CANDIDATES, commandExistsFn = commandExists } = {}) {
  const checks = [];
  const push = (id, category, status, detail) => {
    checks.push({ id, category, status, detail });
  };

  // 1. Config & storage
  if (configPath && fs.existsSync(configPath)) {
    push('config.file', 'config', 'ok', `readable (${configPath})`);
  } else {
    push('config.file', 'config', 'fail', `missing config file (${configPath || 'unspecified'})`);
  }

  const store = new RelayStateStore({
    stateDir: config.state_dir,
    attachmentDir: config.attachment_dir,
    attachmentRetentionDays: config.defaults?.attachment_retention_days ?? 7,
    quietStdout: true,
  });
  push(
    'config.storage',
    'config',
    'ok',
    `state_dir=${config.state_dir} attachment_dir=${config.attachment_dir} retention=${config.defaults?.attachment_retention_days ?? 7}d`
  );

  // 2. Daemon & Runtimes
  const hasExternalChannel = Boolean(config.channels?.discord?.enabled);
  const hasPushAgent = Object.values(config.agents || {}).some((agentCfg) => {
    try {
      return getRuntimeAdapter(agentCfg?.runtime || 'wait-queue').mode === 'push';
    } catch {
      return false;
    }
  });
  const needsDaemon = hasExternalChannel || Boolean(config.watchdog?.enabled) || hasPushAgent;
  const daemonSt = store.getDaemonStatus();
  push(
    'daemon.status',
    'runtime',
    daemonSt.alive ? 'ok' : needsDaemon ? 'warn' : 'ok',
    daemonSt.alive
      ? `running (pid=${daemonSt.pid})`
      : needsDaemon
        ? 'offline (run `agent-relay daemon`)'
        : 'not required (local peer-bus mode)'
  );

  let pullListening = 0;
  let pullOffline = 0;
  for (const [agentId, agentCfg] of Object.entries(config.agents || {})) {
    const rtName = agentCfg?.runtime || 'wait-queue';
    let runtime = null;
    try {
      runtime = getRuntimeAdapter(rtName);
    } catch {
      push(`runtime.agent.${agentId}`, 'runtime', 'fail', `unknown runtime "${rtName}"`);
      continue;
    }
    if (runtime.mode === 'push') {
      const bin = agentCfg?.runtime_options?.command || DEFAULT_PUSH_BIN[rtName] || '';
      const hasBin = commandExistsFn(bin);
      const pst = runtime.getStatus(agentId, agentCfg, store);
      const failNote = pst.consecutive_failures > 0 ? ` consecutive_failures=${pst.consecutive_failures}` : '';
      push(
        `runtime.agent.${agentId}`,
        'runtime',
        hasBin && pst.consecutive_failures === 0 ? 'ok' : hasBin ? 'warn' : 'fail',
        `runtime=${rtName} bin=${bin} (${hasBin ? 'found' : 'NOT FOUND'}) mode=${pst.mode}${failNote}`
      );
    } else {
      const st = store.getListenerStatus(agentId);
      if (st.alive) pullListening++;
      else pullOffline++;
    }
  }
  push(
    'runtime.wait_queue',
    'runtime',
    pullOffline === 0 ? 'ok' : 'warn',
    `listening=${pullListening} offline=${pullOffline}`
  );

  // 3. Skill symlink visibility
  const expectedSkillDir = path.resolve(repoRoot, 'skills/agent-relay');
  const linkedPaths = [];
  for (const cand of skillCandidates) {
    const full = expandPath(cand);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        const resolved = path.resolve(path.dirname(full), fs.readlinkSync(full));
        if (resolved === expectedSkillDir) {
          linkedPaths.push(full);
        }
      } else if (st.isDirectory() && fs.existsSync(path.join(full, 'SKILL.md'))) {
        linkedPaths.push(full);
      }
    } catch {}
  }
  push(
    'skill.symlink',
    'skill',
    linkedPaths.length > 0 ? 'ok' : 'warn',
    linkedPaths.length > 0
      ? `installed at ${linkedPaths.join(', ')}`
      : 'no active agent-relay skill symlink found (run `agent-relay install-skill`)'
  );

  // 4. Voice toolchain & key resolution
  if (config.voice?.enabled === false) {
    push('voice.config', 'voice', 'ok', 'disabled');
  } else {
    const hasFfmpeg = commandExistsFn('ffmpeg');
    const hasFfprobe = commandExistsFn('ffprobe');
    const hasEdge = commandExistsFn('edge-tts') || commandExistsFn('uvx');
    const binariesOk = hasFfmpeg && hasFfprobe;
    push(
      'voice.binaries',
      'voice',
      binariesOk ? (hasEdge ? 'ok' : 'warn') : hasExternalChannel ? 'fail' : 'warn',
      `ffmpeg=${hasFfmpeg ? 'ok' : 'missing'} ffprobe=${hasFfprobe ? 'ok' : 'missing'} edge-tts/uvx=${hasEdge ? 'ok' : 'missing'}${!hasExternalChannel && !binariesOk ? ' (no IM channel enabled; voice unused)' : ''}`
    );

    const voiceMode = String(config.voice?.mode || 'auto').toLowerCase();
    const apiKeyRef = String(config.voice?.premium?.api_key_ref || '').trim();
    if (voiceMode !== 'free' && apiKeyRef) {
      try {
        const secret = resolveSecret(apiKeyRef);
        push(
          'voice.premium_key',
          'voice',
          secret ? 'ok' : hasExternalChannel ? 'fail' : 'warn',
          secret
            ? `resolved (${apiKeyRef.split(':')[0]}) model=${config.voice?.premium?.model || 'gemini-3.8-flash-tts'}`
            : `resolved empty key (${apiKeyRef})`
        );
      } catch (err) {
        push('voice.premium_key', 'voice', hasExternalChannel ? 'fail' : 'warn', `failed to resolve ${apiKeyRef}: ${err?.message || err}`);
      }
    } else if (voiceMode !== 'free') {
      push('voice.premium_key', 'voice', 'warn', 'no premium api_key_ref configured (mode=auto will fall back to edge-tts)');
    }
  }

  // 5. Discord read-only live checks
  const discordCfg = config.channels?.discord;
  if (!discordCfg?.enabled) {
    push('discord.enabled', 'discord', 'ok', 'disabled');
  } else {
    const enabledBindings = (discordCfg.bindings || []).filter((b) => b && b.enabled !== false);
    if (enabledBindings.length === 0) {
      push('discord.bindings', 'discord', 'warn', 'discord enabled but no active bindings configured');
    } else {
      const adapter = new DiscordChannelAdapter();
      const byTokenRef = new Map();
      for (const b of enabledBindings) {
        const ref = String(b.bot_token_ref || '').trim();
        if (!byTokenRef.has(ref)) byTokenRef.set(ref, []);
        byTokenRef.get(ref).push(b);
      }

      const roleCache = new Map();
      const memberCache = new Map();

      for (const [tokenRef, groupBindings] of byTokenRef.entries()) {
        const groupLabel = groupBindings.map((b) => b.agent).join(',');
        if (!tokenRef) {
          push(`discord.bot.${groupLabel}`, 'discord', 'fail', 'missing bot_token_ref');
          continue;
        }

        let self = null;
        try {
          self = await adapter.getSelf({ config, tokenRef, ...(apiBase ? { apiBase } : {}) });
          push(`discord.auth.${self.id || groupLabel}`, 'discord', 'ok', `bot=${self.username || 'unknown'}(${self.id}) bindings=[${groupLabel}]`);
        } catch (err) {
          push(`discord.auth.${groupLabel}`, 'discord', 'fail', `token auth failed: ${err?.message || err}`);
          continue;
        }

        try {
          const app = await adapter.getApplication({ config, tokenRef, ...(apiBase ? { apiBase } : {}) });
          const flags = Number(app?.flags || 0);
          const hasContentIntent =
            (flags & (DISCORD_APP_FLAG_MESSAGE_CONTENT | DISCORD_APP_FLAG_MESSAGE_CONTENT_LIMITED)) !== 0;
          push(
            `discord.intent.${self.id || groupLabel}`,
            'discord',
            hasContentIntent ? 'ok' : 'fail',
            hasContentIntent
              ? `MESSAGE_CONTENT intent enabled (bot=${self.username || groupLabel})`
              : `MESSAGE_CONTENT privileged intent is OFF for bot=${self.username || groupLabel} (enable in Discord Developer Portal)`
          );
        } catch (err) {
          push(`discord.intent.${self.id || groupLabel}`, 'discord', 'warn', `unable to verify application intents: ${err?.message || err}`);
        }

        for (const b of groupBindings) {
          const cid = String(b.channel_id || '').trim();
          const checkId = `discord.channel.${b.agent}`;
          if (!cid) {
            push(checkId, 'discord', 'fail', 'missing channel_id');
            continue;
          }
          let ch = null;
          try {
            ch = await adapter.getChannel({ config, tokenRef, channelId: cid, ...(apiBase ? { apiBase } : {}) });
          } catch (err) {
            push(checkId, 'discord', 'fail', `channel ${cid} unreachable: ${err?.message || err}`);
            continue;
          }

          if (!ch?.guild_id) {
            push(checkId, 'discord', 'ok', `channel=${ch?.name || cid} (DM/non-guild)`);
            continue;
          }

          const gid = String(ch.guild_id);
          try {
            if (!roleCache.has(gid)) {
              roleCache.set(
                gid,
                await adapter.getGuildRoles({ config, tokenRef, guildId: gid, ...(apiBase ? { apiBase } : {}) })
              );
            }
            const mKey = `${gid}:${self.id}`;
            if (!memberCache.has(mKey)) {
              memberCache.set(
                mKey,
                await adapter.getGuildMember({
                  config,
                  tokenRef,
                  guildId: gid,
                  userId: self.id,
                  ...(apiBase ? { apiBase } : {}),
                })
              );
            }
            const effective = computeChannelPermissions({
              guildId: gid,
              botUserId: self.id,
              botRoleIds: memberCache.get(mKey)?.roles || [],
              guildRoles: roleCache.get(gid) || [],
              overwrites: ch.permission_overwrites || [],
            });
            const voiceCheck = config.voice?.enabled !== false;
            const { missingRequired, missingVoice } = missingChannelPermissions(effective, { checkVoice: voiceCheck });
            if (missingRequired.length > 0) {
              push(
                checkId,
                'discord',
                'fail',
                `#${ch.name || cid} (${cid}) missing required permissions: ${missingRequired.join(', ')}`
              );
            } else if (missingVoice) {
              push(
                checkId,
                'discord',
                'warn',
                `#${ch.name || cid} (${cid}) ok for text, missing SEND_VOICE_MESSAGES (voice bubble replies will fall back or fail)`
              );
            } else {
              push(checkId, 'discord', 'ok', `#${ch.name || cid} (${cid}) text+voice permissions verified`);
            }
          } catch (err) {
            push(
              checkId,
              'discord',
              'warn',
              `#${ch.name || cid} (${cid}) reachable, permission audit skipped (${err?.message || err})`
            );
          }
        }
      }
    }
  }

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };
  return {
    ok: summary.fail === 0,
    summary,
    checks,
  };
}
