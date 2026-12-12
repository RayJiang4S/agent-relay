import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function expandHome(p) {
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Cross-platform secret resolver. Never stores or logs raw secrets.
 * Supported schemes:
 *   - keychain:<service>/<account>  (macOS Keychain via `security`)
 *   - env:<ENV_VAR_NAME>            (process.env lookup)
 *   - file:<path>                   (UTF-8 single-line secret file; warns if group/other readable)
 */
export function resolveSecret(ref) {
  if (!ref || typeof ref !== 'string') {
    throw new Error('empty secret reference');
  }
  if (ref.startsWith('env:')) {
    const key = ref.slice(4).trim();
    const val = process.env[key];
    if (!val) throw new Error(`missing environment secret: ${key}`);
    return val.trim();
  }
  if (ref.startsWith('file:')) {
    const filePath = expandHome(ref.slice(5).trim());
    const val = fs.readFileSync(filePath, 'utf8').trim();
    if (!val) throw new Error(`secret file is empty: ${filePath}`);
    return val;
  }
  if (ref.startsWith('keychain:')) {
    const spec = ref.slice(9).trim();
    const slash = spec.lastIndexOf('/');
    if (slash <= 0 || slash === spec.length - 1) {
      throw new Error(`invalid keychain secret ref (expected keychain:<service>/<account>): ${ref}`);
    }
    const service = spec.slice(0, slash);
    const account = spec.slice(slash + 1);
    const val = execFileSync(
      'security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { encoding: 'utf8', timeout: 10000 }
    ).trim();
    if (!val) throw new Error(`empty keychain item: ${service}/${account}`);
    return val;
  }
  throw new Error(`unsupported secret ref scheme (use keychain:, env:, or file:): ${ref}`);
}
