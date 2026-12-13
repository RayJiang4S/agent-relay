import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSecret } from '../../core/secrets.mjs';
import { VoiceAdapter } from '../interfaces.mjs';

const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const RETRYABLE_HTTP = new Set([429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractAudioBase64(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.output_audio?.data) return data.output_audio.data;
  if (Array.isArray(data.steps)) {
    for (let i = data.steps.length - 1; i >= 0; i--) {
      const step = data.steps[i];
      if (!step || !Array.isArray(step.content)) continue;
      for (let j = step.content.length - 1; j >= 0; j--) {
        const item = step.content[j];
        if (item?.type === 'audio' && item.data) return item.data;
      }
    }
  }
  if (Array.isArray(data.outputs)) {
    for (let i = data.outputs.length - 1; i >= 0; i--) {
      const item = data.outputs[i];
      if (item?.type === 'audio' && item.data) return item.data;
    }
  }
  return null;
}

export class GeminiTtsAdapter extends VoiceAdapter {
  constructor() {
    super('gemini-tts', 'premium');
  }

  async synthesize({ text, voice, style, outDir, providerCfg = {}, fetchImpl = fetch }) {
    const apiKeyRef = providerCfg.api_key_ref || 'env:GEMINI_API_KEY';
    const apiKey = resolveSecret(apiKeyRef);
    const model = providerCfg.model || 'gemini-3.8-flash-tts';
    const resolvedVoice = voice || providerCfg.voice || 'Aoede';
    const resolvedStyle = style !== undefined ? style : (providerCfg.style || '');
    const timeoutMs = Number(providerCfg.timeout_ms ?? 45_000);
    const maxAttempts = Number(providerCfg.max_attempts ?? 3);

    const textBlock = { type: 'text', text };
    if (resolvedStyle && String(resolvedStyle).trim()) {
      textBlock.annotations = [
        {
          type: 'speech_metadata',
          style: String(resolvedStyle).trim(),
        },
      ];
    }

    const payload = {
      model,
      input: [
        {
          type: 'user_input',
          content: [textBlock],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [{ voice: resolvedVoice }],
      },
    };

    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const resp = await fetchImpl(INTERACTIONS_URL, {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
            Connection: 'close',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timer);
        const raw = await resp.text();
        if (RETRYABLE_HTTP.has(resp.status) && attempt < maxAttempts) {
          await sleep(1200 * attempt);
          continue;
        }
        if (!resp.ok) {
          throw new Error(`Gemini TTS HTTP ${resp.status}: ${raw.slice(0, 220)}`);
        }
        const json = JSON.parse(raw);
        const b64 = extractAudioBase64(json);
        if (!b64) {
          throw new Error('Gemini TTS response contained no audio payload');
        }
        const buf = Buffer.from(b64, 'base64');
        fs.mkdirSync(outDir, { recursive: true });
        const ext = buf.subarray(0, 4).toString('ascii') === 'RIFF' ? 'wav' : 'pcm';
        const audioPath = path.join(outDir, `gemini_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`);
        fs.writeFileSync(audioPath, buf);
        return {
          audioPath,
          format: ext,
          provider: this.name,
          tier: this.tier,
          voice: resolvedVoice,
          model,
        };
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        if (attempt < maxAttempts) {
          await sleep(1200 * attempt);
          continue;
        }
        throw lastErr;
      }
    }
    throw lastErr;
  }
}
