import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSecret } from '../../core/secrets.mjs';
import {
  computeDiscordWaveform,
  probeDurationSeconds,
  sanitizeTextForSpeech,
  transcodeToDiscordOpus,
} from './audio-utils.mjs';
import { EdgeTtsAdapter } from './edge-tts.mjs';
import { GeminiTtsAdapter } from './gemini-tts.mjs';

function localDateKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export class VoiceUsageTracker {
  constructor(stateDir) {
    this.filePath = path.join(stateDir, 'voice-usage.json');
  }

  _readAll() {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  getToday(now = new Date()) {
    const key = localDateKey(now);
    const all = this._readAll();
    return all[key] || { premium_chars: 0, premium_requests: 0, free_chars: 0, free_requests: 0 };
  }

  record({ tier, chars, now = new Date() }) {
    const key = localDateKey(now);
    const all = this._readAll();
    const cur = all[key] || { premium_chars: 0, premium_requests: 0, free_chars: 0, free_requests: 0 };
    if (tier === 'premium') {
      cur.premium_chars += chars;
      cur.premium_requests += 1;
    } else {
      cur.free_chars += chars;
      cur.free_requests += 1;
    }
    all[key] = cur;

    // Prune entries older than 30 days so the state file stays tiny
    const keys = Object.keys(all).sort();
    while (keys.length > 30) {
      delete all[keys.shift()];
    }

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.filePath);
    return cur;
  }
}

export function resolveEffectiveVoiceConfig(config, agentId) {
  const globalVoice = config?.voice || {};
  const agentVoice = config?.agents?.[agentId]?.voice || {};

  const premium = {
    provider: 'gemini-tts',
    model: 'gemini-3.8-flash-tts',
    voice: 'Aoede',
    style: '',
    api_key_ref: '',
    daily_char_limit: 20_000,
    ...(globalVoice.premium || {}),
    ...(agentVoice.premium || {}),
  };

  const free = {
    provider: 'edge-tts',
    voice: 'zh-CN-XiaoxiaoNeural',
    rate: '+0%',
    pitch: '+0Hz',
    ...(globalVoice.free || {}),
    ...(agentVoice.free || {}),
  };

  return {
    enabled: agentVoice.enabled ?? globalVoice.enabled ?? true,
    mode: agentVoice.mode || globalVoice.mode || 'auto',
    max_chars: Number(agentVoice.max_chars ?? globalVoice.max_chars ?? 800),
    premium,
    free,
  };
}

function isPremiumSecretAvailable(apiKeyRef, secretResolver = resolveSecret) {
  if (!apiKeyRef) return false;
  try {
    return Boolean(secretResolver(apiKeyRef));
  } catch {
    return false;
  }
}

export class DualTierVoiceRouter {
  constructor({
    premiumAdapter = new GeminiTtsAdapter(),
    freeAdapter = new EdgeTtsAdapter(),
    secretResolver = resolveSecret,
    transcodeFn = transcodeToDiscordOpus,
    probeDurationFn = probeDurationSeconds,
    waveformFn = computeDiscordWaveform,
  } = {}) {
    this.premiumAdapter = premiumAdapter;
    this.freeAdapter = freeAdapter;
    this.secretResolver = secretResolver;
    this.transcodeFn = transcodeFn;
    this.probeDurationFn = probeDurationFn;
    this.waveformFn = waveformFn;
  }

  /**
   * Synthesize spoken text into a Discord-ready OGG/Opus file + metadata.
   * Caller MUST remove `workDir` (returned in result) after uploading!
   */
  async synthesizeForDiscord({
    config,
    store,
    agent,
    text,
    modeOverride = '',
    modelOverride = '',
    voiceNameOverride = '',
    styleOverride,
    now = new Date(),
  }) {
    const eff = resolveEffectiveVoiceConfig(config, agent);
    const mode = (modeOverride || eff.mode || 'auto').toLowerCase();
    if (!['auto', 'premium', 'free'].includes(mode)) {
      throw new Error(`invalid voice mode: ${mode} (expected auto|premium|free)`);
    }

    const spokenText = sanitizeTextForSpeech(text, eff.max_chars);
    if (!spokenText) {
      throw new Error('nothing speakable left after sanitizing text');
    }

    const tracker = new VoiceUsageTracker(config.state_dir);
    const today = tracker.getToday(now);
    const limit = Number(eff.premium.daily_char_limit ?? 20_000);
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-voice-'));

    let result = null;
    let fallbackReason = '';

    const tryPremium = () =>
      this.premiumAdapter.synthesize({
        text: spokenText,
        voice: voiceNameOverride || eff.premium.voice,
        style: styleOverride !== undefined ? styleOverride : eff.premium.style,
        outDir: workDir,
        providerCfg: modelOverride ? { ...eff.premium, model: modelOverride } : eff.premium,
      });

    const runFree = () =>
      this.freeAdapter.synthesize({
        text: spokenText,
        voice: voiceNameOverride && mode === 'free' ? voiceNameOverride : eff.free.voice,
        outDir: workDir,
        providerCfg: eff.free,
      });

    try {
      if (mode === 'free') {
        result = await runFree();
      } else {
        const hasKey = isPremiumSecretAvailable(eff.premium.api_key_ref, this.secretResolver);
        const overBudget = limit > 0 && today.premium_chars + spokenText.length > limit;

        if (!hasKey) {
          if (mode === 'premium') {
            throw new Error(`premium voice requested but api_key_ref is missing/unavailable: ${eff.premium.api_key_ref || '(unset)'}`);
          }
          fallbackReason = 'no_api_key';
          result = await runFree();
        } else if (overBudget) {
          if (mode === 'premium') {
            throw new Error(`premium daily_char_limit exceeded (${today.premium_chars}/${limit})`);
          }
          fallbackReason = `daily_limit(${today.premium_chars}/${limit})`;
          result = await runFree();
        } else {
          try {
            result = await tryPremium();
          } catch (err) {
            if (mode === 'premium') throw err;
            fallbackReason = `premium_error(${String(err.message || err).slice(0, 80)})`;
            result = await runFree();
          }
        }
      }

      if (fallbackReason && store) {
        store.recordMetric?.('voice_fallback', 1, { agent });
        store.log(`VOICE_FALLBACK agent=${agent} to=${result.provider} reason=${fallbackReason}`);
      }

      const oggPath = path.join(workDir, 'voice-message.ogg');
      this.transcodeFn(result.audioPath, oggPath);
      const durationSecs = this.probeDurationFn(oggPath);
      const waveform = this.waveformFn(oggPath);
      const usage = tracker.record({ tier: result.tier, chars: spokenText.length, now });
      store?.recordMetric?.(result.tier === 'premium' ? 'voice_premium' : 'voice_free', 1, { agent });

      return {
        workDir,
        oggPath,
        durationSecs,
        waveform,
        spokenChars: spokenText.length,
        provider: result.provider,
        tier: result.tier,
        voice: result.voice,
        model: result.model || '',
        fallbackReason,
        usage,
      };
    } catch (err) {
      fs.rmSync(workDir, { recursive: true, force: true });
      throw err;
    }
  }
}
