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
