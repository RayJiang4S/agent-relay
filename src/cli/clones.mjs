import { loadConfig } from '../core/config.mjs';
import { resolveActor } from '../core/clones.mjs';
import { collectListFlag, makeStore } from './flags.mjs';

export async function cmdClones([action, target], flags) {
  const config = loadConfig(flags.config);
  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  const owner = String(flags.owner || '').trim();
  const id = String(flags.id || '').trim();
  const show = c => console.log(`${c.clone_id} [${c.status}] ${c.name} runtime=${c.agent} thread=${c.thread_id}`);
  let result;
  if (action === 'list') {
    const clones = store.readClones({ includeArchived: Boolean(flags.all) })
      .filter(c => (!owner || c.owner === owner) && (!flags.status || c.status === flags.status));
    if (flags.json) console.log(JSON.stringify({ clones }, null, 2));
    else clones.forEach(show);
    return 0;
  }
  if (action === 'resolve') {
    result = resolveActor(target, {
      config, store, callerActor: flags.from || process.env.AGENT_RELAY_ACTOR,
      callerOwner: owner || (!flags.from && process.env.AGENT_RELAY_OWNER) || '',
    });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) console.log(result.actor);
    else console.error(result.reason);
    return result.ok ? 0 : 1;
  }
  if (action === 'archive') {
    result = await store.archiveClone(id);
  } else if (action === 'switch') {
    if (!id) throw new Error('missing_clone_id');
    const toRuntime = String(flags['to-runtime'] || '').trim();
    if (!toRuntime || !Object.hasOwn(config.agents, toRuntime)) throw new Error('unknown_runtime_agent:' + toRuntime);
    result = await store.switchCloneRuntime(id, {
      toRuntime, mode: flags.mode ?? 'summary', handoffPath: flags.handoff || '',
    });
  } else if (action === 'register' || action === 'update') {
    const fields = ['name', 'runtime-agent', 'cwd', 'worktree-repo', 'worktree-path', 'status', 'trust-domain'];
    if (action === 'register') {
      if (!Object.hasOwn(config.agents, owner)) throw new Error('unknown_owner:' + owner);
      fields.push('owner', 'slug', 'thread-id', 'channel-id', 'parent-channel-id');
    }
    const patch = {};
    for (const key of fields) {
      if (flags[key] !== undefined) patch[key.replaceAll('-', '_')] = String(flags[key]).trim();
    }
    for (const key of ['allow-peer-to', 'deny-peer-to']) {
      if (flags[key] !== undefined) patch[key.replaceAll('-', '_')] = collectListFlag(flags, key);
    }
    if ((action === 'register' || 'runtime_agent' in patch) && !Object.hasOwn(config.agents, patch.runtime_agent)) {
      throw new Error('unknown_runtime_agent:' + (patch.runtime_agent || ''));
    }
    result = action === 'register'
      ? await store.upsertClone(patch, { createOnly: true })
      : await store.updateClone(id, patch);
  } else {
    console.error('usage: agent-relay clones list|resolve|register|update|switch|archive');
    return 2;
  }
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else show(result);
  return 0;
}
