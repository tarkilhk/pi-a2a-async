import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { card, cardPath, receiver } from './protocol.mjs';
import { Queue, consumers } from './queue.mjs';
import { runTask } from './worker.mjs';
import { readSecret, readSettings } from './settings.mjs';

export { runTask, workerOptions } from './worker.mjs';
export { PiRpcSession } from './rpc.mjs';

export function configure(path, {
  directory = join(homedir(), '.local/share/pi-a2a-async'), name = 'Pi',
  piBin = 'pi', cwd = process.cwd(),
} = {}) {
  const { port, workers, timeout } = readSettings(path);
  return {
    port, origin: 'http://127.0.0.1:' + port, directory, secret: readSecret(path), piBin, cwd,
    budgetMs: timeout * 1000, workerLimit: workers,
    identity: { name, description: 'Asynchronous Pi tasks', version: '3.0.0',
      skills: [{ id: 'task', name: 'Task', description: 'Send a message to Pi', tags: ['async'] }] },
  };
}

export async function health(config) {
  const res = await fetch(config.origin + cardPath, { headers: { Authorization: 'Bearer ' + config.secret },
    redirect: 'error', signal: AbortSignal.timeout(3000) });
  if (!res.ok || !isDeepStrictEqual(await res.json(), card(config))) throw new Error('Invalid card');
}

export function fatal() {
  console.error('Receiver failure: check configuration, listener, queue and worker cleanup.');
  process.exit(1);
}

export function serve(config, redact = text => text) {
  const { directory, piBin, cwd, budgetMs } = config;
  const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => !v.includes(config.secret)));
  const queue = new Queue(config, redact);
  const runner = consumers(queue, job => runTask(job, { directory, piBin, cwd, budgetMs, env }), fatal);
  const server = receiver(config, request => {
    queue.accept(request);
    runner.wake();
  }, redact);
  server.on('error', fatal);
  server.listen(config.port, '127.0.0.1', runner.wake);
  return server;
}
