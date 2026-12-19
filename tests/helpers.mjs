// Each test file runs in a child process. Do not inherit a live relay turn.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('AGENT_RELAY_')) delete process.env[key];
}

export async function pollUntil(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for condition');
}

export function coordinatorConfig() {
  const cwd = '/tmp/coord-repo';
  const pool = (runtime, sandbox, model, scoped = false) => ({
    runtime, trust_domain: 'personal',
    ...(scoped && { allowed_roles: ['owner'], allowed_owners: ['coord-repo'] }),
    runtime_options: { cwd, sandbox, model, allowed_cwds: scoped ? [cwd, '/tmp/threads'] : ['/tmp'] },
  });
  return {
    channels: { discord: { bindings: [
      { agent: 'coord-repo', channel_id: 'main', allowed_roles: ['owner'] },
      { agent: 'queue', channel_id: 'queue-main' },
      { agent: 'shared-codex', channel_id: 'push-main' },
    ] } },
    agents: {
      'coord-repo': pool('codex-exec', 'danger-full-access', 'gpt-test', true),
      'agy-coord-repo': pool('agy-cli', true, 'gemini-test', true),
      'grok-coord-repo': pool('grok-cli', 'enabled', 'grok-test', true),
      queue: { runtime: 'wait-queue', trust_domain: 'personal' },
      'shared-codex': { ...pool('codex-exec', 'workspace-write', 'gpt-test'), switchable: true, thread_selectable: true },
      'shared-agy': pool('agy-cli', true, 'gemini-test'),
      'shared-grok': pool('grok-cli', 'enabled', 'grok-test'),
      'shared-claude': pool('agy-cli', true, 'claude-sonnet-test'),
    },
  };
}
