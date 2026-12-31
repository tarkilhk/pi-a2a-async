import { EventEmitter } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const execute = promisify(execFile);
const stopWorkersScript = fileURLToPath(new URL('./cleanup.py', import.meta.url));
const processStartTicks = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8').split(/\)\s+/).at(-1).split(/\s+/)[19];
const processStartTicksAtLaunch = processStartTicks('self');

export class PiRpcSession extends EventEmitter {
  constructor({ piBin, cwd, env, requestTimeoutMs = 30_000, args }) {
    super();
    this.piBin = piBin;
    this.args = args;
    this.cwd = cwd;
    this.ownerId = randomUUID();
    this.ownerStartTicks = processStartTicksAtLaunch;
    this.env = { ...env, PI_A2A_OWNER: this.ownerId };
    this.ownedWorkersStopped = false;
    this.requestTimeoutMs = requestTimeoutMs;
    this.process = null;
    this.stdoutBuffer = '';
    this.pending = new Map();
    this.sequence = 0;
    this.stopped = false;
  }

  async start() {
    if (this.process) return;
    if (this.stopped) throw new Error('Pi RPC start cancelled');
    const child = spawn(this.piBin, ['--mode', 'rpc', ...this.args], {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.process = child;
    try { this.ownerStartTicks = processStartTicks(child.pid); } catch {}
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onStdout(chunk));
    child.stdin.on('error', (error) => this.#rejectPending(error));
    child.on('error', (error) => this.emit('error', error));
    child.on('close', (code, signal) => {
      this.process = null;
      this.#rejectPending(new Error(`Pi RPC exited (${code ?? signal ?? 'unknown'})`));
      if (!this.stopped) this.emit('exit', { code, signal });
    });
    return await this.command('get_state');
  }

  stop() {
    if (!this.stopPromise) this.stopPromise = this.#stop().catch((error) => {
      this.stopPromise = null;
      throw error;
    });
    return this.stopPromise;
  }

  async #stop() {
    this.stopped = true;
    const child = this.process;
    if (!child) {
      await this.#stopOwnedWorkers();
      return;
    }
    const closed = new Promise((resolve) => {
      // Descendants can inherit stdout. Wait for the direct worker, then
      // reap owned descendants before releasing admission capacity.
      if (this.process !== child || child.exitCode !== null || child.signalCode !== null) resolve();
      else {
        child.once('exit', resolve);
        child.once('close', resolve);
      }
    });
    if (child.exitCode === null && child.signalCode === null) {
      try { await this.command('abort', {}, 1_000); } catch {}
    }
    // Native RPC disposes owned workflows and timers when stdin closes.
    if (child.stdin?.writable) child.stdin.end();
    else if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try {
      // Admission capacity must not be released merely because SIGKILL was sent.
      await closed;
    } finally {
      clearTimeout(killTimer);
    }
    await this.#stopOwnedWorkers();
  }

  async #stopOwnedWorkers() {
    // Native asynchronous runners detach from the coordinator; closing its
    // stdin alone cannot prove its workers stopped. Verify inherited ownership
    // through Linux pidfds before allowing the service to reuse this slot.
    await execute('python3', [stopWorkersScript, '--owner', this.ownerId, '--start-ticks', this.ownerStartTicks], { timeout: 15_000, maxBuffer: 4_096, env: { PATH: process.env.PATH } });
    this.ownedWorkersStopped = true;
  }

  command(type, fields = {}, timeoutMs = this.requestTimeoutMs) {
    if (!this.process?.stdin.writable) throw new Error('Pi RPC is not running');
    const id = `rpc-${process.pid}-${++this.sequence}`;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pi RPC command timed out: ${type}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, type });
    });
    this.process.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    return response;
  }

  prompt(message, streamingBehavior) {
    return this.command('prompt', streamingBehavior ? { message, streamingBehavior } : { message });
  }

  #onStdout(chunk) {
    this.stdoutBuffer += chunk;
    let newline;
    while ((newline = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.emit('warning', new Error('Invalid Pi RPC JSON'));
        continue;
      }
      if (!message || typeof message !== 'object') {
        this.emit('warning', new Error('Invalid Pi RPC JSON'));
        continue;
      }
      if (message.type === 'response' && typeof message.id === 'string') {
        const pending = this.pending.get(message.id);
        if (pending) {
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.success) pending.resolve(message.data);
          else pending.reject(new Error(`Pi RPC command failed: ${pending.type}`));
          this.emit('response', {
            id: message.id, type: pending.type, success: Boolean(message.success), data: message.data,
          });
        }
      } else {
        this.emit('event', message);
      }
    }
  }

  #rejectPending(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }
}
