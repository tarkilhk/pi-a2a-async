import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('Pi reloads the command and every panel helper without a process restart', async t => {
  const sdk = process.env.TEST_PI_SDK || join(execFileSync('npm', ['root', '-g'], { encoding:'utf8' }).trim(),
    '@earendil-works/pi-coding-agent/dist/index.js');
  const { DefaultResourceLoader } = await import(pathToFileURL(sdk));
  const home = mkdtempSync(join(tmpdir(), 'panel-reload-'));
  t.after(() => { rmSync(home, { recursive:true, force:true }); delete globalThis.__panelLoads; });
  const agentDir = join(home, 'agent');
  const pkg = join(home, 'plugin');
  const root = process.env.TEST_PACKAGE || fileURLToPath(new URL('../', import.meta.url));
  mkdirSync(agentDir);
  mkdirSync(pkg);
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ packages: [pkg] }));
  for (const f of ['package.json', 'src', 'web']) cpSync(join(root, f), join(pkg, f), { recursive:true });
  const [entry] = JSON.parse(readFileSync(join(pkg, 'package.json'))).pi.extensions;
  cpSync(join(root, entry), join(pkg, entry));
  const files = [entry, 'src/control', 'src/settings', 'src/secret-channel'].map((f, i) =>
    i ? f + entry.slice(entry.lastIndexOf('.')) : f);
  const loader = new DefaultResourceLoader({ cwd:home, agentDir, noSkills:true, noThemes:true,
    noPromptTemplates:true, noContextFiles:true });

  // Replace files in place as the package manager does. A fresh loader process
  // per version would mask Node's native module cache.
  for (const version of [1, 2, 3]) {
    globalThis.__panelLoads = {};
    for (const f of files) appendFileSync(join(pkg, f),
      '\nglobalThis.__panelLoads[' + JSON.stringify(f) + '] = ' + version + ';\n');
    await loader.reload();
    const { extensions, errors } = loader.getExtensions();
    assert.deepEqual(errors, []);
    assert.equal(extensions.filter(ext => ext.commands.has('a2a-async')).length, 1);
    for (const f of files) assert.equal(globalThis.__panelLoads[f], version, 'stale module: ' + f);
  }
});
