import { execFileSync, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { receiverService } from '../src/control.ts';

// Only Pi's global Git checkout owns the receiver. Project installs and
// development checkouts must leave the user's service alone.
const agent = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'));
if (process.cwd() === join(agent, 'git/github.com/tarkilhk/pi-a2a-async')) {
  const { unit } = await receiverService(agent);
  if (spawnSync('systemctl', ['--user', 'is-active', '--quiet', unit]).status === 0)
    execFileSync('systemctl', ['--user', 'try-restart', unit]);
}
