#!/usr/bin/env node
import fs from 'node:fs';
import { formatDiscordMarkdownText } from '../src/adapters/channel/discord-tables.mjs';

try {
  const input = fs.readFileSync(0, 'utf8');
  const output = formatDiscordMarkdownText(input);
  process.stdout.write(output);
} catch (err) {
  process.stderr.write(`discord-format-stdin error: ${err?.message || err}\n`);
  process.exit(1);
}
