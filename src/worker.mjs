import { PiRpcSession } from './rpc.mjs';
import { failure } from './protocol.mjs';

export function workerOptions({ cwd = process.cwd(), piBin = 'pi', env = process.env }, root) {
  // Let the Pi launcher choose its workspace and normal Pi Web session directory.
  return { piBin, cwd, args: ['--session-id', root], env };
}

function diagnostic(err) {
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (/^(?:timeout|No session|Session mismatch|Cancelled|Prompt consumed|Extension failure|RPC exited|interactive)$/.test(msg)
      || /^No final answer \(delivered=(?:true|false) aborted=(?:true|false) stop=[a-z_-]{1,32}\)$/i.test(msg)
      || /^Pi RPC (?:command (?:failed|timed out): [a-z_]+|exited \([\w-]+\)|is not running|start cancelled)$/.test(msg)) {
    return msg;
  }
  return err?.code || err?.name || 'unknown';
}

export async function runTask(job, options) {
  const { budgetMs = 600_000, launch = opts => new PiRpcSession(opts) } = options;
  const rpc = launch(workerOptions(options, job.root));
  let last, timer, promptAccepted = false, promptDelivered = false;
  const acceptPrompt = disposition => {
    if (disposition === 'handled' || promptAccepted) return;
    promptAccepted = true;
    if (disposition !== 'queued') {
      promptDelivered = true;
      last = undefined;
    }
  };
  const settled = new Promise((resolve, reject) => {
    rpc.on('error', reject);
    rpc.on('exit', () => reject(new Error('RPC exited')));
    rpc.on('response', res => {
      if (res.type === 'prompt' && res.success) acceptPrompt(res.data?.disposition);
    });
    rpc.on('event', event => {
      if (event.type === 'message_start' && event.message?.role === 'user' && promptAccepted) {
        promptDelivered = true;
        last = undefined;
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') last = event.message;
      if (event.type === 'extension_error') reject(new Error('Extension failure'));
      if (event.type === 'extension_ui_request' && ['confirm', 'select', 'input', 'editor', 'custom'].includes(event.method))
        reject(new Error('interactive', { cause: event }));
      if (event.type === 'agent_settled') {
        if (!promptAccepted) return;
        if (!promptDelivered || event.aborted || last?.stopReason !== 'stop' || !Array.isArray(last.content)) {
          const stop = typeof last?.stopReason === 'string' ? last.stopReason : 'none';
          reject(new Error(`No final answer (delivered=${promptDelivered} aborted=${Boolean(event.aborted)} stop=${stop})`));
        } else resolve(last.content.filter(p => p?.type === 'text').map(p => p.text).join(''));
      }
    });
    timer = setTimeout(() => reject(new Error('timeout')), budgetMs);
  });
  async function start() {
    const state = await rpc.start();
    if (job.parent && !state.messageCount) throw new Error('No session');
    if (state.sessionId !== job.root || !state.sessionFile
        || (!job.parent && state.messageCount !== 0))
      throw new Error('Session mismatch');
    if (rpc.stopped) throw new Error('Cancelled');
    // Send text, not an instruction to invoke a local slash command.
    // Queue as followUp if an extension (e.g. pending subagent notice replay) started a turn on resume.
    const result = await rpc.prompt(/^\s*[\/!]/.test(job.task) ? 'Message: ' + job.task : job.task, 'followUp');
    if (result?.disposition === 'handled') throw new Error('Prompt consumed');
    acceptPrompt(result?.disposition);
  }
  try {
    const [, text] = await Promise.all([start(), settled]);
    return { outcome: 'completed', summary: text, evidence: [] };
  } catch (err) {
    console.warn('A2A worker:', job.root, diagnostic(err));
    if (err.message === 'No session') return failure('No saved Pi session. Send a new request without follow_up_to.');
    if (err.message === 'interactive') {
      const { title, message } = err.cause;
      return {
        outcome: 'needs_input', evidence: [],
        summary: 'Pi stopped at an interactive prompt. No approval was granted. Send a new request with instructions.',
        question: [title, message].filter(Boolean).join(' — '),
      };
    }
    return failure(err.message === 'timeout' ? 'Task timed out.' : 'Pi or session failed.');
  } finally {
    clearTimeout(timer);
    await rpc.stop(); // do not release a slot if cleanup fails
  }
}
