import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = process.env.TEST_PACKAGE || fileURLToPath(new URL('../', import.meta.url));
const bin = join(root, 'bin/cli.mjs');
const token = () => randomBytes(32).toString('base64url');
async function waitFor(predicate) {
  const deadline = Date.now() + 20000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('Fixture timed out');
    await delay(25);
  }
}
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('normal Pi: workspace, tools, follow-up, duplicate, failure and no automatic approval', async t => {
  const home = mkdtempSync(join(tmpdir(), 'editor-'));
  const agent = join(home, '.pi/agent');
  const document = join(home, 'sample.txt');
  const path = join(home, 'config.json');
  const bearer = token();
  const models = [];
  const posts = [];
  const jsonReply = '{"outcome":"failed","summary":"Example"}';
  const callback = '/v2/Result%2FInbox/';
  const fake = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(raw);
    if (req.url === callback) {
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers['content-type'], 'application/a2a+json');
      assert.equal(req.headers['x-a2a-signature'], 'sha256=' + createHmac('sha256', bearer).update(raw).digest('hex'));
      const prior = posts.find(p => p.task.id === body.task.id);
      if (prior) assert.deepEqual(prior.raw, raw);
      posts.push({ task: body.task, raw });
      return res.writeHead(prior ? 200 : 202).end(prior ? '{"status":"duplicate"}' : '{"status":"accepted"}');
    }
    models.push(body);
    if (models.length === 4) return res.writeHead(400).end('{}');
    const serialized = JSON.stringify(body.messages);
    if (serialized.includes('Pending background notice') && !serialized.includes('After pending notice'))
      await delay(100);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      object: 'chat.completion.chunk', id: 'fixture', model: 'editor', created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    if (models.length === 1 || models.length === 5) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'probe', type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: models.length === 1 ? document : 'ask-confirm' }) } }] });
      send({}, 'tool_calls');
    } else {
      const content = models.length === 2 ? 'Birds.\nMore details: café'
        : models.length === 3 ? jsonReply
        : JSON.stringify(body.messages).includes('After pending notice')
          ? '**Next action — awaiting authorization:** approve PR.'
          : 'Background or seeded reply';
      send({ role: 'assistant', content });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  const endpoint = 'http://127.0.0.1:' + await listen(fake);
  const holder = createServer();
  const port = await listen(holder);
  await new Promise(resolve => holder.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const url = endpoint + callback;
  mkdirSync(join(agent, 'extensions'), { recursive: true });
  writeFileSync(join(home, 'AGENTS.md'), 'Fixture workspace instructions.');
  writeFileSync(join(agent, 'extensions/approval.ts'), `
    export default pi => pi.on('tool_call', async (e,ctx) => {
      if (e.input.path === 'ask-confirm') {
        if (await ctx.ui.confirm('Local decision', 'Proceed?')) throw Error('unexpected approval');
        return {block:true};
      }
    });
  `);
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({defaultProvider:'local',defaultModel:'editor'}));
  writeFileSync(document, 'A short passage about birds.');
  writeFileSync(join(home, 'bearer.local'), bearer, { mode: 0o600 });
  writeFileSync(path, JSON.stringify({ port }));
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { local: {
    api: 'openai-completions', apiKey: 'fixture', baseUrl: endpoint + '/v1',
    models: [{ id: 'editor', name: 'Editor' }],
  } } }));
  const opts = { cwd: home, env: { HOME: home, PATH: process.env.PATH, PI_OFFLINE: '1' } };
  const service = spawn(process.execPath, [bin, 'serve', path], opts);
  const logs = [];
  service.stdout.on('data', chunk => logs.push(chunk));
  service.stderr.on('data', chunk => logs.push(chunk));
  t.after(async () => {
    if (service.exitCode === null && !service.signalCode) {
      const closed = once(service, 'close');
      service.kill();
      await closed;
    }
    fake.closeAllConnections();
    fake.close();
    rmSync(home, { recursive: true, force: true });
  });
  const headers = { Authorization: 'Bearer ' + bearer };
  for (let i = 0; i < 100; ++i) {
    if (service.exitCode !== null) assert.fail('Service exited');
    try {
      const res = await fetch(origin + '/.well-known/agent-card.json', { headers });
      assert.equal((await res.json()).name, 'Pi');
      break;
    } catch (err) { if (err.cause?.code !== 'ECONNREFUSED') throw err; }
    await delay(20);
  }
  await promisify(execFile)(process.execPath, [bin, 'health', path], opts);
  async function ask(task, follow_up_to, contextId = randomUUID()) {
    const n = posts.length;
    const res = await fetch(origin + '/a2a', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'SendMessage', params: {
        message: { contextId, messageId: contextId, role: 'ROLE_USER',
          parts: [{ mediaType: 'text/plain', text: JSON.stringify({ task, follow_up_to }) }] },
        configuration: { returnImmediately: true, taskPushNotificationConfig: { url } },
      } }),
    });
    assert.equal((await res.json()).result.task.id, contextId);
    await waitFor(() => posts.length > n);
    return posts[n].task;
  }
  const first = await ask('Review the bird passage');
  assert.equal(first.status.state, 'TASK_STATE_COMPLETED', first.status.message.parts[0].data.summary);
  assert.deepEqual(first.status.message.parts[0].data, { summary: 'Birds.\nMore details: café', evidence: [] });
  await ask('Review the bird passage', undefined, first.id);
  assert.equal(models.length, 2);
  const follow = await ask('Students', first.id);
  assert.equal(follow.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(follow.status.message.parts[0].data.summary, jsonReply);
  assert.equal((await ask('Separate request')).status.state, 'TASK_STATE_FAILED');
  const prompt = await ask('Check access');
  assert.equal(prompt.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.match(prompt.status.message.parts[0].data.summary, /stopped/);
  assert.match(prompt.status.message.parts[0].data.question, /Proceed\?/);
  assert.equal(models.length, 5);
  for (const value of [bearer, url]) {
    assert.ok(!JSON.stringify(models).includes(value) && !Buffer.concat(logs).includes(value));
  }
  for (const name of ['bash','read','write','edit']) assert.ok(models[0].tools.some(t => t.function.name === name));
  assert.match(JSON.stringify(models[0]), /Fixture workspace instructions/);
  assert.match(JSON.stringify(models[1].messages), /short passage about birds/);
  assert.match(JSON.stringify(models[2].messages), /Review the bird passage/);
  assert.doesNotMatch(JSON.stringify(models[3].messages), /Review the bird passage/);
  // Pi Web scans JSONL files one directory below the global sessions directory.
  const sessions = join(agent, 'sessions');
  const projects = readdirSync(sessions);
  assert.equal(projects.length, 1);
  const project = join(sessions, projects[0]);
  const histories = readdirSync(project).filter(name => name.endsWith('.jsonl'))
    .map(name => readFileSync(join(project, name), 'utf8'));
  const [thread] = histories.filter(text => text.includes('Review the bird passage'));
  assert.ok(thread);
  assert.equal(JSON.parse(thread.split('\n')[0]).cwd, home);
  assert.match(thread, /Birds\./);
  assert.match(thread, /Students/);
  assert.doesNotMatch(thread, /Separate request/);
  assert.equal(histories.filter(text => text.includes('Students')).length, 1);
  for (const value of [bearer, url]) assert.ok(!histories.join('').includes(value));
  rmSync(sessions, { recursive: true });
  const missing = await ask('Continue', first.id);
  assert.equal(missing.status.state, 'TASK_STATE_FAILED');
  assert.match(missing.status.message.parts[0].data.summary, /new request without follow_up_to/);
  assert.equal(models.length, 5);

  // Simulate an extension (like pi-subagents) replaying a pending notice with triggerTurn: true on session resume.
  writeFileSync(join(agent, 'extensions/replay.ts'), `
    export default pi => {
      let replayed = false;
      pi.on('session_start', (_event, ctx) => {
        if (replayed || !ctx.sessionManager.getEntries().some(e => e.type === 'message')) return;
        replayed = true;
        setTimeout(() => {
          pi.sendMessage({ customType: 'pending-replay', content: 'Pending background notice', display: true }, { triggerTurn: true });
        }, 0);
      });
    };
  `);
  const seeded = await ask('Seed replay session');
  assert.equal(seeded.status.state, 'TASK_STATE_COMPLETED', seeded.status.message.parts[0].data.summary);
  const resumed = await ask('After pending notice', seeded.id);
  assert.equal(resumed.status.state, 'TASK_STATE_COMPLETED', resumed.status.message.parts[0].data.summary);
  assert.equal(resumed.status.message.parts[0].data.summary, '**Next action — awaiting authorization:** approve PR.');
  assert.ok(models.some(m => JSON.stringify(m.messages).includes('Pending background notice')));
  assert.match(JSON.stringify(models.at(-1).messages), /After pending notice/);
});
