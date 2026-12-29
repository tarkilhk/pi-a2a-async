import { readFileSync, lstatSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

export function portOf(value) {
  if (!Number.isInteger(value?.port) || value.port < 1 || value.port > 65535 || Object.keys(value).length !== 1)
    throw new Error('Expected a port-only configuration');
  return value.port;
}

export function limits(value = {}) {
  const { workers = 1, timeout = 600 } = value;
  if (!Number.isInteger(workers) || workers < 1 || workers > 32 ||
      !Number.isInteger(timeout) || timeout < 1 || timeout > 86400)
    throw new Error('Invalid runtime limits');
  return { workers, timeout };
}

export function readSettings(path, optional = false) {
  const port = optional && !existsSync(path) ? null : portOf(JSON.parse(readFileSync(path, 'utf8')));
  const file = join(dirname(path), 'runtime.json');
  return { port, ...limits(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}) };
}

export function validSecret(value) {
  return typeof value === 'string' && value.length >= 16 && value.length <= 512 && /^[a-zA-Z0-9._~+/-]+=*$/.test(value);
}

export function readSecret(path) {
  const file = join(dirname(path), 'bearer.local');
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 1024)
    throw new Error('Expected an owner-only bearer file');
  const secret = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  if (!validSecret(secret)) throw new Error('Invalid bearer file');
  return secret;
}
