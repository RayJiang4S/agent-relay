import { checkSameEngineOverrideCompatibility, classifySwitchConfirmation, detectEmbeddedEffort,
  isAgyOrchestratorModel } from '../../core/switch-catalog.mjs';
import { formatThreadPauseNotice, listAuthorizedThreadCandidates, resolveThreadEngineSelection } from '../../core/thread-preselect.mjs';
import crypto from 'node:crypto';
import { normalizeSlug } from '../../core/clones.mjs';
import fs from 'node:fs';
import { loadConfig } from '../../core/config.mjs';
import { createEnvelope } from '../../core/envelope.mjs';
import { MAIN_SESSION_KEY } from '../../core/session-routing.mjs';
import { authorizeHumanSender, isAudioAttachment, isVoiceMessage, shouldAcceptChannelMessage } from '../../core/policy.mjs';
import { resolveSecret } from '../../core/secrets.mjs';
import { ChannelAdapter } from '../interfaces.mjs';
import { DualTierVoiceRouter } from '../voice/router.mjs';
import {
  findEnabledParentBinding,
  claimInheritedThreadRoute,
  materializeManualThreadClone,
  threadOverrides,
  cleanupThreadState,
  groupBindingsByToken,
  matchDiscordInboundBindings,
  resolveAllDiscordBindings,
  resolveBotToken,
  resolveDiscordBinding,
} from './discord-bindings.mjs';
import { handleDiscordInteraction, isOwnerInteraction, syncGuildCommands } from './discord-interactions.mjs';
import { formatDiscordMarkdownText, formatDiscordOutbound } from './discord-tables.mjs';
import {
  buildPrivateChannelOverwrites,
  computeChannelPermissions,
  DISCORD_API,
  DISCORD_APP_FLAG_MESSAGE_CONTENT,
  DISCORD_APP_FLAG_MESSAGE_CONTENT_LIMITED,
  DISCORD_PERM_ADMIN,
  DISCORD_PERM_MEMBER_DEFAULT,
  DISCORD_PERM_SEND_VOICE,
  DISCORD_PERM_VIEW_CHANNEL,
  DISCORD_REQUIRED_TEXT_PERMS,
  DISCORD_VOICE_FLAG,
  discordRest,
  discordRestJson,
  discordRestMultipart,
  downloadAttachments,
  extractReplyContext,
  extractReplyDetail,
  formatDiscordHttpError,
  missingChannelPermissions,
  prependMentions,
  putBinaryWithRetry,
  resolveMentionUserIds,
  splitPlainChunks,
  trackedRest,
} from './discord-rest.mjs';

export async function resolveReplyDetail({
  msg, channelId, replyTo, token, store, rest = discordRest, apiBase = DISCORD_API, maxChars = 4000,
}) {
  if (replyTo && replyTo !== '-' && !msg.referenced_message) {
    let timer;
    try {
      const res = await Promise.race([
        trackedRest(store, rest, 'GET', `/channels/${channelId}/messages/${replyTo}`, token, undefined, 1, apiBase),
        new Promise(resolve => { timer = setTimeout(resolve, 2000); }),
      ]);
      if (res?.ok && res.data) msg = { ...msg, referenced_message: res.data };
    } catch {
      // A deleted or inaccessible reference must never drop the incoming message.
    } finally {
      clearTimeout(timer);
    }
  }
  return extractReplyDetail(msg, maxChars);
}

const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 10) | (1 << 15); // GUILDS | GUILD_MESSAGES | GUILD_MESSAGE_REACTIONS | MESSAGE_CONTENT
const THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);

export {
  DISCORD_APP_FLAG_MESSAGE_CONTENT,
  DISCORD_APP_FLAG_MESSAGE_CONTENT_LIMITED,
  DISCORD_PERM_ADMIN,
  DISCORD_PERM_MEMBER_DEFAULT,
  DISCORD_PERM_SEND_VOICE,
  DISCORD_PERM_VIEW_CHANNEL,
  DISCORD_REQUIRED_TEXT_PERMS,
  buildPrivateChannelOverwrites,
  cleanupThreadState,
  computeChannelPermissions,
  discordRest,
  discordRestJson,
  extractReplyContext,
  extractReplyDetail,
  groupBindingsByToken,
  matchDiscordInboundBindings,
  missingChannelPermissions,
  resolveAllDiscordBindings,
  resolveDiscordBinding,
  resolveMentionUserIds,
  splitPlainChunks,
};

const QUEUED_PUSH_TTL = 60 * 60 * 1000;

function reactionPath(channelId, msgId, emoji = '🟥') {
  return `/channels/${channelId}/messages/${msgId}/reactions/${encodeURIComponent(emoji)}`;
}

async function reactionRest(store, rest, method, endpoint, token, body, apiBase, { action, channelId, msgId, ignoreStatus } = {}) {
  try {
    const res = await trackedRest(store, rest, method, endpoint, token, body, 3, apiBase);
    if (!res?.ok && res?.status !== ignoreStatus) {
      store?.log?.(`DISCORD_PUSH_REACTION_ERR action=${action} channel=${channelId} msg_id=${msgId} status=${res?.status ?? 'unknown'}`);
    }
    return res;
  } catch (err) {
    store?.log?.(`DISCORD_PUSH_REACTION_ERR action=${action} channel=${channelId} msg_id=${msgId} status=error err=${err?.message || err}`);
    return null;
  }
}

export async function ackDiscordIngest({
  res, channelId, msgId, token, store, queuedPushMsgs, rest = discordRest, apiBase = DISCORD_API,
}) {
  const cid = String(channelId || '');
  const mid = String(msgId || '');
  if (queuedPushMsgs) {
    const cutoff = Date.now() - QUEUED_PUSH_TTL;
    for (const [k, v] of queuedPushMsgs) {
      if ((v?.at || 0) < cutoff) queuedPushMsgs.delete(k);
    }
  }

  if (res?.delivered === 'queued' && res?.status?.runtime_mode === 'push') {
    const qEntry = { token, queuedAdded: false, at: Date.now(), ready: null };
    queuedPushMsgs?.set(`${cid}:${mid}`, qEntry);
    qEntry.ready = reactionRest(
      store, rest, 'PUT', reactionPath(cid, mid, '⏳') + '/@me',
      token, undefined, apiBase, { action: 'add_queued', channelId: cid, msgId: mid }
    ).then((r) => {
      if (r?.ok) qEntry.queuedAdded = true;
      return r;
    });
    await qEntry.ready;
    return { mode: 'queued_push', ok: Boolean(qEntry.queuedAdded) };
  }

  const awake = Boolean(res?.status?.alive);
  const emoji = encodeURIComponent(awake ? '👀' : '⏸️');
  try {
    await trackedRest(store, rest, 'PUT', `/channels/${cid}/messages/${mid}/reactions/${emoji}/@me`, token, undefined, 3, apiBase);

    if (!awake) {
      await trackedRest(store, rest, 'POST', `/channels/${cid}/messages`, token, {
        content:
          '⏸️ Target live session is not currently armed (app may have restarted). Message is safely queued and will be processed automatically once the listener re-arms.',
        message_reference: { message_id: mid, fail_if_not_exists: false },
        allowed_mentions: { replied_user: false },
      }, 3, apiBase);
    }
    return { mode: awake ? 'awake' : 'offline', ok: true };
  } catch (err) {
    store?.log?.(`DISCORD_ACK_ERROR channel=${cid} ${err?.message || err}`);
    return { mode: awake ? 'awake' : 'offline', ok: false };
  }
}

export async function handleDiscordReactionAdd({
  payload, botUserId, tokenRefs, initConfig, store, activePushRuns, rest = discordRest, apiBase,
}) {
  if (String(payload?.emoji?.name || '') !== '🟥') return;
  const userId = String(payload.user_id || '');
  if (!userId || userId === String(botUserId)) return;
  let liveCfg = initConfig;
  if (initConfig?.configPath) {
    try { liveCfg = loadConfig(initConfig.configPath); } catch { liveCfg = {}; }
  }
  if (!isOwnerInteraction(liveCfg, userId)) return;
  const channelId = String(payload.channel_id || '');
  const msgId = String(payload.message_id || '');
  const key = `${channelId}:${msgId}`;
  const entry = activePushRuns.get(key);
  if (!entry || !tokenRefs?.has(entry.tokenRef) || !entry.run.abort()) return;
  activePushRuns.delete(key);

  // A fast click can overtake the bot's initial PUT.
  await entry.ready;
  const sendReaction = (method, path, body, action, ignoreStatus) =>
    reactionRest(store, rest, method, path, entry.token, body, apiBase, { action, channelId, msgId, ignoreStatus });
  const red = reactionPath(channelId, msgId);
  const removed = await sendReaction('DELETE', red, undefined, 'clear_red', 403);
  if (removed?.status === 403) await sendReaction('DELETE', red + '/@me', undefined, 'clear_self_red');
  await sendReaction('PUT', reactionPath(channelId, msgId, '⏹️') + '/@me', undefined, 'add_stop');
  await sendReaction('POST', `/channels/${channelId}/messages`, {
    content: '⏹️ 已停止，前面那段话已替你留着，直接说怎么改就行。',
    message_reference: { message_id: msgId, fail_if_not_exists: false },
    allowed_mentions: { parse: [], replied_user: false },
  }, 'confirm_stop');
}

function buildThreadPickerButtons(candidates, { route = null, customIdPrefix }) {
  const buttons = [];
  const add = (choice, label, style) => buttons.push({
    type: 2, style, label: label.slice(0, 80), custom_id: `${customIdPrefix}:${choice}`,
  });
  if (route?.action === 'confirm_high_cost') {
    const neutral = route.is_high_cost === false;
    add('approve_high_cost', neutral ? '✅ 确认编排并执行' : '✅ 授权高耗并执行', 3);
  }
  for (const c of candidates) {
    add(c.choice, c.choice === 'default' ? `✅ ${c.label}` : c.label, c.choice === 'default' ? 3 : 1);
  }
  return { buttons, add };
}

function threadChoiceCard(config, ownerId, parentBinding, threadId, {
  route = null, hasVoice = false, hasText = false, hasAttachments = false, requestedCwd = '',
} = {}) {
  const candidates = listAuthorizedThreadCandidates({ config, ownerId, parentBinding, requestedCwd });
  const { buttons, add } = buildThreadPickerButtons(candidates, {
    route,
    customIdPrefix: `relay:thread:pick:${threadId}`,
  });
  const savedWhat = hasVoice && !hasText && !hasAttachments
    ? '语音'
    : hasVoice && hasAttachments
      ? '语音与附件'
      : hasAttachments
        ? '消息与附件'
        : '消息';
  let body;
  if (route && !route.ok) {
    const notice = formatThreadPauseNotice(route, {
      ownerId,
      ownerName: config?.agents?.[ownerId]?.name,
      trustDomain: config?.agents?.[ownerId]?.trust_domain,
    });
    const extra = buttons.length
      ? `已保留${savedWhat}，请点选授权执行或取消。`
      : `已保留${savedWhat}。`;
    body = `${notice} ${extra}`;
  } else {
    body = buttons.length
      ? `已保留${savedWhat}，请选择本子区的引擎。`
      : `${formatThreadPauseNotice(resolveThreadEngineSelection({ config, ownerId, parentBinding, requestedCwd }), { ownerId })} 已保留${savedWhat}。`;
  }
  add('cancel', `❌ 取消本次${savedWhat}`, 4);
  const components = [];
  while (buttons.length) components.push({ type: 1, components: buttons.splice(0, 5) });
  return { body, components, candidateCount: candidates.length };
}

export class DiscordChannelAdapter extends ChannelAdapter {
  constructor() {
    super('discord');
    this._stopFns = [];
    this._activePushRuns = new Map();
    this._queuedPushMsgs = new Map();
    this._channelGuilds = new Map();
  }

  async start({ config, store, deliver, triggerOutbox }) {
    const discordCfg = config.channels?.discord;
    if (!discordCfg || !discordCfg.enabled) return;

    const groups = groupBindingsByToken(discordCfg.bindings);
    for (const group of groups) {
      this._startTokenGroup(group, config, store, deliver, { triggerOutbox });
    }
  }

  async registerPushRun({ config, store, run, apiBase, rest = discordRest }) {
    const { channelId, msgId } = run;
    const binding = resolveDiscordBinding(config, run.agentId, channelId, store);
    if (!binding?.bot_token_ref || binding.enabled === false) return;
    const tokenRef = binding.bot_token_ref;
    const token = resolveSecret(tokenRef);
    if (!token) return;
    const entry = { run, token, tokenRef, channelId, msgId, redAdded: false };
    this._activePushRuns.set(`${channelId}:${msgId}`, entry);
    const batchIds = Array.isArray(run.batchMsgIds) && run.batchMsgIds.length ? run.batchMsgIds : [msgId];
    entry.ready = (async () => {
      for (const id of batchIds) {
        const mid = String(id);
        const qKey = `${channelId}:${mid}`;
        const queued = this._queuedPushMsgs.get(qKey);
        if (!queued) continue;
        this._queuedPushMsgs.delete(qKey);
        try { await queued.ready; } catch {}
        const qToken = queued.token || token;
        if (queued.queuedAdded) {
          await reactionRest(store, rest, 'DELETE', reactionPath(channelId, mid, '⏳') + '/@me',
            qToken, undefined, apiBase, { action: 'remove_queued', channelId, msgId: mid });
        }
        await reactionRest(store, rest, 'PUT', reactionPath(channelId, mid, '👀') + '/@me',
          qToken, undefined, apiBase, { action: 'add_seen', channelId, msgId: mid });
      }
      const res = await reactionRest(store, rest, 'PUT', reactionPath(channelId, msgId) + '/@me',
        token, undefined, apiBase, { action: 'add_red', channelId, msgId });
      if (res?.ok) entry.redAdded = true;
      return res;
    })();
    await entry.ready;
  }

  async finishPushRun({ store, run, aborted, apiBase, rest = discordRest }) {
    const { channelId, msgId } = run;
    const key = `${channelId}:${msgId}`;
    const entry = this._activePushRuns.get(key);
    if (entry?.run !== run) return;
    this._activePushRuns.delete(key);
    if (aborted) return;
    await entry.ready;
    if (this._activePushRuns.has(key) || !entry.redAdded) return;
    await reactionRest(store, rest, 'DELETE', reactionPath(channelId, msgId) + '/@me',
      entry.token, undefined, apiBase, { action: 'remove_red', channelId, msgId });
  }

  stop() {
    this._activePushRuns.clear();
    this._queuedPushMsgs.clear();
    this._channelGuilds.clear();
    for (const fn of this._stopFns) {
      try { fn(); } catch {}
    }
    this._stopFns = [];
  }

  _startTokenGroup(group, initConfig, store, deliver, { triggerOutbox, rest = discordRest } = {}) {
    const pauses = new Map();
    const inbound = new Map();
    const { token, tokenRefs, bindings } = group;
    const groupTags = bindings.map((b) => `${b.agent}:${b.channel_id}`).join(',');
    const channelLabels = bindings.map((b) => `${b.label || `discord:#${b.agent}`}(${b.channel_id})`);

    let ws = null;
    let hb = null;
    let hbInitTimer = null;
    let reconnectTimer = null;
    let stopped = false;
    let seq = null;
    let sessionId = null;
    let resumeGatewayUrl = null;
    let awaitingAck = false;
    let botUserId = null;
    let retryMs = 2000;
    const threadParentCache = new Map();
    const channelGuildMap = this._channelGuilds;
    const unknownChannelNegativeCache = new Map();

    const stopHb = () => {
      if (hbInitTimer) {
        clearTimeout(hbInitTimer);
        hbInitTimer = null;
      }
      if (hb) {
        clearInterval(hb);
        hb = null;
      }
    };

    this._stopFns.push(() => {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      stopHb();
      if (ws) {
        try { ws.close(); } catch {}
      }
    });

    const connect = () => {
      if (stopped) return;
      const wsUrl = sessionId && resumeGatewayUrl ? resumeGatewayUrl : GATEWAY_URL;
      ws = new WebSocket(wsUrl);

      ws.addEventListener('message', async (event) => {
        let release;
        try {
          let payload;
          try { payload = JSON.parse(String(event.data)); } catch { return; }
          if (payload.s !== null && payload.s !== undefined) seq = payload.s;

          if (payload.op === 10) {
            const interval = payload.d?.heartbeat_interval || 41250;
            stopHb();
            awaitingAck = false;
            const sendBeat = () => {
              if (!ws || ws.readyState !== WebSocket.OPEN) return;
              if (awaitingAck) {
                store.log(`DISCORD_ZOMBIE_HEARTBEAT bindings=[${groupTags}] closing_ws`);
                stopHb();
                try { ws.close(4000); } catch {}
                return;
              }
              awaitingAck = true;
              ws.send(JSON.stringify({ op: 1, d: seq }));
            };
            const jitterMs = Math.max(1000, Math.floor(interval * (0.2 + 0.6 * Math.random())));
            hbInitTimer = setTimeout(() => {
              hbInitTimer = null;
              sendBeat();
              hb = setInterval(sendBeat, interval);
            }, jitterMs);
            if (sessionId && seq !== null) {
              ws.send(JSON.stringify({
                op: 6,
                d: { token, session_id: sessionId, seq },
              }));
            } else {
              ws.send(JSON.stringify({
                op: 2,
                d: {
                  token,
                  intents: INTENTS,
                  properties: { os: process.platform, browser: 'agent-relay', device: 'host' },
                },
              }));
            }
          } else if (payload.op === 11) {
            awaitingAck = false;
          } else if (payload.op === 1) {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 1, d: seq }));
          } else if (payload.op === 7) {
            stopHb();
            try { ws.close(); } catch {}
          } else if (payload.op === 9) {
            if (!payload.d) {
              sessionId = null;
              seq = null;
              resumeGatewayUrl = null;
            }
            stopHb();
            try { ws.close(); } catch {}
          } else if (payload.op === 0 && payload.t === 'READY') {
            retryMs = 2000;
            const uname = payload.d?.user?.username || 'unknown';
            botUserId = payload.d?.user?.id ? String(payload.d.user.id) : null;
            sessionId = payload.d?.session_id ? String(payload.d.session_id) : null;
            resumeGatewayUrl = payload.d?.resume_gateway_url
              ? `${String(payload.d.resume_gateway_url).replace(/\/+$/, '')}/?v=10&encoding=json`
              : null;
            store.log(`DISCORD_READY bot=${uname}(${botUserId || '-'}) channels=[${channelLabels.join(', ')}]`);
          } else if (payload.op === 0 && payload.t === 'RESUMED') {
            retryMs = 2000;
            store.log(`DISCORD_RESUMED channels=[${channelLabels.join(', ')}]`);
          } else if (payload.op === 0 && payload.t === 'GUILD_CREATE') {
            const gid = payload.d?.id ? String(payload.d.id) : '';
            if (gid) {
              for (const ch of payload.d?.channels || []) {
                if (ch?.id) channelGuildMap.set(String(ch.id), gid);
              }
            }
            for (const th of payload.d?.threads || []) {
              if (gid && th?.id) channelGuildMap.set(String(th.id), gid);
              if (th?.id && th?.parent_id) {
                threadParentCache.set(String(th.id), {
                  parentId: String(th.parent_id),
                  type: Number(th.type || 11),
                  archived: Boolean(th.thread_metadata?.archived),
                  ...(th.name ? { name: String(th.name) } : {}),
                });
              }
            }
          } else if (payload.op === 0 && payload.t === 'THREAD_CREATE') {
            const th = payload.d;
            if (th?.id && th?.parent_id) {
              const tid = String(th.id);
              unknownChannelNegativeCache.delete(tid);
              threadParentCache.set(tid, {
                parentId: String(th.parent_id),
                type: Number(th.type || 11),
                archived: Boolean(th.thread_metadata?.archived),
                ...(th.name ? { name: String(th.name) } : {}),
              });
            }
          } else if (payload.op === 0 && payload.t === 'THREAD_UPDATE') {
            const th = payload.d;
            if (th?.id) {
              const tid = String(th.id);
              if (th.parent_id) {
                threadParentCache.set(tid, {
                  parentId: String(th.parent_id),
                  type: Number(th.type || 11),
                  archived: Boolean(th.thread_metadata?.archived),
                  ...(th.name ? { name: String(th.name) } : {}),
                });
              }
              if (th.thread_metadata && store) {
                const { archived, locked } = th.thread_metadata;
                await store.setThreadDormancy?.({ threadId: tid, archived, locked });
              }
            }
          } else if (payload.op === 0 && payload.t === 'MESSAGE_REACTION_ADD') {
            await handleDiscordReactionAdd({
              payload: payload.d, botUserId, tokenRefs, initConfig, store, activePushRuns: this._activePushRuns,
            });
          } else if (payload.op === 0 && payload.t === 'MESSAGE_CREATE') {
            const msg = payload.d;
            if (!msg || !msg.author || msg.author.bot) return;
            const channelId = String(msg.channel_id);

            // Keep attachment downloads in arrival order within each channel.
            const previous = inbound.get(channelId);
            const pending = Promise.withResolvers();
            inbound.set(channelId, pending.promise);
            release = () => {
              if (inbound.get(channelId) === pending.promise) inbound.delete(channelId);
              pending.resolve();
            };
            await previous;

            // Hot-reload config & dynamic Thread bindings on each inbound message without daemon restart
            let liveCfg = initConfig;
            try { liveCfg = loadConfig(initConfig.configPath); } catch {}
            const staticLive = Array.isArray(liveCfg.channels?.discord?.bindings)
              ? liveCfg.channels.discord.bindings
              : bindings;
            const dynamicLive = store && typeof store.readDynamicBindings === 'function'
              ? store.readDynamicBindings()
              : [];
            const allLiveBindings = [...staticLive, ...dynamicLive];

            let matchedEntries = matchDiscordInboundBindings({
              channelId,
              tokenRefs,
              allLiveBindings,
              threadParentCache,
            });
            // Lazy one-shot REST lookup for unarchived/older threads or Forum posts when parent inheritance is enabled
            if (
              matchedEntries.length === 0 &&
              !threadParentCache.has(channelId) &&
              allLiveBindings.some(
                (b) => b && b.enabled !== false && b.inherit_parent_threads === true && tokenRefs.has(b.bot_token_ref)
              )
            ) {
              const negTs = unknownChannelNegativeCache.get(channelId) || 0;
              if (Date.now() - negTs > 5 * 60 * 1000) {
                try {
                  const chRes = await trackedRest(store, discordRest, 'GET', `/channels/${channelId}`, token);
                  if (
                    chRes.ok &&
                    chRes.data?.parent_id &&
                    (THREAD_CHANNEL_TYPES.has(Number(chRes.data.type)) || Boolean(chRes.data.thread_metadata))
                  ) {
                    threadParentCache.set(channelId, {
                      parentId: String(chRes.data.parent_id),
                      type: Number(chRes.data.type || 11),
                      archived: Boolean(chRes.data.thread_metadata?.archived),
                      ...(chRes.data.name ? { name: String(chRes.data.name) } : {}),
                    });
                    matchedEntries = matchDiscordInboundBindings({
                      channelId,
                      tokenRefs,
                      allLiveBindings,
                      threadParentCache,
                    });
                  } else if (chRes.ok) {
                    unknownChannelNegativeCache.set(channelId, Date.now());
                  }
                } catch {}
              }
            }
            if (matchedEntries.length === 0) return;

            let replyDetail;
            for (const { binding: liveBinding, inheritedFromParent, parentChannelId } of matchedEntries) {
              let targetAgent = String(liveBinding.agent);
              const baseLabel = liveBinding.label || `discord:#${targetAgent}`;
              const isThreadMsg =
                Boolean(liveBinding.clone_id || liveBinding.parent_channel_id) ||
                inheritedFromParent ||
                threadParentCache.has(channelId) ||
                Boolean(liveBinding.is_thread);
              const label = inheritedFromParent ? `${baseLabel}/thread` : baseLabel;

              const auth = authorizeHumanSender(liveCfg, msg.author.id, targetAgent, liveBinding);
              if (!auth.ok) continue;

              if (!shouldAcceptChannelMessage(msg, liveBinding, botUserId, auth.user)) continue;

              if (isThreadMsg) await store.setThreadDormancy?.({ threadId: channelId });
              const parentCfg = liveCfg.agents[targetAgent];
              const opts = parentCfg?.runtime_options || {};
              const shared = liveBinding.thread_isolation === 'shared' || opts.thread_isolation === 'shared';
              let overrides = {
                ...(liveBinding.cwd ? { cwd: liveBinding.cwd } : {}),
                ...(liveBinding.model ? { model: liveBinding.model } : {}),
                ...(liveBinding.reasoning_effort ? { reasoning_effort: liveBinding.reasoning_effort } : {}),
                ...(liveBinding.orchestrator_planner ? { orchestrator_planner: liveBinding.orchestrator_planner } : {}),
              };
              const voiceInput = isVoiceMessage(msg);
              const transcript = String(msg.meta?.voice_transcript || '').trim();
              const savedAttachments = await downloadAttachments(
                liveCfg.attachment_dir,
                channelId,
                msg.id,
                msg.attachments,
                store
              );
              const replyTo = msg.message_reference?.message_id
                ? String(msg.message_reference.message_id)
                : '-';
              if (replyDetail === undefined) {
                replyDetail = await resolveReplyDetail({ msg, channelId, replyTo, token, store });
              }
              const quote = {};
              if (replyDetail) {
                const { text, author } = replyDetail;
                if (!text.includes('\n') && text.length <= 80) {
                  const snippet = text.replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim();
                  quote.reply_to_ctx = author ? `${author}:"${snippet}"` : `"${snippet}"`;
                } else {
                  quote.reply_to_full = text;
                  quote.reply_to_author = author;
                }
              }

              const isolated = inheritedFromParent && !shared;
              const clone = isolated && store.findCloneByThread?.(channelId);
              const existingPending = isolated && !clone ? store.readPendingThreadTurn?.(channelId) : null;
              const firstMessageText = String(msg.content || '').trim() || transcript;
              const voiceNeedsChoice = isolated && !clone && !store.readThreadRoute?.(channelId) &&
                voiceInput && !String(msg.content || '').trim() && !transcript &&
                liveBinding.voice_first_turn !== 'inherit_default' && opts.voice_first_turn !== 'inherit_default';
              let retain = Boolean(existingPending) || voiceNeedsChoice;
              let retainedRoute = null;
              if (clone) {
                if (clone.owner !== liveBinding.agent) continue;
                targetAgent = clone.runtime_agent;
                overrides = {
                  ...overrides,
                  ...(clone.cwd ? { cwd: clone.cwd } : {}),
                  ...(clone.model ? { model: clone.model } : {}),
                  ...(clone.reasoning_effort ? { reasoning_effort: clone.reasoning_effort } : {}),
                  ...(clone.orchestrator_planner ? { orchestrator_planner: clone.orchestrator_planner } : {}),
                };
              } else if (isolated && !retain) {
                const ownerId = targetAgent;
                const route = claimInheritedThreadRoute({
                  store, config: liveCfg, ownerId, parentBinding: liveBinding, threadId: channelId,
                  firstMessageText,
                });
                if (!route.ok) {
                  store.log('DISCORD_THREAD_PAUSE ' + JSON.stringify({ ownerId, channelId,
                    reason: route.reason || route.action, action: route.action, code: 'wait_queue_thread_isolation_required' }));
                  const cardCandidates = listAuthorizedThreadCandidates({
                    config: liveCfg, store, ownerId, parentBinding: liveBinding,
                  });
                  if (route.action === 'confirm_high_cost' || cardCandidates.length > 0 || voiceInput) {
                    retain = true;
                    retainedRoute = route;
                  } else {
                    const key = JSON.stringify([ownerId, channelId, route.reason || route.action]);
                    const now = Date.now();
                    for (const [k, until] of pauses) if (until <= now) pauses.delete(k);
                    if (!pauses.has(key)) {
                      pauses.set(key, now + 60_000);
                      const body = formatThreadPauseNotice(route, { ownerId, ownerName: parentCfg?.name,
                        trustDomain: parentCfg?.trust_domain });
                      const replyToMsg = String(msg.id);
                      if (typeof store.enqueueOutbox === 'function') {
                        store.enqueueOutbox({ channel: 'discord', agent: ownerId, channelId, replyTo: replyToMsg, body, plain: true });
                        triggerOutbox?.();
                      } else if (token) {
                        await trackedRest(store, rest, 'POST', `/channels/${channelId}/messages`, token, {
                          content: body, message_reference: { message_id: replyToMsg }, allowed_mentions: { parse: [] },
                        });
                      }
                    }
                    continue;
                  }
                } else {
                  targetAgent = route.runtime_agent;
                  overrides = { ...overrides, ...threadOverrides(route) };
                  await materializeManualThreadClone({
                    store,
                    config: liveCfg,
                    ownerId,
                    parentBinding: liveBinding,
                    threadId: channelId,
                    parentChannelId,
                    threadName: threadParentCache.get(channelId)?.name || '',
                    route,
                  });
                }
              }

              const audioAtt = Array.isArray(msg.attachments) ? msg.attachments.find(isAudioAttachment) : null;
              const voiceDurationSecs =
                audioAtt && Number.isFinite(Number(audioAtt.duration_secs))
                  ? Math.round(Number(audioAtt.duration_secs) * 100) / 100
                  : undefined;

              const replyOwner = String(
                clone?.parent_agent ||
                liveBinding.parent_agent ||
                (inheritedFromParent ? liveBinding.agent : '')
              ).trim();

              const envelope = createEnvelope({
                channel: label,
                source_type: 'human',
                sender: {
                  id: String(msg.author.id),
                  name: auth.user.name || msg.author.username || 'user',
                  role: auth.user.role || 'user',
                  soft_hint: auth.user.soft_hint,
                },
                target: targetAgent,
                kind: 'message',
                ...(isThreadMsg ? { thread_id: liveBinding.thread_id || `discord:thread:${channelId}` } : {}),
                msg_id: String(msg.id),
                reply_to: replyTo,
                content: String(msg.content || '').trim(),
                attachments: savedAttachments,
                meta: {
                  discord_channel_id: channelId,
                  session_key: isThreadMsg ? liveBinding.thread_id || `discord:thread:${channelId}` : MAIN_SESSION_KEY,
                  ...(Object.keys(overrides).length ? { runtime_overrides: overrides } : {}),
                  ...(parentChannelId ? { discord_parent_channel_id: parentChannelId } : {}),
                  ...(inheritedFromParent ? { inherited_from_parent: true } : {}),
                  ...(replyOwner && replyOwner !== targetAgent
                    ? { discord_reply_agent: replyOwner } : {}),
                  ...(transcript && { voice_transcript: transcript }),
                  input_mode: voiceInput ? 'voice' : 'text',
                  ...quote,
                  ...(voiceDurationSecs !== undefined ? { voice_duration_secs: voiceDurationSecs } : {}),
                },
              });

              if (retain) {
                const ownerId = String(liveBinding.agent);
                const saved = store.savePendingThreadTurn(channelId, {
                  envelope,
                  ownerId,
                  channelId,
                  parentChannelId,
                  threadName: threadParentCache.get(channelId)?.name || '',
                  parentBinding: liveBinding,
                  msgId: String(msg.id),
                  firstMessageText,
                  ...(retainedRoute ? { blockedRoute: retainedRoute } : {}),
                });
                const key = JSON.stringify([ownerId, channelId, saved.msgId]);
                const now = Date.now();
                for (const [k, until] of pauses) if (until <= now) pauses.delete(k);
                if (!pauses.has(key)) {
                  const { body, components } = threadChoiceCard(liveCfg, ownerId, liveBinding, channelId, {
                    route: retainedRoute,
                    hasVoice: voiceInput,
                    hasText: Boolean(firstMessageText),
                    hasAttachments: savedAttachments.length > 0,
                  });
                  if (typeof store.enqueueOutbox === 'function') {
                    store.enqueueOutbox({ channel: 'discord', agent: ownerId, channelId, replyTo: saved.msgId,
                      body, components, plain: true });
                    triggerOutbox?.();
                  } else if (token) {
                    await trackedRest(store, rest, 'POST', `/channels/${channelId}/messages`, token, {
                      content: body, components, message_reference: { message_id: saved.msgId }, allowed_mentions: { parse: [] },
                    });
                  }
                  pauses.set(key, now + 60_000);
                }
                continue;
              }
              const res = await deliver(envelope, liveCfg);
              store.recordMetric?.('discord_in', 1, { agent: targetAgent });
              store.log(
                `DISCORD_INGEST agent=${targetAgent} from=${auth.user.name}(${auth.user.role}) mode=${voiceInput ? 'voice' : 'text'} msg_id=${msg.id}${isThreadMsg ? ` thread=${channelId}` : ''} delivered=${res.delivered}`
              );
              await ackDiscordIngest({
                res,
                channelId,
                msgId: String(msg.id),
                token,
                store,
                queuedPushMsgs: this._queuedPushMsgs,
                rest,
              });
            }
          } else if (payload.op === 0 && payload.t === 'THREAD_DELETE') {
            const threadId = payload.d?.id ? String(payload.d.id) : '';
            if (threadId) {
              threadParentCache.delete(threadId);
              if (store) {
                await cleanupThreadState({ store, threadId, reason: 'THREAD_DELETE' });
              }
            }
          } else if (payload.op === 0 && (payload.t === 'CHANNEL_CREATE' || payload.t === 'CHANNEL_UPDATE')) {
            if (payload.d?.id && payload.d?.guild_id) {
              channelGuildMap.set(String(payload.d.id), String(payload.d.guild_id));
            }
          } else if (payload.op === 0 && payload.t === 'INTERACTION_CREATE') {
            handleDiscordInteraction({
              interaction: payload.d, deliver, botBindings: bindings,
              channelGuilds: channelGuildMap,
              initConfig,
              token,
              store,
              apiBase: DISCORD_API,
              rest: discordRest,
            }).catch((err) => {
              const cause = err?.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
              store.log(`DISCORD_INTERACTION_ERR bindings=[${groupTags}] ${err?.message || err}${cause}`);
            });
          }
        } catch (err) {
          const cause = err?.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
          store.recordMetric?.('discord_error', 1);
          store.log(`DISCORD_MSG_ERROR bindings=[${groupTags}] ${err?.message || err}${cause}`);
        } finally { release?.(); }
      });

      ws.addEventListener('close', (ev) => {
        stopHb();
        if (stopped) return;
        store.recordMetric?.('discord_ws_close', 1);
        store.log(`DISCORD_CLOSED bindings=[${groupTags}] code=${ev.code} reconnect_in=${retryMs}ms`);
        reconnectTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 30000);
      });

      ws.addEventListener('error', (err) => {
        store.recordMetric?.('discord_ws_err', 1);
        store.recordMetric?.('discord_error', 1);
        store.log(`DISCORD_ERROR bindings=[${groupTags}] ${err?.message || 'ws_error'}`);
      });
    };

    connect();
  }

  async send({ config, store = null, agent, channelId = '', body = '', replyTo, react, plain = true, title = '', attachments = [], mentions = [], components = [], apiBase = DISCORD_API }) {
    const binding = resolveDiscordBinding(config, agent, channelId, store);
    if (!binding) {
      throw new Error(`no Discord binding configured for agent=${agent}${channelId ? ` channel_id=${channelId}` : ''}`);
    }
    const token = resolveSecret(binding.bot_token_ref);
    const resolvedChannelId = String(channelId || binding.channel_id);
    const attachList = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    const pingOnReply = binding.ping_on_reply !== false;
    const explicitMentions = resolveMentionUserIds(config, mentions);
    const effectiveMentions =
      explicitMentions.length > 0
        ? explicitMentions
        : (!replyTo && Array.isArray(binding.default_mention_users)
            ? resolveMentionUserIds(config, binding.default_mention_users)
            : []);

    const postMsg = async (payload, files) => {
      if (files && files.length > 0) {
        return trackedRest(store, discordRestMultipart, 'POST', `/channels/${resolvedChannelId}/messages`, token, payload, files, 3, apiBase);
      }
      return trackedRest(store, discordRest, 'POST', `/channels/${resolvedChannelId}/messages`, token, payload, 3, apiBase);
    };

    const tableCfg = config?.channels?.discord?.table_format || {};
    const tableEnabled = tableCfg.enabled !== false;
    let formatted = { text: String(body || ''), imagePaths: [], cleanup: () => {} };
    if (tableEnabled && body) {
      try {
        formatted = await formatDiscordOutbound(String(body), {
          renderImages: tableCfg.render_images !== false && attachList.length < 10,
          maxImages: Math.min(Math.max(0, Number(tableCfg.max_images ?? 2)), Math.max(0, 10 - attachList.length)),
          timeoutMs: Number(tableCfg.timeout_ms ?? 2500),
          ...(tableCfg.total_timeout_ms !== undefined ? { totalTimeoutMs: Number(tableCfg.total_timeout_ms) } : {}),
          ...(tableCfg.max_render_attempts !== undefined ? { maxRenderAttempts: Number(tableCfg.max_render_attempts) } : {}),
          ...(tableCfg.magick_bin !== undefined ? { magickBin: tableCfg.magick_bin } : {}),
          ...(tableCfg.font_path !== undefined ? { fontPath: tableCfg.font_path } : {}),
        });
      } catch (err) {
        store?.log?.(`DISCORD_TABLE_FORMAT_ERR agent=${agent} ${err?.message || err}`);
        formatted = { text: String(body || ''), imagePaths: [], cleanup: () => {} };
      }
    }
    const allAttachList = [...attachList, ...(formatted.imagePaths || [])];

    const sentIds = [];
    try {
      if (plain) {
        const fullText = title ? (formatted.text ? `**${title}**\n${formatted.text}` : `**${title}**`) : formatted.text;
        const textWithMentions = prependMentions(fullText, effectiveMentions);
        const chunks = textWithMentions ? splitPlainChunks(textWithMentions, 1900) : [''];
        for (let i = 0; i < chunks.length; i++) {
          const payload = chunks[i] ? { content: chunks[i] } : {};
          if (i === 0) {
            if (replyTo) {
              payload.message_reference = { message_id: String(replyTo), fail_if_not_exists: false };
              payload.allowed_mentions = { parse: ['users'], replied_user: pingOnReply };
            } else if (effectiveMentions.length > 0) {
              payload.allowed_mentions = { parse: ['users'] };
            }
          }
          if (components.length && i === chunks.length - 1) payload.components = components;
          const res = await postMsg(payload, i === 0 ? allAttachList : []);
          if (!res.ok) throw new Error(`Discord API HTTP ${res.status}: ${res.raw.slice(0, 180)}`);
          sentIds.push(String(res.data.id || ''));
        }
      } else {
        const bodyText = formatted.text;
        let head = bodyText;
        let tail = '';
        if (bodyText.length > 3900) {
          let cut = bodyText.lastIndexOf('\n\n', 3900);
          if (cut < 1800) cut = bodyText.lastIndexOf('\n', 3900);
          if (cut < 1800) cut = 3900;
          head = bodyText.slice(0, cut).trimEnd();
          tail = bodyText.slice(cut).replace(/^\n+/, '');
        }
        const payload = {
          embeds: [{
            title: (title || 'Notification').slice(0, 250),
            description: head,
            color: 0x2ecc71,
            timestamp: new Date().toISOString(),
          }],
        };
        if (effectiveMentions.length > 0) {
          payload.content = effectiveMentions.map((id) => `<@${id}>`).join(' ');
        }
        if (replyTo) {
          payload.message_reference = { message_id: String(replyTo), fail_if_not_exists: false };
          payload.allowed_mentions = { parse: ['users'], replied_user: pingOnReply };
        } else if (effectiveMentions.length > 0) {
          payload.allowed_mentions = { parse: ['users'] };
        }
        if (components.length && !tail) payload.components = components;
        const res = await postMsg(payload, allAttachList);
        if (!res.ok) throw new Error(`Discord API HTTP ${res.status}: ${res.raw.slice(0, 180)}`);
        sentIds.push(String(res.data.id || ''));

        if (tail) {
          const tailChunks = splitPlainChunks(tail, 1900);
          for (let i = 0; i < tailChunks.length; i++) {
            const extraPayload = { content: tailChunks[i] };
            if (components.length && i === tailChunks.length - 1) extraPayload.components = components;
            const extraRes = await postMsg(extraPayload, []);
            if (!extraRes.ok) throw new Error(`Discord API HTTP ${extraRes.status}: ${extraRes.raw.slice(0, 180)}`);
            sentIds.push(String(extraRes.data.id || ''));
          }
        }
      }
    } finally {
      try { formatted.cleanup?.(); } catch {}
    }

    let reacted = '';
    if (react && replyTo) {
      const emoji = encodeURIComponent(react);
      const r = await trackedRest(store, discordRest, 'PUT', `/channels/${resolvedChannelId}/messages/${replyTo}/reactions/${emoji}/@me`, token, undefined, 2, apiBase);
      reacted = r.ok ? react : `FAILED(HTTP ${r.status})`;
    }
    store?.recordMetric?.('discord_out', 1, { agent });
    return { ok: true, channel_id: resolvedChannelId, msg_ids: sentIds, reacted };
  }

  async sendVoice({
    config,
    store,
    agent,
    channelId = '',
    body,
    replyTo = '',
    react = '',
    mentions = [],
    voiceMode = '',
    voiceModel = '',
    voiceName = '',
    voiceStyle,
    withText = false,
    fallbackToText = false,
  }) {
    const binding = resolveDiscordBinding(config, agent, channelId, store);
    if (!binding) {
      throw new Error(`no Discord binding configured for agent=${agent}${channelId ? ` channel_id=${channelId}` : ''}`);
    }
    const token = resolveSecret(binding.bot_token_ref);
    const resolvedChannelId = String(channelId || binding.channel_id);

    let synth;
    try {
      const router = new DualTierVoiceRouter();
      synth = await router.synthesizeForDiscord({
        config,
        store,
        agent,
        text: body,
        modeOverride: voiceMode,
        modelOverride: voiceModel,
        voiceNameOverride: voiceName,
        styleOverride: voiceStyle,
      });
    } catch (err) {
      if (!fallbackToText) throw err;
      if (store) {
        store.recordMetric?.('voice_text_fallback', 1, { agent });
        store.log(`VOICE_FALLBACK_TEXT agent=${agent} stage=synth err=${String(err.message || err).slice(0, 140)}`);
      }
      const textRes = await this.send({ config, store, agent, channelId: resolvedChannelId, body, replyTo, react, plain: true });
      return {
        ...textRes,
        voice: { provider: 'text-fallback', tier: 'text', voice: '-', model: '', duration_secs: 0, spoken_chars: body.length, fallback_reason: 'synth_failed' },
      };
    }

    try {
      const oggBuf = fs.readFileSync(synth.oggPath);
      const filename = 'voice-message.ogg';

      const reserve = await trackedRest(store, discordRest, 'POST', `/channels/${resolvedChannelId}/attachments`, token, {
        files: [{ filename, file_size: oggBuf.length, id: '0' }],
      });
      if (!reserve.ok || !reserve.data?.attachments?.[0]?.upload_url) {
        throw new Error(`Discord attachment reserve HTTP ${reserve.status}: ${reserve.raw.slice(0, 180)}`);
      }
      const slot = reserve.data.attachments[0];

      const putRes = await trackedRest(store, putBinaryWithRetry, slot.upload_url, oggBuf, 'audio/ogg');
      if (!putRes.ok) {
        throw new Error(`Discord attachment PUT HTTP ${putRes.status}: ${putRes.raw.slice(0, 180)}`);
      }

      const voicePayload = {
        flags: DISCORD_VOICE_FLAG,
        attachments: [
          {
            id: '0',
            filename,
            uploaded_filename: slot.upload_filename,
            duration_secs: synth.durationSecs,
            waveform: synth.waveform,
          },
        ],
      };
      if (replyTo) {
        voicePayload.message_reference = { message_id: String(replyTo), fail_if_not_exists: false };
        voicePayload.allowed_mentions = { parse: ['users'], replied_user: binding.ping_on_reply !== false };
      }
      const postRes = await trackedRest(store, discordRest, 'POST', `/channels/${resolvedChannelId}/messages`, token, voicePayload);
      if (!postRes.ok) {
        throw new Error(`Discord voice message POST HTTP ${postRes.status}: ${postRes.raw.slice(0, 180)}`);
      }
      const sentIds = [String(postRes.data.id || '')];

      if (withText) {
        const textRes = await this.send({
          config,
          store,
          agent,
          channelId: resolvedChannelId,
          body,
          replyTo: '',
          react: '',
          mentions,
          plain: true,
        });
        sentIds.push(...textRes.msg_ids);
      }

      let reacted = '';
      if (react && replyTo) {
        const emoji = encodeURIComponent(react);
        const r = await trackedRest(store, discordRest, 'PUT', `/channels/${resolvedChannelId}/messages/${replyTo}/reactions/${emoji}/@me`, token, undefined, 2);
        reacted = r.ok ? react : `FAILED(HTTP ${r.status})`;
      }

      return {
        ok: true,
        channel_id: resolvedChannelId,
        msg_ids: sentIds,
        reacted,
        voice: {
          provider: synth.provider,
          tier: synth.tier,
          voice: synth.voice,
          model: synth.model,
          duration_secs: synth.durationSecs,
          spoken_chars: synth.spokenChars,
          fallback_reason: synth.fallbackReason,
        },
      };
    } catch (err) {
      if (!fallbackToText) throw err;
      if (store) {
        store.recordMetric?.('voice_text_fallback', 1, { agent });
        store.log(`VOICE_FALLBACK_TEXT agent=${agent} stage=upload err=${String(err.message || err).slice(0, 140)}`);
      }
      const textRes = await this.send({ config, store, agent, channelId: resolvedChannelId, body, replyTo, react, plain: true });
      return {
        ...textRes,
        voice: { provider: 'text-fallback', tier: 'text', voice: '-', model: '', duration_secs: 0, spoken_chars: body.length, fallback_reason: 'upload_failed' },
      };
    } finally {
      fs.rmSync(synth.workDir, { recursive: true, force: true });
    }
  }

  async getSelf({ config, tokenRef = '', agent = '', apiBase = DISCORD_API } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', '/users/@me', token, undefined, apiBase);
  }

  async getApplication({ config, tokenRef = '', agent = '', apiBase = DISCORD_API } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', '/applications/@me', token, undefined, apiBase);
  }

  async getChannel({ config, tokenRef = '', agent = '', channelId, apiBase = DISCORD_API } = {}) {
    const cid = String(channelId || '').trim();
    if (!cid) throw new Error('getChannel requires channelId');
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', `/channels/${cid}`, token, undefined, apiBase);
  }

  async getGuildRoles({ config, tokenRef = '', agent = '', guildId, apiBase = DISCORD_API } = {}) {
    const gid = String(guildId || '').trim();
    if (!gid) throw new Error('getGuildRoles requires guildId');
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', `/guilds/${gid}/roles`, token, undefined, apiBase);
  }

  async getGuildMember({ config, tokenRef = '', agent = '', guildId, userId, apiBase = DISCORD_API } = {}) {
    const gid = String(guildId || '').trim();
    const uid = String(userId || '').trim();
    if (!gid || !uid) throw new Error('getGuildMember requires guildId and userId');
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', `/guilds/${gid}/members/${uid}`, token, undefined, apiBase);
  }

  async listGuilds({ config, tokenRef = '', agent = '', apiBase = DISCORD_API } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', '/users/@me/guilds', token, undefined, apiBase);
  }

  async resolveGuildId({ config, tokenRef = '', agent = '', guildId = '', apiBase = DISCORD_API } = {}) {
    if (guildId) return String(guildId).trim();
    const guilds = await this.listGuilds({ config, tokenRef, agent, apiBase });
    if (!Array.isArray(guilds) || guilds.length === 0) {
      throw new Error('Discord bot is not a member of any guild');
    }
    if (guilds.length > 1) {
      const choices = guilds.map((g) => `${g.name} (${g.id})`).join(', ');
      throw new Error(`Multiple Discord guilds found (${choices}); specify --guild <id>`);
    }
    return String(guilds[0].id);
  }

  async listChannels({ config, tokenRef = '', agent = '', guildId = '', apiBase = DISCORD_API } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    const gid = await this.resolveGuildId({ config, tokenRef, agent, guildId, apiBase });
    const channels = await discordRestJson('GET', `/guilds/${gid}/channels`, token, undefined, apiBase);
    return { guildId: gid, channels: Array.isArray(channels) ? channels : [] };
  }

  async createChannel({
    config,
    tokenRef = '',
    agent = '',
    guildId = '',
    name,
    type = 0,
    parentId = '',
    category = '',
    topic = '',
    isPrivate = false,
    allowUsers = [],
    allowRoles = [],
    apiBase = DISCORD_API,
  } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('createChannel requires a non-empty channel name');
    const channelType = Number(type);
    const token = resolveBotToken(config, { tokenRef, agent });
    const { guildId: gid, channels } = await this.listChannels({ config, tokenRef, agent, guildId, apiBase });

    let resolvedParentId = String(parentId || '').trim();
    if (!resolvedParentId && category) {
      const catQuery = String(category).trim().toLowerCase();
      const cats = channels.filter((c) => Number(c.type) === 4);
      const matched =
        cats.find((c) => String(c.id) === String(category).trim()) ||
        cats.find((c) => String(c.name || '').trim().toLowerCase() === catQuery);
      if (!matched) {
        const available = cats.map((c) => `${c.name} (${c.id})`).join(', ') || 'none';
        throw new Error(`Discord category not found: ${category} (available categories: ${available})`);
      }
      resolvedParentId = String(matched.id);
    }

    const existing = channels.find(
      (c) =>
        Number(c.type) === channelType &&
        String(c.name || '').trim().toLowerCase() === cleanName.toLowerCase() &&
        (!resolvedParentId || String(c.parent_id || '') === resolvedParentId)
    );
    if (existing) {
      return {
        created: false,
        guildId: gid,
        channel: existing,
        overwrites: existing.permission_overwrites || [],
        dropped_overwrites: [],
      };
    }

    const payload = {
      name: cleanName,
      type: channelType,
    };
    if (resolvedParentId) payload.parent_id = resolvedParentId;
    if (topic) payload.topic = String(topic);

    let overwrites = [];
    if (isPrivate) {
      const self = await this.getSelf({ config, tokenRef, agent, apiBase });
      overwrites = buildPrivateChannelOverwrites({
        guildId: gid,
        botUserId: self?.id || '',
        allowUsers,
        allowRoles,
      });
      payload.permission_overwrites = overwrites;
    }

    try {
      const created = await discordRestJson('POST', `/guilds/${gid}/channels`, token, payload, apiBase);
      const returnedOverwrites = Array.isArray(created?.permission_overwrites) ? created.permission_overwrites : null;
      const droppedOverwrites = [];
      if (isPrivate && returnedOverwrites) {
        const actualKeys = new Set(returnedOverwrites.map((o) => `${o.type}:${o.id}`));
        for (const ow of overwrites) {
          if (!actualKeys.has(`${ow.type}:${ow.id}`)) {
            droppedOverwrites.push({ id: ow.id, type: ow.type });
          }
        }
      }
      return {
        created: true,
        guildId: gid,
        channel: created,
        overwrites: returnedOverwrites || overwrites,
        dropped_overwrites: droppedOverwrites,
      };
    } catch (err) {
      throw formatDiscordHttpError(err, 'create-channel');
    }
  }

  async grantChannelAccess({
    config,
    tokenRef = '',
    agent = '',
    channelId,
    guildId = '',
    allowUsers = [],
    allowRoles = [],
    apiBase = DISCORD_API,
  } = {}) {
    const cid = String(channelId || '').trim();
    if (!cid) throw new Error('grantChannelAccess requires channelId');
    const token = resolveBotToken(config, { tokenRef, agent });
    const allow = String(DISCORD_PERM_MEMBER_DEFAULT);
    const updated = [];

    const seenRoles = new Set(guildId ? [String(guildId).trim()] : []);
    for (const rawRole of allowRoles || []) {
      const roleId = String(rawRole || '').trim();
      if (!roleId || seenRoles.has(roleId)) continue;
      seenRoles.add(roleId);
      try {
        await discordRestJson('PUT', `/channels/${cid}/permissions/${roleId}`, token, { type: 0, allow, deny: '0' }, apiBase);
        updated.push({ id: roleId, type: 0, allow });
      } catch (err) {
        throw formatDiscordHttpError(err, 'grant-channel');
      }
    }

    const seenUsers = new Set();
    for (const rawUser of allowUsers || []) {
      const userId = String(rawUser || '').trim();
      if (!userId || seenUsers.has(userId)) continue;
      seenUsers.add(userId);
      try {
        await discordRestJson('PUT', `/channels/${cid}/permissions/${userId}`, token, { type: 1, allow, deny: '0' }, apiBase);
        updated.push({ id: userId, type: 1, allow });
      } catch (err) {
        throw formatDiscordHttpError(err, 'grant-channel');
      }
    }

    return { channelId: cid, updated };
  }

  async createThread({
    config,
    store = null,
    tokenRef = '',
    agent = '',
    channelId = '',
    name,
    bindAgent = '',
    slug, owner, cwd, trustDomain,
    preselected = false, model = '', effort = '', orchestratorPlanner = '', allowHighCost = false,
    isPrivate = false,
    autoArchiveMinutes = 10080,
    starter = '',
    fromMessageId = '',
    token: explicitToken = '',
    apiBase = DISCORD_API,
    restJson = discordRestJson,
  } = {}) {
    const cleanName = String(name || '').trim().slice(0, 100);
    if (!cleanName) throw new Error('createThread requires a non-empty --name');
    const validArchives = new Set([60, 1440, 4320, 10080]);
    const archiveMins = Number(autoArchiveMinutes ?? 10080);
    if (!validArchives.has(archiveMins)) {
      throw new Error(`Invalid --auto-archive-minutes "${autoArchiveMinutes}" (expected 60, 1440, 4320, or 10080)`);
    }
    const cleanFromMsg = String(fromMessageId || '').trim();
    if (cleanFromMsg && isPrivate) {
      throw new Error('Discord cannot create a --private thread from --from-message (omit --private or --from-message)');
    }

    const validate = preselected || model || effort || orchestratorPlanner;
    const parentBinding = validate && channelId
      ? findEnabledParentBinding(config, store, String(channelId).trim(), agent)
      : resolveDiscordBinding(config, agent, channelId, store);
    if (validate && (!parentBinding || parentBinding.enabled === false)) throw new Error('unknown_parent_binding');
    const parentChannelId = String(channelId || parentBinding?.channel_id || '').trim();
    if (!parentChannelId) {
      throw new Error('createThread requires a parent channel (pass --agent <parent_agent> or --channel-id <id>)');
    }
    const parentAgent = String(parentBinding?.agent || agent || '').trim();
    const targetAgent = String(bindAgent || '').trim();
    if (validate && !targetAgent) throw new Error('preselected thread requires --bind');
    if (targetAgent) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(targetAgent) || targetAgent.includes('..')) {
        throw new Error(`unsafe bind target agent_id: ${targetAgent}`);
      }
      if (!store) {
        throw new Error('createThread with --bind requires an initialized state store');
      }
      if (owner && !Object.hasOwn(config.agents || {}, owner)) throw new Error('unknown_owner:' + owner);
      if (slug) {
        const id = (owner || parentAgent || targetAgent) + '/' + normalizeSlug(slug);
        if (store.readClones({ includeArchived: true }).some(c => c.clone_id === id)) {
          throw new Error('clone_exists:' + id);
        }
      }
    }

    const ownerId = owner || parentAgent || targetAgent;
    let effectiveTarget = targetAgent;
    let mappedFrom = '';
    let overrides = {};
    if (validate) {
      if (parentAgent && ownerId !== parentAgent) throw new Error('unknown_parent_binding');
      const selection = resolveThreadEngineSelection({
        config, store, ownerId, parentBinding, explicitEngine: targetAgent,
        explicitModel: model, explicitEffort: effort, requestedCwd: cwd, allowHighCost,
      });
      if (!selection.ok) throw new Error(selection.reason || selection.action);
      if (selection.runtime_agent !== targetAgent && selection.mapped_from !== targetAgent) {
        throw new Error('runtime_agent_mismatch');
      }
      effectiveTarget = selection.runtime_agent;
      mappedFrom = selection.mapped_from || '';
      if (trustDomain && trustDomain !== selection.trust_domain) throw new Error('trust_domain_mismatch');
      const agentCfg = config.agents[effectiveTarget];
      const orchestrated = isAgyOrchestratorModel(selection.model);
      const planner = orchestratorPlanner || selection.orchestrator_planner || '';
      if (orchestrated || planner) {
        // Validate the exact pair against runtime policy without invoking a model discovery CLI.
        const catalog = { models: [{ id: selection.model }, { id: planner }] };
        if (!orchestrated || !planner || agentCfg.runtime !== 'agy-cli' ||
            !checkSameEngineOverrideCompatibility(agentCfg.runtime, {
              model: selection.model, orchestratorPlanner: planner, catalog, agentCfg,
            }).ok) throw new Error('planner_disallowed');
        if (!allowHighCost && classifySwitchConfirmation({
          model: selection.model, orchestratorPlanner: planner, agentCfg,
        }).requiresConfirm) throw new Error('confirm_high_cost');
      }
      overrides = {
        cwd: selection.cwd, trust_domain: selection.trust_domain, model: selection.model || '',
        reasoning_effort: orchestrated || detectEmbeddedEffort(selection.model) ? '' : selection.effort || '',
        orchestrator_planner: planner,
      };
    }

    const effectiveTokenRef =
      tokenRef || parentBinding?.bot_token_ref || config?.channels?.discord?.bot_token_ref || '';
    const token = explicitToken || resolveBotToken(config, { tokenRef: effectiveTokenRef, agent });

    const endpoint = cleanFromMsg
      ? `/channels/${parentChannelId}/messages/${cleanFromMsg}/threads`
      : `/channels/${parentChannelId}/threads`;
    const body = cleanFromMsg
      ? { name: cleanName, auto_archive_duration: archiveMins }
      : { name: cleanName, type: isPrivate ? 12 : 11, auto_archive_duration: archiveMins };

    let thread;
    try {
      thread = await trackedRest(store, restJson, 'POST', endpoint, token, body, apiBase);
    } catch (err) {
      throw formatDiscordHttpError(err, 'create-thread');
    }

    const threadId = String(thread?.id || '').trim();
    const starterMsgIds = [];
    const cleanStarter = formatDiscordMarkdownText(String(starter || '').trim());
    if (cleanStarter && threadId) {
      for (const chunk of splitPlainChunks(cleanStarter, 1900)) {
        const posted = await trackedRest(store, restJson, 'POST', `/channels/${threadId}/messages`, token, { content: chunk }, apiBase);
        if (posted?.id) starterMsgIds.push(String(posted.id));
      }
    }

    let dynamicBinding = null;
    if (effectiveTarget && threadId) {
      dynamicBinding = await store.upsertDynamicBinding({
        owner: ownerId, slug, cwd, trust_domain: trustDomain, ...overrides,
        channel_id: threadId,
        parent_channel_id: parentChannelId,
        parent_agent: parentAgent,
        agent: effectiveTarget,
        label: `discord:#${parentAgent || parentChannelId}/${cleanName}`,
        thread_name: cleanName,
        private: Boolean(isPrivate),
        bot_token_ref: effectiveTokenRef,
        ...(Array.isArray(parentBinding?.allowed_roles) ? { allowed_roles: parentBinding.allowed_roles } : {}),
        ...(parentBinding?.require_mention !== undefined ? { require_mention: Boolean(parentBinding.require_mention) } : {}),
        ...(Array.isArray(parentBinding?.bypass_mention_for_users)
          ? { bypass_mention_for_users: parentBinding.bypass_mention_for_users }
          : {}),
        ...(Array.isArray(parentBinding?.bypass_mention_for_roles)
          ? { bypass_mention_for_roles: parentBinding.bypass_mention_for_roles }
          : {}),
        ...(parentBinding?.allow_voice_without_mention !== undefined
          ? { allow_voice_without_mention: Boolean(parentBinding.allow_voice_without_mention) }
          : {}),
        ...(parentBinding?.ping_on_reply !== undefined ? { ping_on_reply: parentBinding.ping_on_reply } : {}),
        ...(Array.isArray(parentBinding?.default_mention_users)
          ? { default_mention_users: parentBinding.default_mention_users }
          : {}),
        created_at: Date.now(),
      });
    }

    return {
      ok: true,
      parent_channel_id: parentChannelId,
      thread,
      starter_msg_ids: starterMsgIds,
      binding: dynamicBinding,
      ...(mappedFrom ? { mapped_from: mappedFrom } : {}),
    };
  }

  async promptCreateThread({
    config,
    store = null,
    tokenRef = '',
    agent = '',
    channelId = '',
    name,
    slug = '',
    owner = '',
    cwd = '',
    trustDomain = '',
    engine = '',
    model = '',
    effort = '',
    orchestratorPlanner = '',
    isPrivate = false,
    autoArchiveMinutes = 10080,
    starter = '',
    reason = '',
    rayThread = null,
    apiBase = DISCORD_API,
    restJson = discordRestJson,
  } = {}) {
    if (!store) throw new Error('promptCreateThread requires an initialized state store');
    const cleanName = String(name || '').trim().slice(0, 100);
    if (!cleanName) throw new Error('promptCreateThread requires a non-empty --name');
    const validArchives = new Set([60, 1440, 4320, 10080]);
    const archiveMins = Number(autoArchiveMinutes ?? 10080);
    if (!validArchives.has(archiveMins)) {
      throw new Error(`Invalid --auto-archive-minutes "${autoArchiveMinutes}" (expected 60, 1440, 4320, or 10080)`);
    }
    let validatedRayThread = null;
    if (rayThread !== null && rayThread !== undefined) {
      if (typeof rayThread !== 'object' || Array.isArray(rayThread)) {
        throw new Error('ray_thread_invalid');
      }
      const allowedKeys = new Set(['goal', 'acceptance', 'no_bootstrap']);
      for (const k of Object.keys(rayThread)) {
        if (!allowedKeys.has(k)) throw new Error(`ray_thread_unexpected_key:${k}`);
      }
      const goal = String(rayThread.goal || '').trim();
      if (!goal) throw new Error('ray_thread_requires_goal');
      const acceptance = rayThread.acceptance !== undefined ? String(rayThread.acceptance) : '';
      if (rayThread.no_bootstrap !== undefined && typeof rayThread.no_bootstrap !== 'boolean') {
        throw new Error('ray_thread_invalid_no_bootstrap');
      }
      validatedRayThread = {
        goal,
        ...(acceptance ? { acceptance } : {}),
        ...(rayThread.no_bootstrap ? { no_bootstrap: true } : {}),
      };
    }

    const parentBinding = channelId
      ? findEnabledParentBinding(config, store, String(channelId).trim(), agent)
      : resolveDiscordBinding(config, agent, channelId, store);
    if (!parentBinding || parentBinding.enabled === false) throw new Error('unknown_parent_binding');
    const parentChannelId = String(channelId || parentBinding.channel_id || '').trim();
    if (!parentChannelId) throw new Error('promptCreateThread requires a parent channel');
    const parentAgent = String(parentBinding.agent || agent || '').trim();
    const ownerId = String(owner || parentAgent || '').trim();
    if (!ownerId || !Object.hasOwn(config.agents || {}, ownerId)) throw new Error('unknown_owner:' + ownerId);
    if (parentAgent && ownerId !== parentAgent) throw new Error('unknown_parent_binding');
    if (slug) {
      const id = ownerId + '/' + normalizeSlug(slug);
      if (store.readClones({ includeArchived: true }).some(c => c.clone_id === id)) {
        throw new Error('clone_exists:' + id);
      }
    }

    const selection = resolveThreadEngineSelection({
      config, store, ownerId, parentBinding, explicitEngine: engine,
      explicitModel: model, explicitEffort: effort, requestedCwd: cwd, allowHighCost: false,
    });
    const candidates = listAuthorizedThreadCandidates({
      config, store, ownerId, parentBinding, requestedCwd: cwd,
    });
    const effectiveReason = String(reason || selection.reason || selection.action || '').trim();
    const draftId = crypto.randomBytes(4).toString('hex');
    const effectiveTokenRef =
      tokenRef || parentBinding.bot_token_ref || config?.channels?.discord?.bot_token_ref || '';

    const draft = {
      draftId,
      ownerId,
      parentChannelId,
      botTokenRef: effectiveTokenRef,
      name: cleanName,
      slug: String(slug || '').trim(),
      cwd: String(cwd || '').trim(),
      trustDomain: String(trustDomain || '').trim(),
      engine: String(engine || '').trim(),
      model: String(model || '').trim(),
      effort: String(effort || '').trim(),
      orchestratorPlanner: String(orchestratorPlanner || '').trim(),
      isPrivate: Boolean(isPrivate),
      autoArchiveMinutes: archiveMins,
      starter: String(starter || '').trim(),
      reason: effectiveReason,
      ...(validatedRayThread ? { rayThread: validatedRayThread } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.updateCreateThreadDrafts(drafts => { drafts[draftId] = draft; });

    const { buttons, add } = buildThreadPickerButtons(candidates, {
      route: selection,
      customIdPrefix: `relay:ct:${draftId}`,
    });
    if (selection.action === 'confirm_high_cost') {
      const approveBtn = buttons.find(b => b.custom_id.endsWith(':approve_high_cost'));
      if (approveBtn) approveBtn.label = selection.is_high_cost === false ? '✅ 确认编排并创建' : '✅ 授权高耗并创建';
    }
    add('cancel', '❌ 取消创建', 4);
    const components = [];
    while (buttons.length) components.push({ type: 1, components: buttons.splice(0, 5) });

    const ownerDomain = config?.agents?.[ownerId]?.trust_domain || '';
    const notice = !selection.ok
      ? formatThreadPauseNotice(selection, {
        ownerId,
        ownerName: config?.agents?.[ownerId]?.name,
        trustDomain: ownerDomain,
      })
      : '请选择要用于创建子区的执行引擎。';
    const metaParts = [`子区：**${cleanName}**`];
    if (cwd && ownerDomain !== 'family_restricted') metaParts.push(`目录：\`${cwd}\``);
    if (selection.warning) {
      metaParts.push(selection.is_high_cost === false ? `编排说明：${selection.warning}` : `高耗提醒：${selection.warning}`);
    }
    const content = [notice, metaParts.join(' · ')].join('\n');

    const token = resolveBotToken(config, { tokenRef: effectiveTokenRef, agent: ownerId });
    let posted;
    try {
      posted = await trackedRest(
        store,
        restJson,
        'POST',
        `/channels/${parentChannelId}/messages`,
        token,
        { content, components, allowed_mentions: { parse: [] } },
        apiBase
      );
    } catch (err) {
      store.updateCreateThreadDrafts(drafts => { delete drafts[draftId]; });
      throw formatDiscordHttpError(err, 'prompt-create-thread');
    }

    return {
      ok: true,
      draft_id: draftId,
      parent_channel_id: parentChannelId,
      owner: ownerId,
      message_id: String(posted?.id || ''),
      reason: effectiveReason,
      action: selection.action || '',
      warning: selection.warning || '',
      candidates,
    };
  }

  async archiveThread({
    config,
    store = null,
    tokenRef = '',
    agent = '',
    threadId,
    summary = '',
    lock = false,
    unbind = true,
    apiBase = DISCORD_API,
  } = {}) {
    const tid = String(threadId || '').trim();
    if (!tid) throw new Error('archiveThread requires --thread-id <id>');
    const dynamicHit = store?.readDynamicBindings()?.find((b) => String(b.channel_id) === tid) || null;
    const effectiveTokenRef = tokenRef || dynamicHit?.bot_token_ref || '';
    const token = resolveBotToken(config, {
      tokenRef: effectiveTokenRef,
      agent: agent || dynamicHit?.parent_agent || '',
    });

    const summaryMsgIds = [];
    const cleanSummary = formatDiscordMarkdownText(String(summary || '').trim());
    if (cleanSummary) {
      for (const chunk of splitPlainChunks(cleanSummary, 1900)) {
        const posted = await trackedRest(store, discordRestJson, 'POST', `/channels/${tid}/messages`, token, { content: chunk }, apiBase);
        if (posted?.id) summaryMsgIds.push(String(posted.id));
      }
    }

    let patched;
    try {
      patched = await trackedRest(store, discordRestJson,
        'PATCH',
        `/channels/${tid}`,
        token,
        { archived: true, ...(lock ? { locked: true } : {}) },
        apiBase
      );
    } catch (err) {
      const msg = String(err?.message || err);
      if (lock && msg.includes('(403)')) {
        throw new Error(
          `Discord returned 403 Forbidden archiving thread with --lock (locking requires MANAGE_THREADS; retry without --lock to archive cleanly). Raw error: ${msg}`
        );
      }
      throw formatDiscordHttpError(err, 'archive-thread');
    }

    let unboundAgents = [];
    let prunedSessions = [];
    if (unbind && store) {
      const cleaned = await cleanupThreadState({ store, threadId: tid, reason: 'archive-thread' });
      unboundAgents = cleaned.unboundAgents;
      prunedSessions = cleaned.prunedSessions;
    }

    return {
      ok: true,
      thread_id: tid,
      archived: Boolean(patched?.thread_metadata?.archived ?? true),
      locked: Boolean(patched?.thread_metadata?.locked ?? lock),
      summary_msg_ids: summaryMsgIds,
      unbound_agents: unboundAgents,
      pruned_sessions: prunedSessions,
      thread: patched,
    };
  }

  async syncCommands({
    config,
    tokenRef = '',
    agent = '',
    guildId = '',
    commands,
    clear = false,
    clearGlobal = false,
    apiBase = DISCORD_API,
  } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    let gid = String(guildId).trim();
    if (!gid && !clearGlobal) gid = await this.resolveGuildId({ config, tokenRef, agent, apiBase });
    if (!gid && clearGlobal && agent && !tokenRef) {
      const binding = config.channels?.discord?.bindings?.find(b => b.enabled !== false && b.agent === agent);
      if (binding?.channel_id) {
        const channel = await discordRestJson('GET', `/channels/${binding.channel_id}`, token, undefined, apiBase);
        gid = channel?.guild_id || '';
      }
    }
    return syncGuildCommands({
      config, agent, clearGlobal,
      token,
      guildId: gid,
      commands,
      clear,
      apiBase,
      restJson: discordRestJson,
    });
  }
}
