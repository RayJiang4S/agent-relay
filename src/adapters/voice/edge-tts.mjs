import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { VoiceAdapter } from '../interfaces.mjs';

function hasCommand(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export class EdgeTtsAdapter extends VoiceAdapter {
  constructor() {
    super('edge-tts', 'free');
  }

  async synthesize({ text, voice, outDir, providerCfg = {} }) {
    const resolvedVoice = voice || providerCfg.voice || 'zh-CN-XiaoxiaoNeural';
    const rate = providerCfg.rate || '+0%';
    const pitch = providerCfg.pitch || '+0Hz';
    const timeoutMs = Number(providerCfg.timeout_ms ?? 35_000);

    fs.mkdirSync(outDir, { recursive: true });
    const audioPath = path.join(outDir, `edge_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.mp3`);

    const commonArgs = [
      '--voice', resolvedVoice,
      '--rate', rate,
      '--pitch', pitch,
      '--text', text,
      '--write-media', audioPath,
    ];

    let bin = providerCfg.command || '';
    let args = commonArgs;
    if (!bin) {
      if (hasCommand('edge-tts')) {
        bin = 'edge-tts';
      } else if (hasCommand('uvx')) {
        bin = 'uvx';
        args = ['edge-tts', ...commonArgs];
      } else {
        throw new Error('edge-tts unavailable (install `edge-tts` or `uv` for `uvx edge-tts`)');
      }
    }

    execFileSync(bin, args, { timeout: timeoutMs, stdio: 'pipe' });
    if (!fs.existsSync(audioPath) || fs.statSync(audioPath).size === 0) {
      throw new Error(`edge-tts produced empty audio file: ${audioPath}`);
    }
    return {
      audioPath,
      format: 'mp3',
      provider: this.name,
      tier: this.tier,
      voice: resolvedVoice,
    };
  }
}
