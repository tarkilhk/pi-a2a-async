import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { configure, workerOptions } from '../src/index.mjs';
import guard from '../extensions/worker.mjs';

test('operator config: protected keys, canonical routes, narrow child environment', t => {
  const home = mkdtempSync(join(tmpdir(), 'agent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cfg = JSON.parse(readFileSync(new URL('../examples/agent.json', import.meta.url)));
  const sender = cfg.senders[0];
  sender.bearerFile = join(home, 'key');
  cfg.directory = join(home, 'data');
  const bearer = randomBytes(32).toString('base64url');
  writeFileSync(sender.bearerFile, bearer, { mode: 0o600 });
  const config = configure(cfg);
  const worker = workerOptions(config, 'example', false, { HOME: home, PATH: '/usr/bin', SECRET: bearer });
  assert.ok(!JSON.stringify(worker).includes(bearer));
  assert.ok(worker.args.includes('--no-mcp') && worker.args.includes('--no-tools'));
  for (const url of ['https://user@invalid.example/a2a/notifications',
    'http://invalid.example/a2a/notifications', 'http://127.1/a2a/notifications',
    ...['?', '#', '/..', '/'].map(s => sender.allowedCallbackUrls[0] + s)]) {
    assert.throws(() => configure({ ...cfg, senders: [{ ...sender, allowedCallbackUrls: [url] }] }));
  }
  for (const patch of [{ workerLimit: 0 }, { budgetMs: -1 }, { listen: { host: '0.0.0.0', port: 8181 } },
    { senders: [sender, { ...sender, id: 'other' }] },
    ...[['bash'], ['read'], ['mcp__host__*']].map(tools => ({ profile: { ...cfg.profile, tools } })),
    { profile: { ...cfg.profile, tools: ['read'], readFiles: [sender.bearerFile] } }])
    assert.throws(() => configure({ ...cfg, ...patch }));
  chmodSync(sender.bearerFile, 0o644);
  assert.throws(() => configure(cfg));
});

test('the installed extension is inert in an ordinary session', () => {
  delete process.env.PI_A2A_TOOLS;
  guard({ on: assert.fail, registerCommand: assert.fail });
});
