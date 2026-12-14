import { DiscordChannelAdapter } from './discord.mjs';

const channelFactories = new Map([
  ['discord', () => new DiscordChannelAdapter()],
]);

export function hasChannelAdapter(name) {
  return channelFactories.has(String(name || '').toLowerCase());
}

export function createChannelAdapter(name) {
  const key = String(name || 'discord').toLowerCase();
  const factory = channelFactories.get(key);
  if (!factory) {
    throw new Error(
      `unsupported channel adapter: ${name} (available: ${[...channelFactories.keys()].join(', ')})`
    );
  }
  return factory();
}

export function listChannelAdapters() {
  return [...channelFactories.keys()];
}
