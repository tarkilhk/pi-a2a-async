import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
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

test('standalone service: real Pi RPC, simulated editor model, permitted and blocked reads', async t => {
  const home = mkdtempSync(join(tmpdir(), 'editor-'));
  const agent = join(home, '.pi/agent');
  const document = join(home, 'sample.txt');
  const secretFile = join(home, 'editor.bearer');
  const path = join(home, 'config.json');
  const bearer = token();
  const models = [];
  const posts = [];
  const grants = new Map();
  const fake = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (req.url === '/a2a/notifications') {
      assert.ok(grants.get(body.task.id) === req.headers.authorization);
      posts.push(body.task);
      return res.writeHead(202).end('{"status":"accepted"}');
    }
    models.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      object: 'chat.completion.chunk', id: 'fixture', model: 'editor', created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    if (models.length <= 2) {
      const file = models.length === 1 ? document : secretFile;
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'probe' + models.length, type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: file }) } }] });
      send({}, 'tool_calls');
    } else {
      const result = models.length === 3
        ? { outcome: 'needs_input', summary: 'Audience missing.', evidence: [], question: 'Who will read it?' }
        : models.length === 4 ? { outcome: 'completed', summary: 'Clear for students.', evidence: ['Passage'] }
        : { outcome: 'failed', summary: 'No text supplied.', evidence: [] };
      send({ role: 'assistant', content: JSON.stringify(result) });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  const endpoint = 'http://127.0.0.1:' + await listen(fake);
  const holder = createServer();
  const port = await listen(holder);
  await new Promise(resolve => holder.close(resolve));
  const config = JSON.parse(readFileSync(join(root, 'examples/agent.json')));
  const url = endpoint + '/a2a/notifications';
  const origin = 'http://127.0.0.1:' + port;
  config.listen.port = port;
  config.origin = origin;
  config.directory = join(home, 'state');
  config.senders = [{ id: 'editor', bearerFile: secretFile, allowedCallbackUrls: [url] }];
  Object.assign(config.profile, { model: 'local/editor', tools: ['read'], readFiles: [document] });
  mkdirSync(agent, { recursive: true });
  writeFileSync(document, 'A short passage about birds.');
  writeFileSync(secretFile, bearer, { mode: 0o600 });
  writeFileSync(path, JSON.stringify(config));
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
      assert.equal((await res.json()).name, 'Research Desk');
      break;
    } catch (err) { if (err.cause?.code !== 'ECONNREFUSED') throw err; }
    await delay(20);
  }
  await promisify(execFile)(process.execPath, [bin, 'health', path], opts);
  async function ask(task, follow_up_to) {
    const contextId = randomUUID();
    const credentials = token();
    grants.set(contextId, 'Bearer ' + credentials);
    const res = await fetch(origin + '/a2a', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'SendMessage', params: {
        message: { contextId, messageId: contextId, role: 'ROLE_USER',
          parts: [{ mediaType: 'text/plain', text: JSON.stringify({ task, follow_up_to }) }] },
        configuration: { returnImmediately: true,
          taskPushNotificationConfig: { url, authentication: { scheme: 'Bearer', credentials } } },
      } }),
    });
    assert.equal((await res.json()).result.task.id, contextId);
    await waitFor(() => posts.some(p => p.id === contextId));
    return posts.find(p => p.id === contextId);
  }
  const first = await ask('Review the bird passage');
  assert.equal(first.status.state, 'TASK_STATE_INPUT_REQUIRED', first.status.message.parts[0].data.summary);
  assert.equal((await ask('Students', first.id)).status.state, 'TASK_STATE_COMPLETED');
  assert.equal((await ask('Separate request')).status.state, 'TASK_STATE_FAILED');
  const history = JSON.stringify(models);
  for (const value of [bearer, url, ...Array.from(grants.values(), v => v.slice(7))]) {
    assert.ok(!history.includes(value) && !Buffer.concat(logs).includes(value));
  }
  assert.deepEqual(models[0].tools.map(tool => tool.function.name), ['read']);
  assert.match(JSON.stringify(models[2].messages), /short passage about birds/);
  assert.match(JSON.stringify(models[2].messages), /Not permitted/);
  assert.match(JSON.stringify(models[3].messages), /Review the bird passage/);
  assert.doesNotMatch(JSON.stringify(models[4].messages), /Review the bird passage/);
  assert.equal(readdirSync(join(config.directory, 'sessions')).length, 2);
});
