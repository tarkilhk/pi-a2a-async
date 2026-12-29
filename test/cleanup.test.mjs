import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { investigate, PiRpcSession } from '../src/index.mjs';

test('budget expiry stops the RPC worker and its detached child before returning', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'rpc-stop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const piBin = join(directory, 'fixture.mjs');
  writeFileSync(piBin, `#!/usr/bin/env node
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    const input = createInterface({ input: process.stdin });
    input.on('line', line => {
      const { id, type } = JSON.parse(line);
      if (type === 'prompt') {
        const child = spawn(process.execPath, ['-e','setInterval(()=>{},1000)'],
          { detached: true, stdio: ['ignore','inherit','ignore'] });
        child.unref();
        writeFileSync('child', String(child.pid));
      }
      const data = type === 'get_state' ? { sessionId: arg('--session-id'),
        sessionFile: arg('--session-dir') + '/file', messageCount: 0 } :
        { commands: [{ name: 'a2a-worker-guard', source: 'extension' }] };
      console.log(JSON.stringify({type:'response', id, success:true, data}));
    });
  `, { mode: 0o700 });
  let rpc;
  const answer = await investigate({ root: randomUUID(), task: 'timeout' }, {
    directory, profile: { piBin, prompt: 'Fixture', tools: [] }, budgetMs: 1500,
    launch: options => (rpc = new PiRpcSession(options)),
  });
  assert.match(answer.summary, /timed out/);
  assert.ok(rpc.ownedWorkersStopped);
  const pid = readFileSync(join(directory, 'child'), 'utf8');
  try {
    assert.match(readFileSync('/proc/' + pid + '/stat', 'utf8'), /\) Z /);
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
});
