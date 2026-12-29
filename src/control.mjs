import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { limits, portOf, readSecret, secretSource, validSecret } from './settings.mjs';

const execute = promisify(execFile);
async function systemctl(...args) {
  const { stdout } = await execute('/usr/bin/systemctl', ['--user', ...args], { timeout: 35000, maxBuffer: 4096 });
  return stdout;
}
async function json(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT' && fallback !== undefined) return fallback; throw err; }
}
async function atomic(file, value) {
  const content = typeof value === 'string' ? value : JSON.stringify(value);
  const tmp = file + '.' + randomUUID();
  try {
    await writeFile(tmp, content + '\n', { flag: 'wx', mode: 0o600, flush: true });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

// Only operator-owned global settings choose the service, never project settings,
// card messages or remote text. Only status is returned, never stored secrets.
export async function control(message, home = homedir(), run = systemctl, openSecret) {
  const { a2aAsync: host } = await json(join(home, '.pi/agent/settings.json'), {});
  const name = host?.service ?? 'pi-a2a-async';
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(name) || typeof name !== 'string') throw Error();
  const unit = name + '.service';
  const dir = join(home, '.config', name);
  const file = key => join(dir, key);
  const managed = !!host;
  const settings = await json(file('config.json'), managed ? undefined : null);
  const port = settings === null && !managed ? 8181 : portOf(settings);
  const current = limits(await json(file('runtime.json'), {}));
  let secretState;
  try {
    readSecret(file('config.json'));
    secretState = secretSource(file('config.json')) === 'bearer.local' ? 'local' : 'host';
  } catch (err) { secretState = err.code === 'ENOENT' ? 'missing' : 'invalid'; }
  const hasSecret = secretState === 'local' || secretState === 'host';
  let state = 'unavailable', installed = false;
  try {
    const info = await run('show', unit, '-p', 'LoadState', '-p', 'ActiveState');
    installed = /^LoadState=loaded$/m.test(info);
    if (installed) state = /^ActiveState=(active|inactive|failed|activating|deactivating)$/m.exec(info)?.[1] ?? state;
  } catch { /* no user bus */ }
  const active = state === 'active';
  let optedIn = false;
  if (managed) {
    try { await stat(file('enabled')); optedIn = true; }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  const canEditSecret = !optedIn && (state === 'inactive' || (!managed && !installed));
  const snapshot = { port, ...current, state, managed, secretState, hasSecret, canEditSecret,
    installed, optedIn, configured: !!settings };
  const action = message?.action;
  if (action === 'refresh') return snapshot;
  const result = async notice => ({ ...await control({ action: 'refresh' }, home, run), notice });
  if (action === 'saveSecret') {
    if (!canEditSecret || message.confirm !== true || !openSecret) throw Error();
    const value = await openSecret(message.envelope);
    if (!validSecret(value)) throw Error();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const folder = await lstat(dir);
    if (!folder.isDirectory() || folder.uid !== process.getuid() || (folder.mode & 0o022)) throw Error();
    await atomic(file('bearer.local'), value);
    return { ...snapshot, secretState: 'local', hasSecret: true,
      notice: 'Shared secret saved.' };
  }
  if (action === 'save') {
    const next = limits({ workers: message.workers, timeout: message.timeout });
    const newPort = portOf({ port: message.port });
    if (newPort !== port && (managed || active)) throw Error();
    if (message.workers === undefined || message.timeout === undefined) throw Error();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!managed && (!settings || port !== newPort)) await atomic(file('config.json'), { port: newPort });
    await atomic(file('runtime.json'), next);
    return result(active ? 'Saved. Restart to apply changes.' : 'Settings saved.');
  }
  if (action === 'probe') {
    // A user-editable port must never receive a credential from the UI.
    const res = await fetch('http://127.0.0.1:' + port + '/.well-known/agent-card.json',
      { redirect: 'error', signal: AbortSignal.timeout(3000) });
    await res.body?.cancel();
    return result(res.status === 401 ? 'Listener answered and requires authentication.' : 'Unexpected listener response.');
  }
  if (!installed || !['enable', 'disable', 'restart'].includes(action) || message.confirm !== true) throw Error();
  if (action !== 'disable' && (!hasSecret || !settings)) throw Error();
  if (action === 'enable') {
    if (active) throw Error();
    let created = false;
    if (managed) {
      try { await writeFile(file('enabled'), '', { mode: 0o600, flag: 'wx' }); created = true; }
      catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    try { await run('enable', '--now', unit); }
    catch (err) {
      if (created) {
        await rm(file('enabled'), { force: true });
        await run('disable', '--now', unit);
      }
      throw err;
    }
  } else if (action === 'disable') {
    await run('disable', '--now', unit);
    if (managed) await rm(file('enabled'), { force: true });
  } else {
    if (!active) throw Error();
    await run('restart', unit);
  }
  return result('Service command finished. Check the current status.');
}
