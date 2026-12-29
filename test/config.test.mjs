import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { configure, workerOptions } from '../src/index.mjs';
import { control } from '../src/control.mjs';
import extension from '../a2a-async.mjs';

function setup(t, managed = false) {
  const home = mkdtempSync(join(tmpdir(), 'agent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const service = managed ? 'example-agent' : 'pi-a2a-async';
  const dir = join(home,'.config',service);
  mkdirSync(dir, { recursive:true });
  mkdirSync(join(home,'.pi/agent'), {recursive:true});
  if (managed) writeFileSync(join(home,'.pi/agent/settings.json'), JSON.stringify({a2aAsync:{service}}));
  const secret = randomBytes(32).toString('base64url');
  writeFileSync(join(dir,'bearer'), secret,{mode:0o600});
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
  chmodSync(join(dir,'bearer'),0o644);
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
