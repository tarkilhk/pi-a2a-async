import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createECDH, createCipheriv } from 'node:crypto';
import { once } from 'node:events';
import { secretChannel } from '../src/secret-channel.ts';
import { cardPath, receiver } from '../src/protocol.mjs';
import { configure, workerOptions } from '../src/index.mjs';
import { control } from '../src/control.ts';
import extension from '../a2a-async.ts';

function setup(t, managed = false) {
  const home = mkdtempSync(join(tmpdir(), 'agent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const service = managed ? 'example-agent' : 'pi-a2a-async';
  const dir = join(home,'.config',service);
  mkdirSync(dir, { recursive:true, mode:0o700 });
  mkdirSync(join(home,'.pi/agent'), {recursive:true});
  if (managed) writeFileSync(join(home,'.pi/agent/settings.json'), JSON.stringify({a2aAsync:{service}}));
  const secret = randomBytes(32).toString('base64url');
  writeFileSync(join(dir,'bearer.local'), secret,{mode:0o600});
  const path = join(dir,'config.json');
  writeFileSync(path,'{"port":8181}');
  return {dir,path,secret,home};
}

test('port only; no remote profile, workspace or permissions override', t => {
  const {dir,path,secret} = setup(t);
  const cfg = configure(path);
  assert.equal(cfg.secret,secret);
  assert.equal(cfg.workerLimit,1);
  assert.equal(cfg.budgetMs,600000);
  const options = workerOptions(cfg,'root');
  assert.deepEqual(options.args,['--session-id','root']);
  assert.equal(options.cwd,process.cwd());
  assert.ok(!JSON.stringify(options.args).includes(secret));
  for (const invalid of [{port:0},{port:'1234'},{port:65536},{port:1,profile:{}},{port:1,callback:'x'}]) {
    writeFileSync(path,JSON.stringify(invalid));assert.throws(()=>configure(path));
  }
  writeFileSync(path,'{"port":8181}');
  chmodSync(join(dir,'bearer.local'),0o644);
  assert.throws(()=>configure(path));
});

test('panel: managed port cannot change, only explicit local actions, no secret in state', async t=>{
  const {dir,home,path,secret}=setup(t,true);
  let state='inactive';
  const calls=[];
  const act=message=>control(message,home,async (...args)=>{
    if(args[0]==='show') return 'LoadState=loaded\nActiveState='+state;
    calls.push(args);
    state=args[0]==='disable'?'inactive':'active';
  });
  assert.equal((await act({action:'refresh'})).managed,true);
  await assert.rejects(act({action:'save',port:8182,workers:2,timeout:60}));
  await assert.rejects(act({action:'save',port:8181,workers:0,timeout:60}));
  const view=await act({action:'save',port:8181,workers:2,timeout:60});
  assert.ok(!JSON.stringify(view).includes(secret));
  assert.equal(configure(path).budgetMs,60000);
  assert.equal(configure(path).workerLimit,2);
  assert.equal(readFileSync(path,'utf8'),'{"port":8181}');
  await assert.rejects(act({action:'enable'}));
  assert.equal(calls.length,0);
  await act({action:'enable',confirm:true,unit:'other.service'});
  assert.ok(existsSync(join(dir,'enabled')));
  await act({action:'restart',confirm:true});
  await act({action:'disable',confirm:true});
  assert.deepEqual(calls,[['enable','--now','example-agent.service'],['restart','example-agent.service'],
    ['disable','--now','example-agent.service']]);
  assert.ok(!existsSync(join(dir,'enabled')));
});

test('unmanaged port can be saved; no remote control through RPC',async t=>{
  const {home,path}=setup(t);
  await control({action:'save',port:8189,workers:1,timeout:60},home,async()=> 'LoadState=not-found');
  assert.equal(configure(path).port,8189);
  let cmd;
  extension({ registerCommand(name,c){ assert.equal(name,'a2a-async'); cmd=c; } });
  await cmd.handler('enable',{mode:'rpc',hasUI:true,ui:{custom:assert.fail}});
});

function encrypt(value, recipient) {
  const pair = createECDH('prime256v1');
  const pub = pair.generateKeys();
  const iv = randomBytes(12);
  const key = pair.computeSecret(Buffer.from(recipient, 'base64'));
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([pub, iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
}
const stopped = async action => {
  assert.equal(action, 'show');
  return 'LoadState=loaded\nActiveState=inactive';
};

test('panel replaces the sole shared secret and only the new value authenticates', async t => {
  const { home, dir, path, secret } = setup(t, true);
  const next = randomBytes(256).toString('hex');
  const { recipient, open } = await secretChannel();
  const envelope = encrypt(next, recipient);
  const message = { action: 'saveSecret', confirm: true, envelope };
  const before = await control({ action:'refresh' }, home, stopped);
  assert.equal(before.secretState, 'saved');
  const view = await control(message, home, stopped, open);
  assert.equal(view.secretState, 'saved');
  assert.equal(statSync(join(dir, 'bearer.local')).mode & 0o777, 0o600);
  assert.ok(readFileSync(join(dir, 'bearer.local'), 'utf8') === next + '\n');
  assert.equal(readFileSync(path, 'utf8'), '{"port":8181}');
  assert.ok(!existsSync(join(dir, 'enabled')));
  assert.ok(!existsSync(join(dir, 'runtime.json')));
  const refreshed = await control({ action: 'refresh' }, home, stopped);
  assert.equal(refreshed.secretState, 'saved');
  for (const s of [secret, next]) assert.ok(!JSON.stringify([before, view, refreshed, message]).includes(s));
  await assert.rejects(control(message, home, stopped, open));
  await assert.rejects(control(message, home, stopped, (await secretChannel()).open));
  const cfg = configure(path);
  assert.ok(cfg.secret === next);
  const server = receiver(cfg, assert.fail);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const [value, status] of [[secret, 401], [next, 200]]) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + cardPath,
      { headers: { Authorization: 'Bearer ' + value } });
    assert.equal(res.status, status);
    await res.body.cancel();
  }
});

test('failed rotation preserves the active secret and no other file is used', async t => {
  const { home, dir, path } = setup(t, true);
  const file = join(dir, 'bearer.local');
  const initial = randomBytes(24).toString('hex');
  writeFileSync(file, initial, {mode:0o600});
  const attempt = async (value, run = stopped, confirm = true) => {
    const { recipient, open } = await secretChannel();
    const envelope = encrypt(value, recipient);
    return control({action:'saveSecret', confirm, envelope}, home, run, open);
  };
  for (const invalid of ['short', 'x'.repeat(15), 'a=b'.repeat(6), 'x'.repeat(16)+'!', 'long enough with spaces', 'a'.repeat(513), 'b'.repeat(16)+'\n', 'ä'.repeat(20)])
    await assert.rejects(attempt(invalid));
  const next = '12345678._~+/-==';
  await assert.rejects(attempt(next, stopped, false));
  for (const state of ['active','activating','deactivating','failed','unknown'])
    await assert.rejects(attempt(next, async () => 'LoadState=loaded\nActiveState=' + state));
  await assert.rejects(attempt(next, async () => 'LoadState=not-found'));
  writeFileSync(join(dir,'enabled'), '');
  await assert.rejects(attempt(next));
  rmSync(join(dir,'enabled'));
  chmodSync(dir,0o777);
  await assert.rejects(attempt(next));
  chmodSync(dir,0o700);
  assert.ok(configure(path).secret === initial);
  await attempt(next);
  assert.ok(configure(path).secret === next);
  chmodSync(file,0o644);
  assert.throws(() => configure(path));
  assert.equal((await control({action:'refresh'},home,stopped)).secretState,'invalid');
  rmSync(file);
  writeFileSync(join(dir,'bearer'), initial, {mode:0o600});
  assert.throws(() => configure(path));
  assert.equal((await control({action:'refresh'},home,stopped)).secretState,'missing');
  symlinkSync(join(dir,'bearer'), file);
  assert.throws(() => configure(path));
});

test('standalone setup works without a host file; tampered input and plaintext are rejected', async t => {
  const { home, dir, path, secret } = setup(t);
  rmSync(join(dir, 'bearer.local'));
  const { recipient, open } = await secretChannel();
  const bytes = Buffer.from(encrypt(secret, recipient), 'base64');
  bytes[bytes.length-1] ^= 1;
  const save = { action: 'saveSecret', confirm:true };
  await assert.rejects(control({...save, envelope:bytes.toString('base64')}, home, stopped, open));
  await assert.rejects(control({...save, secret}, home, stopped, (await secretChannel()).open));
  assert.equal((await control({action:'refresh'},home,stopped)).secretState,'missing');
  const channel = await secretChannel();
  const envelope = encrypt(secret, channel.recipient);
  await control({...save, envelope}, home, stopped, channel.open);
  assert.ok(configure(path).secret === secret);
});
