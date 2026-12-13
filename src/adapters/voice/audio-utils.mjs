import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/**
 * Strip Markdown / code / URLs so TTS sounds natural and conversational.
 */
export function sanitizeTextForSpeech(rawText, maxChars = 800) {
  let s = String(rawText || '');
  // Remove fenced code blocks
  s = s.replace(/```[\s\S]*?```/g, ' ');
  // Replace Markdown links [label](url) with label
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/)[^)]+\)/g, '$1');
  // Remove bare URLs
  s = s.replace(/https?:\/\/\S+/g, ' ');
  // Remove inline code backticks while keeping content
  s = s.replace(/`([^`]+)`/g, '$1');
  // Strip headings, blockquotes, list bullets, bold/italic markers
  s = s.replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, '');
  s = s.replace(/(\*\*|__|\*|_|~~)/g, '');
  // Convert newlines into gentle pauses
  s = s.replace(/\r?\n+/g, '，');
  // Collapse redundant spaces and punctuation
  s = s.replace(/[ \t]+/g, ' ').replace(/，{2,}/g, '，').replace(/^，+|，+$/g, '').trim();

  if (maxChars > 0 && s.length > maxChars) {
    const slice = s.slice(0, maxChars);
    const lastStop = Math.max(
      slice.lastIndexOf('。'),
      slice.lastIndexOf('！'),
      slice.lastIndexOf('？'),
      slice.lastIndexOf('. '),
      slice.lastIndexOf('! '),
      slice.lastIndexOf('? ')
    );
    s = lastStop > Math.floor(maxChars * 0.5) ? slice.slice(0, lastStop + 1) : slice.trimEnd() + '……';
  }
  return s;
}

/**
 * Transcode any ffmpeg-readable audio into Discord's native voice-message spec (OGG/Opus, 48kHz mono).
 */
export function transcodeToDiscordOpus(inputPath, outputOggPath, { ffmpegBin = 'ffmpeg' } = {}) {
  const inputArgs = inputPath.endsWith('.pcm')
    ? ['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', inputPath]
    : ['-i', inputPath];
  execFileSync(
    ffmpegBin,
    [
      '-y',
      '-v', 'error',
      ...inputArgs,
      '-c:a', 'libopus',
      '-b:a', '32k',
      '-vbr', 'on',
      '-ar', '48000',
      '-ac', '1',
      outputOggPath,
    ],
    { timeout: 30_000 }
  );
  if (!fs.existsSync(outputOggPath) || fs.statSync(outputOggPath).size === 0) {
    throw new Error(`ffmpeg produced empty opus file: ${outputOggPath}`);
  }
  return outputOggPath;
}

/**
 * Probe audio duration in seconds via ffprobe.
 */
export function probeDurationSeconds(filePath, { ffprobeBin = 'ffprobe' } = {}) {
  try {
    const out = execFileSync(
      ffprobeBin,
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { encoding: 'utf8', timeout: 10_000 }
    ).trim();
    const num = Number.parseFloat(out);
    if (Number.isFinite(num) && num > 0) {
      return Math.round(num * 100) / 100;
    }
  } catch {}
  return 1.0;
}

/**
 * Compute Discord's 256-sample base64 RMS waveform byte array (0..255).
 */
export function computeDiscordWaveform(filePath, { bins = 256, ffmpegBin = 'ffmpeg' } = {}) {
  const pcm = execFileSync(
    ffmpegBin,
    [
      '-v', 'error',
      '-i', filePath,
      '-f', 's16le',
      '-ac', '1',
      '-ar', '8000',
      'pipe:1',
    ],
    { maxBuffer: 64 * 1024 * 1024, timeout: 20_000 }
  );

  const sampleCount = Math.floor(pcm.length / 2);
  const out = Buffer.alloc(bins);
  if (sampleCount === 0) {
    out.fill(32);
    return out.toString('base64');
  }

  const rmsValues = new Float64Array(bins);
  let maxRms = 1e-6;
  const step = Math.max(1, sampleCount / bins);

  for (let b = 0; b < bins; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(sampleCount, Math.max(start + 1, Math.floor((b + 1) * step)));
    let sumSq = 0;
    let n = 0;
    for (let i = start; i < end; i++) {
      const sample = pcm.readInt16LE(i * 2) / 32768;
      sumSq += sample * sample;
      n++;
    }
    const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
    rmsValues[b] = rms;
    if (rms > maxRms) maxRms = rms;
  }

  for (let b = 0; b < bins; b++) {
    const scaled = Math.round((rmsValues[b] / maxRms) * 255);
    out[b] = Math.max(4, Math.min(255, scaled));
  }
  return out.toString('base64');
}
