import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { card, cardPath, receiver } from './protocol.mjs';
import { Queue, consumers } from './queue.mjs';
import { investigate } from './worker.mjs';

export { investigate, workerOptions } from './worker.mjs';
export { PiRpcSession } from './rpc.mjs';

const string = value => typeof value === 'string' && value.trim().length > 0;
function check(ok) {
  if (!ok) throw new Error('Invalid receiver configuration');
}
function absolute(path) {
  check(string(path));
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  check(isAbsolute(path));
  return path;
}
function canonical(value, path) {
  const url = string(value) && URL.parse(value);
  return url && value === url.origin + path && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)));
}

export function configure(settings) {
  const { listen, origin, identity, budgetMs, workerLimit, profile } = settings;
  check(['127.0.0.1', '::1'].includes(listen?.host) && Number.isInteger(listen.port)
    && listen.port >= 1 && listen.port <= 65535 && canonical(origin, ''));
  check(Number.isInteger(budgetMs) && budgetMs > 0 && budgetMs <= 86_400_000
    && Number.isInteger(workerLimit) && workerLimit > 0 && workerLimit <= 32);
  check(string(identity?.name) && string(identity.description) && string(identity.version)
    && Array.isArray(identity.skills) && identity.skills.length && identity.skills.every(skill =>
      string(skill.id) && string(skill.name) && string(skill.description)
      && Array.isArray(skill.tags) && skill.tags.every(string)));
  const { name, description, version, skills } = identity;
  const ids = new Set();
  const keys = new Set();
  const files = new Set();
  check(Array.isArray(settings.senders) && settings.senders.length);
  const senders = settings.senders.map(({ id, bearerFile, allowedCallbackUrls }) => {
    check(string(id) && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) && !ids.has(id)
      && Array.isArray(allowedCallbackUrls) && allowedCallbackUrls.length
      && allowedCallbackUrls.every(url => canonical(url, '/a2a/notifications')));
    const path = absolute(bearerFile);
    const stat = statSync(path);
    check(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077));
    const bearer = readFileSync(path, 'utf8').trimEnd();
    check(/^[!-~]{32,512}$/.test(bearer) && !keys.has(bearer));
    ids.add(id);
    keys.add(bearer);
    files.add(stat.dev + ':' + stat.ino);
    return { id, bearer, allowedCallbackUrls };
  });
  check(string(profile?.prompt) && Array.isArray(profile.tools) && profile.tools.every(tool =>
    string(tool) && /^(?:read|tool_search|codemode|mcp__[a-zA-Z0-9_.-]+__[a-zA-Z0-9_.-]+)$/.test(tool)));
  const directory = resolve(absolute(settings.directory));
  check(directory !== '/' && directory !== homedir());
  const readFiles = (profile.readFiles ?? []).map(absolute);
  for (const path of readFiles) {
    const stat = statSync(path);
    check(stat.isFile() && !files.has(stat.dev + ':' + stat.ino) && !resolve(path).startsWith(directory + '/'));
  }
  if (profile.tools.includes('read')) check(readFiles.length);
  if (profile.extension) check(isAbsolute(profile.extension.path) && statSync(profile.extension.path).isFile()
    && string(profile.extension.command) && profile.extension.command !== 'a2a-worker-guard');
  if (profile.model !== undefined) check(string(profile.model) && !profile.model.startsWith('-'));
  if (profile.piBin !== undefined) check(string(profile.piBin));
  check(Array.isArray(profile.inherit ?? []) && (profile.inherit ?? []).every(k =>
    /^[A-Z][A-Z0-9_]*$/.test(k) && !k.startsWith('PI_A2A_')));
  return { listen, origin, identity: { name, description, version, skills }, senders,
    directory, budgetMs, workerLimit, profile: { ...profile, readFiles } };
}

export async function health(config) {
  const { host, port } = config.listen;
  const url = 'http://' + (host === '::1' ? '[::1]' : host) + ':' + port + cardPath;
  for (const { bearer } of config.senders) {
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + bearer },
      redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!res.ok || !isDeepStrictEqual(await res.json(), card(config))) throw new Error('Invalid card');
  }
}

export function fatal() {
  console.error('Receiver failure: check configuration, listener, queue format and worker cleanup.');
  process.exit(1);
}

export function serve(config, adapter = {}) {
  const { directory, profile, budgetMs, listen } = config;
  const credentials = config.senders.map(peer => peer.bearer);
  const extra = (profile.inherit ?? []).map(name => process.env[name]);
  check(extra.every(value => value && !credentials.includes(value)));
  const redact = text => {
    if (extra.some(secret => text.includes(secret))) return '[removed]';
    return adapter.redact ? adapter.redact(text) : text;
  };
  const queue = new Queue(config, redact);
  const runner = consumers(queue, (job, saveScope) =>
    investigate(job, { directory, profile, budgetMs, saveScope }, { ...adapter, redact }), fatal);
  const server = receiver(config, request => {
    queue.accept(request);
    runner.wake();
  }, redact);
  server.on('error', fatal);
  server.listen(listen.port, listen.host, runner.wake);
}
