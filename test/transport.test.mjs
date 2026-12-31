import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Queue, consumers } from '../src/queue.mjs';
import { cardPath, deliver, notification, receiver, replyURL, signature } from '../src/protocol.mjs';

const secret = randomBytes(32).toString('base64url');
const path = '/Hooks//team%2fA/results/';
const good = 'https://example.org' + path;
const job = (parent = null) => ({ context: randomUUID(), task: 'Review', url: good, parent });
const report = { outcome: 'completed', summary: 'Done', evidence: [] };
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'tasks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, secret, workerLimit: 2 };
}
async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('Hermes v3 contract example: exact LF bytes, no final newline', () => {
  const body = `{
  "task": {
    "id": "1ad57bb8-70d9-422c-bd76-a98c32e92aac",
    "contextId": "1ad57bb8-70d9-422c-bd76-a98c32e92aac",
    "status": {
      "state": "TASK_STATE_COMPLETED",
      "message": {
        "messageId": "5245755e-9b77-4759-a576-97c24cba44c3",
        "role": "ROLE_AGENT",
        "parts": [{"data": {"summary":"The backup volume is full.","evidence":["The write failed with ENOSPC."]}}]
      }
    }
  }
}`;
  assert.equal(signature('example-shared-secret', Buffer.from(body)),
    'sha256=7dbb4945af77c0ce1693013eee6de789fe32093b682db54725583128f3da6cd9');
});

test('caller chooses the callback path; reject unsafe or rewritten URLs', () => {
  for (const base of ['https://example.org', 'http://example.org', 'http://127.0.0.1:123', 'http://[::1]', 'http://localhost']) {
    for (const route of ['/', '/a2a/notifications', '/receive', path, '/nested/a%20b']) {
      assert.equal(replyURL(base + route)?.href, base + route);
    }
  }
  for (const bad of ['ftp://example.org', 'https://x@host', 'https://@host', 'https://host:0',
    'https://host/..', 'https://host/%2e', 'http://127.1', 'https://host\\other'])
    assert.equal(replyURL(bad + path), null);
  for (const bad of [good+'?', good+'#', good+'?x=1', good+'path with space', good+'\n', ' '+good, {}, null])
    assert.equal(replyURL(bad), null);
});

test('one bearer, closed schemas, no old credentials, immediate durable ACK and retry binding', async t => {
  const config = fixture(t);
  const q = new Queue(config);
  const base = await listen(t, receiver(config, r => q.accept(r)));
  const headers = { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', 'A2A-Version': '1.0' };
  for (const endpoint of [cardPath, '/a2a']) {
    assert.equal((await fetch(base + endpoint, { method: endpoint === '/a2a' ? 'POST' : 'GET' })).status, 401);
  }
  assert.equal((await fetch(base + cardPath, { headers })).status, 200);
  const contextId = randomUUID();
  const send = async (input, push = { url:good }, id = randomUUID()) => {
    const res = await fetch(base+'/a2a', { method: 'POST', headers, body: JSON.stringify({
      jsonrpc: '2.0', id, method: 'SendMessage', params: { message: {
        role:'ROLE_USER', messageId:contextId, contextId, parts:[{ mediaType:'text/plain',text:JSON.stringify(input) }],
      }, configuration: { returnImmediately:true,taskPushNotificationConfig:push } },
    }) });
    const data = await res.json();
    assert.ok(!JSON.stringify(data).includes(secret));
    return data;
  };
  const input = {task:'Run basic checks'};
  const callback = {url:'http://example.org' + path};
  for (const bad of [{task:' '},{task:'Basic dXNlcjpwYXNz'},{task:'Authorization: Basic abc'},{task:'password=example'},
    {task:'passwd: example'},{task:'Authorization: abc'},{task:'{"OAuth token": "xyz"}'},{task:'> X-API-Key: abc'},
    {task:secret},{task:good},{...input,url:good},{...input,chat:'other'},
    {task:'é'.repeat(4097)}, {...input,follow_up_to:contextId}]) assert.ok((await send(bad)).error);
  const proseContext = randomUUID();
  const proseRes = await fetch(base+'/a2a', { method: 'POST', headers, body: JSON.stringify({
    jsonrpc: '2.0', id: 'prose-task', method: 'SendMessage', params: { message: {
      role:'ROLE_USER', messageId:proseContext, contextId:proseContext,
      parts:[{ mediaType:'text/plain', text:JSON.stringify({ task: '**Next action — awaiting authorization:** approve PR.' }) }],
    }, configuration: { returnImmediately:true, taskPushNotificationConfig:callback } },
  }) });
  assert.equal((await proseRes.json()).result.task.id, proseContext);
  assert.equal(q.claim().context, proseContext);
  assert.ok((await send(input,{url:good, authentication:{scheme:'Bearer',credentials:secret}})).error);
  assert.ok((await send(input,{})).error);
  assert.equal((await send(input, { url: 'ftp://example.org' + path })).error.code, -32602);
  assert.ok((await send(input,undefined,secret)).error);
  assert.equal(q.claim(), undefined);
  for (const id of [0,'retry']) {
    const ack = await send(input,callback,id);
    assert.equal(ack.id, id);
    assert.deepEqual(ack.result.task, { id:contextId,contextId,status:{state:'TASK_STATE_WORKING'} });
    assert.equal(q.lookup(contextId).state,'queued');
  }
  assert.ok((await send(input,{url:'https://other.example'+path})).error);
  assert.ok((await send(input,{url:good+'other'})).error);
  assert.ok((await send({task:'other'})).error);
  assert.ok((await send({...input,follow_up_to:randomUUID()})).error);
  q.db.close();
  const recovered = new Queue(config);
  assert.equal(recovered.claim().task, input.task);
  assert.equal(recovered.claim(), undefined);
  recovered.db.close();
  assert.ok(!readFileSync(join(config.directory,'queue-v3.sqlite3')).includes(secret));
});

test('new queue, interrupted task never re-runs, parallel roots, serialized siblings, idle expiry', t => {
  const config = fixture(t);
  const old = join(config.directory,'queue.sqlite3');
  writeFileSync(old,'untouched');
  let q = new Queue(config);
  const a = job(), b = job();
  q.accept(a);
  assert.throws(() => new Queue(config));
  const first = q.claim();
  assert.throws(() => q.accept(job(a.context)));
  q.accept(b);
  q.db.close();
  q = new Queue(config);
  const body = q.lookup(a.context).body;
  assert.match(body, /TASK_STATE_FAILED/);
  q.accept(a);
  assert.equal(q.lookup(a.context).body,body);
  const second = q.claim();
  assert.equal(second.context,b.context);
  for (let i=0;i<2;i++) q.accept(job(a.context));
  const follow = q.claim();
  assert.equal(follow.root,first.root);
  assert.notEqual(follow.root,second.root);
  assert.equal(q.claim(),undefined);
  q.finish(follow,report);
  assert.equal(q.claim().root,first.root);
  const expired = {...job(),received:Date.now()-86400001};
  q.accept(expired); q.expire(); q.accept(expired);
  assert.equal(q.lookup(expired.context).state,'expired');
  assert.throws(()=>q.accept({...expired,task:'replacement'}));
  q.db.close();
  assert.equal(readFileSync(old,'utf8'),'untouched');
});

test('exact POST bytes across lost receipt and restart; identical retry after completion', async t => {
  const config=fixture(t);
  const bodies=[];
  const base=await listen(t,createServer(async (req,res)=>{
    const raw=[];
    for await(const part of req) raw.push(part);
    const data=Buffer.concat(raw);
    assert.equal(req.url, path);
    assert.equal(req.headers['x-a2a-signature'],signature(secret,data));
    assert.equal(req.headers.authorization,undefined);
    bodies.push(data);
    if(bodies.length===1) req.socket.destroy();
    else res.writeHead(200).end('{"status":"duplicate"}');
  }));
  const request={...job(),url:base+path};
  let q=new Queue(config);
  q.accept(request);
  q.finish(q.claim(), report);
  await q.send(q.pending());
  assert.ok(q.pending().due>Date.now());
  q.db.close();
  q=new Queue(config);
  q.accept(request);
  await q.send(q.pending());
  assert.equal(q.pending(),undefined);
  assert.equal(q.claim(),undefined);
  assert.deepEqual(bodies[0],bodies[1]);
  q.db.close();
});

test('no redirects or bearer; classify only exact receipts, bounded failures and timeout',async t=>{
  let count=0,code=302,reply='';
  const base=await listen(t,createServer((req,res)=>{
    count++;
    if(code) res.writeHead(code,{Location:'/elsewhere'}).end(reply);
  }));
  const send=()=>deliver({secret,deliveryMs:150},{body:'{}',url:base+path,expires:Date.now()+2000});
  for(code of [302,401,409,200,202]) {
    assert.equal((await send()).retry,false);
  }
  assert.equal(count,5);
  for(code of [408,429,500,503,0]) assert.equal((await send()).retry,true);
  code=202;reply='{"status":"accepted"}';
  assert.equal((await send()).diagnosis,null);
  const unsafe = { url: 'http://example.org' + path + '?', body: '{}', expires: Date.now() + 2000 };
  assert.equal((await deliver({secret}, unsafe)).diagnosis, 'invalid delivery');
});

test('report validation, normal multiline answers, limits, no transport data',t=>{
  const encode=r=>notification(randomUUID(),r,[secret,good]);
  assert.match(encode({...report,summary:'line one\nline two'}),/TASK_STATE_COMPLETED/);
  assert.match(encode({...report,summary:'Basic checks passed. Check the Bearer header. Reauthorization: done. Authorization:'}),/TASK_STATE_COMPLETED/);
  for (const prose of [
    '**Next action — operator, awaiting authorization:** approve a separate implementation/review.',
    '**Next action — awaiting authorization:** approve PR.',
    'Awaiting authorization: approve PR #42.',
    '**Root cause — expired OAuth token:** refresh returned 400.',
    '**Root cause — missing API key:** configure provider.',
    '1. **Root cause — expired OAuth token:** refresh returned 400.',
    '> Missing secret: template did not render.',
    'Missing secret: template did not render.',
  ]) assert.match(encode({...report,summary:prose}),/TASK_STATE_COMPLETED/,prose);
  const blocked=encode({...report,outcome:'needs_input',question:secret});
  assert.match(blocked,/TASK_STATE_INPUT_REQUIRED/);
  assert.ok(!blocked.includes(secret));
  const warnings=[];
  const origWarn=console.warn;
  console.warn=(...args)=>warnings.push(args.join(' '));
  t.after(()=>{ console.warn=origWarn; });
  for (const patch of [{summary:secret},{summary:good},{extra:true},{evidence:[secret]},
    {summary:'界'.repeat(3000)},{summary:'Bearer private-value'},{summary:'{"password":"example"}'},
    {summary:'{"OAuth token": "xyz"}'},{summary:'{"api key": "xyz"}'},
    {summary:'Authorization: abc'},{summary:'Proxy-Authorization: secret123'},{summary:'X-API-Key: abc'},
    {summary:'> Authorization: abc'},{summary:'> X-API-Key: abc'},
    {summary:'  token: eyJ123'},{summary:'- secret: xyz'},{summary:'* secret: xyz'},{summary:'1. token: eyJ123'},
    {summary:'curl -H "Authorization: abc"'},{summary:'{ token: abc }'},{summary:'access_token=xyz'}]) {
    const body=encode({...report,...patch});
    assert.ok(!body.includes(secret)); assert.match(body,/TASK_STATE_FAILED/);
  }
  assert.ok(warnings.some(line=>line.includes('secret_leak')));
  assert.ok(warnings.some(line=>line.includes('oversized')));
  assert.ok(warnings.some(line=>line.includes('sensitive_content')));
  for (const leaked of [secret,good,'private-value','secret123','eyJ123']) {
    assert.ok(!warnings.join('\n').includes(leaked),`warning leaked ${leaked}`);
  }
});

test('worker pool bound independent of delivery and timer',async t=>{
  const config=fixture(t);
  const q=new Queue(config);
  for(let n=0;n<3;n++) q.accept(job());
  let count=0;
  const runner=consumers(q,async input=>{
    assert.deepEqual(Object.keys(input).sort(),['parent','root','task']);
    count++;
    return new Promise(()=>{});
  },assert.fail);
  runner.wake();
  await wait(25);
  assert.equal(count,2);
  runner.stop();
  q.db.close();
});
