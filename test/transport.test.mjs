import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { receiver, cardPath, deliver, notification } from '../src/protocol.mjs';
import { Queue, consumers } from '../src/queue.mjs';

import { DatabaseSync } from 'node:sqlite';

const example = {
  id: 'editor', origin: 'http://127.0.0.1:8181',
  allowedCallbackUrls: ['http://127.0.0.1:8182/a2a/notifications'],
};
const token = () => randomBytes(32).toString('base64url');
const request = (task = 'Why did the nightly backup fail?', parent = null) => ({
  sender: 'editor', context: randomUUID(), task, parent, url: example.allowedCallbackUrls[0], token: token(),
});

// Wire example adapted from hermes-a2a-async PROTOCOL.md (997597b2).
const key = '1ad57bb8-70d9-422c-bd76-a98c32e92aac';
const rpcId = '2501da9c01424d4f8bc7c9f7ccdcbead';
const outcome = { outcome: 'completed', summary: 'The backup volume is full.', evidence: ['The write failed with ENOSPC.'] };
function envelope({ context, task, parent, url, token }, id = randomUUID().replaceAll('-', '')) {
  return { jsonrpc: '2.0', id, method: 'SendMessage', params: {
    message: { messageId: context, contextId: context, role: 'ROLE_USER',
      parts: [{ mediaType: 'text/plain', text: JSON.stringify(parent ? { task, follow_up_to: parent } : { task }) }] },
    configuration: { returnImmediately: true, taskPushNotificationConfig: {
      url, authentication: { scheme: 'Bearer', credentials: token },
    } },
  } };
}
const push = r => r.params.configuration.taskPushNotificationConfig;
const statusOf = body => JSON.parse(body).task.status;

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'a2a-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, origin: example.origin, workerLimit: 1, senders: [{ ...example, bearer: token() }] };
}

async function waitFor(check) {
  const end = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > end) assert.fail('Condition not reached');
    await sleep(10);
  }
}


async function client(t, config, accept) {
  const base = await listen(t, receiver(config, accept));
  const headers = { authorization: 'Bearer ' + config.senders[0].bearer, 'A2A-Version': '1.0', 'content-type': 'application/json' };
  const post = async body => (await fetch(base + '/a2a', {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(1500),
  })).json();
  return { base, headers, post };
}

test('pinned card, working ACK, one worker, stable push and separate follow-up grants', async t => {
  const config = fixture(t);
  const posts = [];
  const expected = new Map();
  const baseUrl = await listen(t, createServer(async (req, res) => {
    const bytes = [];
    for await (const part of req) bytes.push(part);
    const body = Buffer.concat(bytes).toString();
    const { task } = JSON.parse(body);
    assert.equal(req.url, '/a2a/notifications');
    assert.equal(req.headers['content-type'], 'application/a2a+json');
    assert.ok(req.headers.authorization === 'Bearer ' + expected.get(task.id));
    assert.ok(!body.includes(config.senders[0].bearer) && !body.includes(expected.get(task.id)));
    posts.push(body);
    res.writeHead(202).end('{"status":"accepted"}');
  }));
  const url = baseUrl + '/a2a/notifications';
  config.senders[0].allowedCallbackUrls = [url, ...example.allowedCallbackUrls];
  const q = new Queue(config);
  const gate = Promise.withResolvers();
  const calls = [];
  const runner = consumers(q, async job => {
    calls.push(job);
    await gate.promise;
    return outcome;
  }, assert.fail);
  t.after(() => { runner.stop(); q.db.close(); });
  const { base, headers, post } = await client(t, config, req => { q.accept(req); runner.wake(); });
  assert.equal((await fetch(base + cardPath)).status, 401);
  assert.equal((await fetch(base + '/a2a', { method: 'POST', headers: { authorization: 'Bearer invalid' } })).status, 401);
  const card = await (await fetch(base + cardPath, { headers })).json();
  assert.deepEqual(card.supportedInterfaces, [{ url: config.origin + '/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
  assert.deepEqual(card.capabilities, { pushNotifications: true });
  const first = { ...request(), context: key, url };
  const next = { ...request('And yesterday?', key), url };
  const other = { ...request('Separate investigation'), url };
  for (const r of [first, next, other]) expected.set(r.context, r.token);
  const reply = await post(envelope(first, rpcId));
  assert.deepEqual(reply, { jsonrpc: '2.0', id: rpcId, result: { task: {
    id: key, contextId: key, status: { state: 'TASK_STATE_WORKING' },
  } } });
  const saved = q.lookup('editor', key);
  assert.notEqual(saved.root, key);
  const retry = envelope(first);
  assert.deepEqual(await post(retry), { ...reply, id: retry.id });
  for (const patch of [{ task: 'changed' }, { parent: other.context }, { token: token() }, { url: example.allowedCallbackUrls[0] }])
    assert.equal((await post(envelope({ ...first, ...patch }))).error.code, -32602);
  assert.equal((await post(envelope(next))).error.code, -32602);
  await post(envelope(other));
  assert.equal(calls.length, 1);
  assert.equal(posts.length, 0);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['history','parent','root','task']);
  for (const value of [config.senders[0].bearer, first.token, url, rpcId]) assert.ok(!JSON.stringify(calls).includes(value));
  gate.resolve();
  await waitFor(() => posts.length === 2 && !q.pending());
  const messageId = statusOf(posts[0]).message.messageId;
  assert.match(messageId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(JSON.parse(posts[0]), { task: { id: key, contextId: key, status: {
    state: 'TASK_STATE_COMPLETED', message: { messageId, role: 'ROLE_AGENT', parts: [{ data: {
      summary: 'The backup volume is full.', evidence: ['The write failed with ENOSPC.'],
    } }] },
  } } });
  assert.notEqual(calls[0].root, calls[1].root);
  assert.deepEqual((await post(envelope(first))).result, reply.result);
  await waitFor(() => posts.length === 3 && !q.pending());
  assert.equal(posts[2], posts[0]);
  assert.equal(calls.length, 2);
  assert.equal(q.lookup('editor', key).expires, saved.expires);
  assert.ok((await post(envelope({ ...next, token: first.token }))).error);
  await post(envelope(next));
  await waitFor(() => posts.length === 4 && !q.pending());
  assert.equal(calls[2].root, calls[0].root);
  assert.equal(calls[2].parent, key);
  assert.deepEqual(calls[2].history, [{ task: first.task, scope: null }]);
});

test('reject malformed or unapproved grants and secret injection before acceptance', async t => {
  const config = fixture(t);
  let accepted = 0;
  const { post } = await client(t, config, () => { accepted++; });
  const url = config.senders[0].allowedCallbackUrls[0];
  for (const mutate of [
    r => r.method = 'GetTask', r => r.params.callback = 'x', r => r.session = 'other',
    r => r.params.message.role = 'ROLE_AGENT', r => r.params.message.contextId = 'bad',
    r => r.params.message.messageId = randomUUID(),
    r => r.params.message.parts.push({}), r => r.params.message.parts[0].url = 'file:///tmp',
    r => delete r.params.configuration, r => r.params.configuration.returnImmediately = 1,
    r => delete r.params.configuration.taskPushNotificationConfig,
    r => r.params.configuration.allowedCallbackUrls = [url],
    r => push(r).tenant = 'x', r => delete push(r).authentication,
    r => push(r).authentication.scheme = 'Basic', r => push(r).authentication.extra = true,
    r => r.id = push(r).authentication.credentials,
    ...[null, 'x', 1, token() + '=', 'x'.repeat(43), '+'.repeat(43), config.senders[0].bearer]
      .map(value => r => push(r).authentication.credentials = value),
    ...[null, url + '/', url + '?', url + '#', url + '?q=x', url + '/..', url + '%00',
      url.replace('127', 'user@127'), url.replace('127', 'evil.test/127'), url.replace('127.0.0.1', '127.1'),
      url.replace('a2a', '%612a'), url.replace('a2a', 'x/../a2a'), url.replace('8182','8184'), 'file:///tmp']
      .map(value => r => push(r).url = value),
    ...['not json', 'null', '{"task":"  "}', '{"task":"x","follow_up_to":null}',
      ...['credentials', 'callback_url', 'session', 'permissions'].map(k => JSON.stringify({ task: 'x', [k]: 'bad' }))]
      .map(value => r => r.params.message.parts[0].text = value),
  ]) {
    const item = request();
    const rpc = envelope(item);
    mutate(rpc);
    const response = await post(rpc);
    assert.ok(response.error);
    for (const secret of [config.senders[0].bearer, item.token, url]) assert.ok(!JSON.stringify(response).includes(secret));
  }
  const item = request();
  for (const task of [item.token, config.senders[0].bearer, 'token=unsafe', url, '😀'.repeat(2049)])
    assert.ok((await post(envelope({ ...item, task }))).error);
  assert.ok((await post(envelope(request('😀'.repeat(2048))))).result);
  assert.equal(accepted, 1);
});

test('push can be authenticated before the caller receives an ACK', async t => {
  const config = fixture(t);
  const first = request();
  const pushed = Promise.withResolvers();
  first.url = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { task } = JSON.parse(Buffer.concat(chunks));
    pushed.resolve(task.id === first.context && task.contextId === first.context
      && req.headers.authorization === 'Bearer ' + first.token);
    res.writeHead(202).end('{"status":"accepted"}');
  })) + '/a2a/notifications';
  config.senders[0].allowedCallbackUrls = [first.url];
  const q = new Queue(config);
  const runner = consumers(q, async () => outcome, assert.fail);
  t.after(() => { runner.stop(); q.db.close(); });
  const server = receiver(config, r => { q.accept(r); runner.wake(); });
  // Simulate a delayed response on the dispatch link, not slow inference.
  server.prependListener('request', (req, res) => {
    const end = res.end.bind(res);
    res.end = data => pushed.promise.then(() => end(data));
  });
  const base = await listen(t, server);
  const response = await fetch(base + '/a2a', {
    method: 'POST', body: JSON.stringify(envelope(first)), signal: AbortSignal.timeout(3000),
    headers: { authorization: 'Bearer ' + config.senders[0].bearer, 'a2a-version': '1.0', 'content-type': 'application/json' },
  });
  assert.equal((await response.json()).result.task.id, first.context);
  assert.ok(await pushed.promise);
  await waitFor(() => !q.pending());
});

test('lost ACK and push reply, restart recovery, isolation, no repeated inference', async t => {
  const config = fixture(t);
  const attempts = [];
  const first = request();
  const base = await listen(t, createServer(async (req, res) => {
    const bytes = [];
    for await (const part of req) bytes.push(part);
    const body = Buffer.concat(bytes).toString();
    if (JSON.parse(body).task.id === first.context) assert.ok(req.headers.authorization === 'Bearer ' + first.token);
    attempts.push(body);
    if (attempts.length === 1) req.socket.destroy();
    else res.writeHead(200).end('{"status":"duplicate"}');
  }));
  first.url = base + '/a2a/notifications';
  config.senders[0].allowedCallbackUrls = [first.url];
  let q = new Queue(config);
  assert.throws(() => new Queue(config), /locked/);
  assert.equal(statSync(config.directory).mode & 0o777, 0o700);
  assert.equal(statSync(join(config.directory, 'queue.sqlite3')).mode & 0o777, 0o600);
  const second = { ...request(), url: first.url };
  const third = { ...request(), url: first.url };
  for (const req of [first, second, third]) q.accept(req);
  q.finish(q.claim(), outcome);
  await q.send(q.pending());
  assert.equal(JSON.parse(attempts[0]).task.id, first.context);
  const due = q.pending().due;
  assert.ok(due > Date.now());
  assert.equal(q.claim().context, second.context);
  q.db.close();
  const foreign = new Queue({ ...config, senders: [{ ...config.senders[0], id: 'other' }] });
  assert.throws(() => foreign.accept({ ...request('followup', first.context), sender: 'other', url: first.url }), /parent/);
  assert.equal(foreign.pending(), undefined);
  foreign.db.close();
  q = new Queue(config);
  t.after(() => q.db.close());
  assert.equal(q.lookup('editor', first.context).due, due);
  const interrupted = statusOf(q.lookup('editor', second.context).body);
  assert.equal(interrupted.state, 'TASK_STATE_FAILED');
  assert.match(interrupted.message.parts[0].data.summary, /interrupted/);
  assert.equal(q.claim().context, third.context);
  assert.equal(q.claim(), undefined);
  await q.send(q.pending());
  await sleep(Math.max(0, due - Date.now()) + 20);
  await q.send(q.pending());
  assert.equal(q.pending(), undefined);
  assert.equal(attempts[0], attempts[2]);
  q.accept({ ...request('continue', second.context), url: first.url });
  assert.equal(q.claim().root, q.lookup('editor', second.context).root);
});

test('408, 429, 5xx, timeout, no redirects, exact receipts and allowlist recheck', async t => {
  const config = fixture(t);
  let count = 0;
  let status;
  const base = await listen(t, createServer((req, res) => {
    count++;
    if (status === 'timeout') return;
    res.writeHead(status, { location: '/elsewhere' }).end('{"status":"accepted"}');
  }));
  const url = base + '/a2a/notifications';
  const grant = { url, body: '{}', token: token(), expires: Date.now() + 5000 };
  assert.ok((await deliver(config.senders[0], grant)).diagnosis);
  config.senders[0].allowedCallbackUrls = [url];
  for (status of ['timeout', 408, 429, 502, 302, 400, 403, 409, 200, 202]) {
    const response = await deliver({ ...config.senders[0], deliveryMs: 200 }, grant);
    assert.equal(!!response.retry, ['timeout', 408, 429, 502].includes(status));
    assert.equal(response.diagnosis === null, status === 202);
  }
  assert.equal(count, 10);
});

test('401 revokes the grant, even when an identical retry races delivery', async t => {
  const config = fixture(t);
  const first = request();
  let q;
  first.url = await listen(t, createServer((req, res) => {
    q.accept(first);
    res.writeHead(401).end();
  })) + '/a2a/notifications';
  config.senders[0].allowedCallbackUrls = [first.url];
  q = new Queue(config);
  t.after(() => q.db.close());
  const logs = [];
  t.mock.method(console, 'warn', (...parts) => logs.push(parts.join(' ')));
  q.accept(first);
  q.finish(q.claim(), outcome);
  await q.send(q.pending());
  q.accept(first);
  assert.equal(q.pending(), undefined);
  assert.equal(q.lookup('editor', first.context).diagnosis, 'HTTP 401');
  assert.equal(q.db.prepare('SELECT count(token) n FROM jobs').get().n, 0);
  assert.equal(logs.length, 1);
  for (const value of [config.senders[0].bearer, first.token, first.url, first.task]) assert.ok(!logs[0].includes(value));
});

test('idle grant expiry, replay tombstones, stale delivery handles and offline expiry', async t => {
  const config = fixture(t);
  const first = request();
  const second = request();
  const start = Date.now();
  const day = 86400_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  let q = new Queue(config);
  q.accept(first);
  q.finish(q.claim(), outcome);
  const stale = q.pending();
  const runner = consumers(q, assert.fail, assert.fail);
  runner.wake();
  t.mock.timers.tick(day - 1);
  q.accept(first);
  assert.equal(q.lookup('editor', first.context).expires, start + day);
  assert.ok(q.pending());
  t.mock.timers.tick(1);
  assert.equal(q.pending(), undefined);
  runner.stop();
  q.accept(first);
  assert.equal(q.claim(), undefined);
  assert.equal(q.pending(), undefined);
  assert.throws(() => q.accept({ ...first, token: token() }), /Conflicting/);
  await q.send(stale);
  q.accept(second);
  q.db.close();
  t.mock.timers.tick(day);
  q = new Queue(config);
  assert.equal(q.claim(), undefined);
  assert.equal(q.lookup('editor', second.context).state, 'expired');
  assert.equal(q.db.prepare('SELECT count(token)+count(url)+count(body)+count(task) n FROM jobs').get().n, 0);
  q.db.close();
  const db = readFileSync(join(config.directory, 'queue.sqlite3'));
  for (const value of [first.token, second.token, first.url]) assert.ok(!db.includes(value));
});

test('reject incompatible queues without rewriting existing data', t => {
  const config = fixture(t);
  const path = join(config.directory, 'queue.sqlite3');
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE jobs(task TEXT); INSERT INTO jobs VALUES('preserve')");
  old.close();
  const original = readFileSync(path);
  assert.throws(() => new Queue(config), /Incompatible/);
  assert.deepEqual(readFileSync(path), original);
});

test('closed normalized report schema, byte limits, no credential or registration in results', t => {
  const config = fixture(t);
  const q = new Queue(config);
  t.after(() => q.db.close());
  const first = request();
  const valid = { ...outcome, outcome: 'needs_input', question: 'Which night?' };
  q.accept(first);
  q.finish(q.claim(), valid);
  const status = statusOf(q.lookup('editor', first.context).body);
  assert.equal(status.state, 'TASK_STATE_INPUT_REQUIRED');
  const { outcome: _, ...data } = valid;
  assert.deepEqual(status.message.parts, [{ data }]);
  const secrets = [first.token, first.url, config.senders[0].bearer];
  for (const patch of [{ question: '?' }, { outcome: 'needs_input' }, { evidence: [1] },
    ...secrets.map(value => ({ evidence: [value] })), { logs: 'dump' }, { summary: 'a\nb' },
    { summary: 'Bearer secret' }, { summary: '😀'.repeat(2048) }]) {
    const invalid = notification(key, { ...outcome, ...patch }, secrets);
    assert.equal(statusOf(invalid).state, 'TASK_STATE_FAILED');
    for (const value of secrets) assert.ok(!invalid.includes(value));
  }
  const overhead = Buffer.byteLength(JSON.stringify({ context_id: key, ...outcome, summary: '' }));
  for (const size of [8192, 8193]) {
    const body = notification(key, { ...outcome, summary: 'x'.repeat(size - overhead) }, []);
    assert.ok(Buffer.byteLength(body) <= 16384);
    assert.equal(statusOf(body).state, size === 8192 ? 'TASK_STATE_COMPLETED' : 'TASK_STATE_FAILED');
  }
});

test('same UUID, different senders: independent roots and allowlists; concurrent siblings serialize', async t => {
  const config = fixture(t);
  const url = 'http://127.0.0.1:8183/a2a/notifications';
  config.senders.push({ id: 'reader', bearer: token(), allowedCallbackUrls: [url] });
  const q = new Queue(config);
  t.after(() => q.db.close());
  const { base, post, headers } = await client(t, config, r => q.accept(r));
  const first = request();
  const second = { ...request(), context: first.context, url };
  const other = async r => (await fetch(base + '/a2a', { method: 'POST', body: JSON.stringify(envelope(r)),
    headers: { ...headers, authorization: 'Bearer ' + config.senders[1].bearer } })).json();
  assert.ok((await post(envelope(first))).result);
  assert.ok((await other(first)).error);
  assert.ok((await post(envelope(second))).error);
  assert.ok((await other({ ...second, token: config.senders[0].bearer })).error);
  const a = q.claim();
  q.finish(a, outcome);
  assert.ok((await other({ ...request('Next', first.context), url })).error);
  assert.ok((await other(second)).result);
  const b = q.claim();
  assert.notEqual(a.root, b.root);
  q.finish(b, outcome);
  q.accept(request('one', first.context));
  q.accept(request('two', first.context));
  q.accept({ ...request('three', second.context), url, sender: 'reader' });
  const one = q.claim();
  assert.equal(one.root, a.root);
  assert.equal(q.claim().root, b.root);
  assert.equal(q.claim(), undefined);
  q.finish(one, outcome);
  assert.equal(q.claim().root, a.root);
});

test('worker pool limits concurrent roots', async t => {
  const config = fixture(t);
  config.workerLimit = 2;
  const q = new Queue(config);
  const gate = Promise.withResolvers();
  let busy = 0;
  let peak = 0;
  let done = 0;
  // Keep the fake delivery entirely in process.
  q.pending = () => undefined;
  const pool = consumers(q, async () => {
    peak = Math.max(peak, ++busy);
    await gate.promise;
    busy--;
    done++;
    return outcome;
  }, assert.fail);
  t.after(() => { pool.stop(); q.db.close(); });
  for (let i = 0; i < 5; i++) { q.accept(request()); pool.wake(); }
  await waitFor(() => busy === 2);
  gate.resolve();
  await waitFor(() => done === 5);
  assert.equal(peak, 2);
});
