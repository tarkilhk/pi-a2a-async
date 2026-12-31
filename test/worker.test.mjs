import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runTask, PiRpcSession } from '../src/index.mjs';

function makeFixture(t, script) {
  const directory = mkdtempSync(join(tmpdir(), 'rpc-worker-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const piBin = join(directory, 'fixture.mjs');
  writeFileSync(piBin, `#!/usr/bin/env node\n${script}`, { mode: 0o700 });
  return { directory, piBin };
}

test('resumed session queues prompt as followUp when a startup replay turn is already streaming', async t => {
  const { directory, piBin } = makeFixture(t, `
    import { createInterface } from 'node:readline';
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    const emit = obj => console.log(JSON.stringify(obj));
    const input = createInterface({ input: process.stdin });
    input.on('line', line => {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') {
        emit({ type: 'response', id: cmd.id, success: true, data: {
          sessionId: arg('--session-id'), sessionFile: 'fixture.jsonl', messageCount: 4, isStreaming: true,
        } });
        return;
      }
      if (cmd.type === 'prompt') {
        if (cmd.streamingBehavior !== 'followUp') {
          emit({ type: 'response', id: cmd.id, success: false, error: 'Agent is already processing.' });
          return;
        }
        emit({ type: 'response', id: cmd.id, success: true, data: { disposition: 'queued' } });
        // Finish the startup replay turn first, then deliver the queued user prompt.
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
          content: [{ type: 'text', text: 'Replay notice answer' }] } });
        emit({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: cmd.message }] } });
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
          content: [{ type: 'text', text: 'Follow-up answer: ' + cmd.message }] } });
        emit({ type: 'agent_settled', aborted: false });
      }
    });
  `);
  const answer = await runTask(
    { root: randomUUID(), parent: randomUUID(), task: 'Check status' },
    { directory, cwd: directory, piBin, budgetMs: 5000, launch: opts => new PiRpcSession(opts) },
  );
  assert.deepEqual(answer, { outcome: 'completed', summary: 'Follow-up answer: Check status', evidence: [] });
});

test('ignores agent_settled from a startup replay turn that finishes before prompt acceptance', async t => {
  const { directory, piBin } = makeFixture(t, `
    import { createInterface } from 'node:readline';
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    const emit = obj => console.log(JSON.stringify(obj));
    const input = createInterface({ input: process.stdin });
    input.on('line', line => {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') {
        emit({ type: 'response', id: cmd.id, success: true, data: {
          sessionId: arg('--session-id'), sessionFile: 'fixture.jsonl', messageCount: 2, isStreaming: true,
        } });
        // Startup replay finishes right after get_state, before prompt arrives.
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
          content: [{ type: 'text', text: 'Stale replay answer' }] } });
        emit({ type: 'agent_settled', aborted: false });
        return;
      }
      if (cmd.type === 'prompt') {
        emit({ type: 'response', id: cmd.id, success: true, data: { disposition: 'started' } });
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
          content: [{ type: 'text', text: 'Fresh follow-up answer' }] } });
        emit({ type: 'agent_settled', aborted: false });
      }
    });
  `);
  const answer = await runTask(
    { root: randomUUID(), parent: randomUUID(), task: 'Continue investigation' },
    { directory, cwd: directory, piBin, budgetMs: 5000, launch: opts => new PiRpcSession(opts) },
  );
  assert.deepEqual(answer, { outcome: 'completed', summary: 'Fresh follow-up answer', evidence: [] });
});

test('fails closed and logs sanitized reason when queued follow-up never runs before agent_settled', async t => {
  const { directory, piBin } = makeFixture(t, `
    import { createInterface } from 'node:readline';
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    const emit = obj => console.log(JSON.stringify(obj));
    const input = createInterface({ input: process.stdin });
    input.on('line', line => {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') {
        emit({ type: 'response', id: cmd.id, success: true, data: {
          sessionId: arg('--session-id'), sessionFile: 'fixture.jsonl', messageCount: 2, isStreaming: true,
        } });
        return;
      }
      if (cmd.type === 'prompt') {
        emit({ type: 'response', id: cmd.id, success: true, data: { disposition: 'queued' } });
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
          content: [{ type: 'text', text: 'Must not leak replay answer' }] } });
        emit({ type: 'agent_settled', aborted: false });
      }
    });
  `);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { console.warn = origWarn; });
  const root = randomUUID();
  const answer = await runTask(
    { root, parent: randomUUID(), task: 'Sensitive prompt sentinel-xyz' },
    { directory, cwd: directory, piBin, budgetMs: 5000, launch: opts => new PiRpcSession(opts) },
  );
  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.summary, 'Pi or session failed.');
  assert.ok(warnings.some(line => line.includes(root) && line.includes('delivered=false')));
  assert.ok(!warnings.join('\n').includes('sentinel-xyz'));
});

test('logs hyphenated stopReason without degrading to Error', async t => {
  const { directory, piBin } = makeFixture(t, `
    import { createInterface } from 'node:readline';
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    const emit = obj => console.log(JSON.stringify(obj));
    const input = createInterface({ input: process.stdin });
    input.on('line', line => {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') {
        emit({ type: 'response', id: cmd.id, success: true, data: {
          sessionId: arg('--session-id'), sessionFile: 'fixture.jsonl', messageCount: 0, isStreaming: false,
        } });
        return;
      }
      if (cmd.type === 'prompt') {
        emit({ type: 'response', id: cmd.id, success: true, data: { disposition: 'started' } });
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'max-tokens',
          content: [{ type: 'text', text: 'Truncated' }] } });
        emit({ type: 'agent_settled', aborted: false });
      }
    });
  `);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { console.warn = origWarn; });
  const root = randomUUID();
  const answer = await runTask(
    { root, parent: null, task: 'Summarize' },
    { directory, cwd: directory, piBin, budgetMs: 5000, launch: opts => new PiRpcSession(opts) },
  );
  assert.equal(answer.outcome, 'failed');
  assert.ok(warnings.some(line => line.includes(root) && line.includes('stop=max-tokens')));
});
