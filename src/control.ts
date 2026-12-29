import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { limits, portOf, readSecret, readSettings, validSecret } from './settings.ts';

const execute = promisify(execFile);
async function systemctl(...args) {
  const { stdout } = await execute('/usr/bin/systemctl', ['--user', ...args], { timeout: 35000, maxBuffer: 4096 });
  return stdout;
}
export async function receiverService(agentDir) {
  let host;
  try { host = JSON.parse(await readFile(join(agentDir, 'settings.json'), 'utf8')).a2aAsync; }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  const name = host?.service ?? 'pi-a2a-async';
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw Error('Invalid service name');
  return { name, unit: name + '.service', managed: !!host };
}
async function atomic(file, value) {
  const content = typeof value === 'string' ? value : JSON.stringify(value);
  const tmp = file + '.' + randomUUID();
  try {
    await writeFile(tmp, content + '\n', { flag: 'wx', mode: 0o600, flush: true });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

async function readStatus(managed, unit, file, run) {
  const config = file('config.json');
  const { port: savedPort, ...current } = readSettings(config, !managed);
  const configured = savedPort !== null;
  const port = savedPort ?? 8181;
  let secretState = 'saved';
  try { readSecret(config); }
  catch (err) { secretState = err.code === 'ENOENT' ? 'missing' : 'invalid'; }
  let state = 'unavailable', installed = false;
  try {
    const info = await run('show', unit, '-p', 'LoadState', '-p', 'ActiveState');
    installed = /^LoadState=loaded$/m.test(info);
    if (/^LoadState=not-found$/m.test(info)) state = 'not-found';
    if (installed) state = /^ActiveState=(active|inactive|failed|activating|deactivating)$/m.exec(info)?.[1] ?? state;
  } catch { /* no user bus */ }
  const active = state === 'active';
  let optedIn = false;
  if (managed) {
    try { await stat(file('enabled')); optedIn = true; }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  const canEditSecret = !optedIn && (state === 'inactive' || (!managed && state === 'not-found'));
  return { port, ...current, state, managed, secretState, canEditSecret,
    installed, configured, toggle: active || optedIn ? 'disable' : 'enable' };
}

// Only operator-owned global settings choose the service, never project settings,
// card messages or remote text. Only status is returned, never stored secrets.
export async function control(message, home = homedir(), run = systemctl, openSecret) {
  const { name, unit, managed } = await receiverService(join(home, '.pi/agent'));
  const dir = join(home, '.config', name);
  const file = key => join(dir, key);
  const snapshot = () => readStatus(managed, unit, file, run);
  const status = await snapshot();
  const { port, configured, canEditSecret, installed, secretState } = status;
  const active = status.state === 'active';
  const action = message?.action;
  if (action === 'refresh') return status;
  const result = async notice => ({ ...await snapshot(), notice });
  if (action === 'saveSecret') {
    if (!canEditSecret || message.confirm !== true || !openSecret) throw Error();
    const value = await openSecret(message.envelope);
    if (!validSecret(value)) throw Error();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const folder = await lstat(dir);
    if (!folder.isDirectory() || folder.uid !== process.getuid() || (folder.mode & 0o022)) throw Error();
    await atomic(file('bearer.local'), value);
    return result('Shared secret saved.');
  }
  if (action === 'save') {
    const next = limits({ workers: message.workers, timeout: message.timeout });
    const newPort = portOf({ port: message.port });
    if (newPort !== port && (managed || active)) throw Error();
    if (message.workers === undefined || message.timeout === undefined) throw Error();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!managed && (!configured || port !== newPort)) await atomic(file('config.json'), { port: newPort });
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
  if (!installed || message.confirm !== true) throw Error();
  if (action !== 'disable' && (action !== (active ? 'restart' : 'enable')
      || secretState !== 'saved' || !configured)) throw Error();
  if (action === 'enable') {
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
    await run('restart', unit);
  }
  return result('Service command finished. Check the current status.');
}
