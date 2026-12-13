#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF_REL_PATH = 'scripts/check-sanitized.mjs';

const RULES = [
  {
    name: 'discord_snowflake',
    regex: /\b\d{17,19}\b/g,
  },
  {
    name: 'github_token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  },
  {
    name: 'google_api_key',
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  },
  {
    name: 'discord_bot_token',
    regex: /\b[MN][A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/g,
  },
  {
    name: 'openai_like_key',
    regex: /\bsk-[A-Za-z0-9]{20,}\b/g,
  },
  {
    name: 'hardcoded_home_path',
    regex: /(?:\/Users|\/home)\/(?!<user>|alice|bob|your-user)[A-Za-z0-9._-]+\//g,
  },
  {
    name: 'private_internal_keyword',
    regex: /\b(jdaz|jdallianz|aiaa|vegapunk|grandet|bulma|hermione)\b/gi,
  },
];

function isLikelyBinary(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const rawList = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT });
const files = rawList
  .toString('utf8')
  .split('\0')
  .filter(Boolean)
  .filter((rel) => rel !== SELF_REL_PATH);

const findings = [];
let scanned = 0;

for (const rel of files) {
  const full = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const stat = fs.statSync(full);
  if (!stat.isFile()) continue;
  const buf = fs.readFileSync(full);
  if (isLikelyBinary(buf)) continue;
  scanned++;
  const lines = buf.toString('utf8').split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    for (const rule of RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(line)) {
        findings.push(`${rel}:${idx + 1}:${rule.name}`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error(`sanitization check failed (${findings.length} finding(s)):`);
  for (const item of findings) {
    console.error(`  - ${item}`);
  }
  process.exit(1);
}

console.log(`sanitization check passed (${scanned} tracked files scanned)`);
