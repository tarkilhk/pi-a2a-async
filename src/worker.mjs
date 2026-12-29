import { dirname, join } from 'node:path';
import { PiRpcSession } from './rpc.mjs';
import { failure } from './protocol.mjs';

export function workerOptions({ directory, cwd = process.cwd(), piBin = 'pi', env = process.env }, root) {
  return { piBin, cwd, sessionDir: join(directory, 'sessions', root), args: ['--session-id', root], env };
}

// Normal prose needs no special format. Accept an explicit report if Pi supplied one.
function answer(text) {
  try {
    const report = JSON.parse(text);
    if (['completed', 'failed', 'needs_input'].includes(report?.outcome) && typeof report.summary === 'string')
      return { evidence: [], ...report };
  } catch { /* ordinary text */ }
  return { outcome: 'completed', summary: text, evidence: [] };
}

export async function runTask(job, options) {
  const { budgetMs = 600_000, launch = opts => new PiRpcSession(opts) } = options;
  const rpc = launch(workerOptions(options, job.root));
  let last, timer;
  const settled = new Promise((resolve, reject) => {
    rpc.on('error', reject);
    rpc.on('exit', () => reject(new Error('RPC exited')));
    rpc.on('event', event => {
      if (event.type === 'message_end' && event.message.role === 'assistant') last = event.message;
      if (event.type === 'extension_error') reject(new Error('Extension failure'));
      if (event.type === 'extension_ui_request' && ['confirm', 'select', 'input', 'editor', 'custom'].includes(event.method))
        reject(new Error('interactive'));
      if (event.type === 'agent_settled') {
        if (event.aborted || last?.stopReason !== 'stop') reject(new Error('No final answer'));
        else resolve(last.content.filter(p => p.type === 'text').map(p => p.text).join(''));
      }
    });
    timer = setTimeout(() => reject(new Error('timeout')), budgetMs);
  });
  async function start() {
    const state = await rpc.start();
    if (state.sessionId !== job.root || dirname(state.sessionFile) !== rpc.sessionDir
        || (job.parent ? !state.messageCount : state.messageCount !== 0))
      throw new Error('Session mismatch');
    if (rpc.stopped) throw new Error('Cancelled');
    // Send text, not an instruction to invoke a local slash command.
    const result = await rpc.prompt(/^\s*[\/!]/.test(job.task) ? 'Message: ' + job.task : job.task);
    if (result?.disposition === 'handled') throw new Error('Prompt consumed');
  }
  try {
    const [, text] = await Promise.all([start(), settled]);
    return answer(text);
  } catch (err) {
    if (err.message === 'interactive') return {
      outcome: 'needs_input', evidence: [], summary: 'Pi requires local interaction. No approval was granted.',
      question: 'Can you handle the prompt locally and send a follow-up?',
    };
    return failure(err.message === 'timeout' ? 'Task timed out.' : 'Pi or session failed.');
  } finally {
    clearTimeout(timer);
    await rpc.stop(); // do not release a slot if cleanup fails
  }
}
