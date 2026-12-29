#!/usr/bin/env node
import { configure, fatal, health, serve } from '../src/index.mjs';

process.umask(0o077);
const [, , command, path] = process.argv;
if (!['serve', 'health'].includes(command) || !path || process.argv.length !== 4) {
  console.error('Usage: pi-a2a-async <serve|health> /absolute/path/to/config.json');
  process.exit(2);
}
try {
  const config = configure(path);
  if (command === 'health') {
    await health(config);
    console.log('Agent Card ready');
  } else serve(config);
} catch { fatal(); }
