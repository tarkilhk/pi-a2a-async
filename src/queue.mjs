import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deliver, failure, grantAllowed, notification, RpcError } from './protocol.mjs';

const lifetime = 24 * 60 * 60 * 1000;
const digest = value => createHash('sha256').update(value).digest('hex');

// One synchronous commit per transition. Only the service holding the exclusive
// DB lock may recover work or start a writer. No transaction spans network I/O.
export class Queue {
  static incompatible = 'Incompatible queue; preserve existing state for operator review';

  constructor(config, redact) {
    this.redact = redact;
    this.peers = new Map(config.senders.map(peer => [peer.id, peer]));
    this.limit = config.workerLimit;
    this.ids = [...this.peers.keys()];
    this.placeholders = this.ids.map(() => '?').join(',');
    this.secrets = config.senders.map(peer => peer.bearer);
    const { directory } = config;
    mkdirSync(directory, { mode: 0o700, recursive: true });
    const path = join(directory, 'queue.sqlite3');
    const db = this.db = new DatabaseSync(path);
    try {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version === 2 ? !db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='scope'").get()
        : version || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
        throw new Error(Queue.incompatible);
      chmodSync(directory, 0o700);
      chmodSync(path, 0o600);
      db.exec(`
        PRAGMA locking_mode = EXCLUSIVE;
        PRAGMA synchronous = FULL;
        PRAGMA secure_delete = ON;
        PRAGMA journal_size_limit = 0;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS jobs (
          sender TEXT NOT NULL, context TEXT NOT NULL, root TEXT NOT NULL,
          task TEXT, parent TEXT, binding TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
          url TEXT, token TEXT, expires INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued', body TEXT, scope TEXT,
          due INTEGER, attempts INTEGER NOT NULL DEFAULT 0, diagnosis TEXT,
          generation INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(sender, context)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS active_root ON jobs(root) WHERE state='running';
        CREATE INDEX IF NOT EXISTS waiting ON jobs(sender, state) WHERE state='queued';
        CREATE INDEX IF NOT EXISTS retries ON jobs(sender, due) WHERE due IS NOT NULL;
        CREATE INDEX IF NOT EXISTS expiry ON jobs(expires) WHERE token IS NOT NULL;
        PRAGMA user_version = 2;
        COMMIT;
      `);
      this.expire();
      const interrupted = db.prepare("SELECT sender,context FROM jobs WHERE state='running'").all();
      for (const job of interrupted)
        this.finish(job, failure('Service interrupted; investigation progress uncertain. Not repeated.'));
    } catch (err) {
      db.close();
      throw err;
    }
  }

  // Purge even delivered rows and inactive senders. Retain a replay tombstone
  // and the private session pointer, not the registration or original payload.
  expire() {
    this.db.prepare(`UPDATE jobs SET token=NULL,url=NULL,body=NULL,due=NULL,task=NULL,parent=NULL,
      state=CASE WHEN state='queued' THEN 'expired' ELSE state END,
      diagnosis=CASE WHEN due IS NOT NULL OR state!='finished' THEN 'expired' ELSE diagnosis END
      WHERE token IS NOT NULL AND expires<=?`).run(Date.now());
  }

  nextExpiry() {
    return this.db.prepare('SELECT min(expires) AS at FROM jobs WHERE token IS NOT NULL').get().at;
  }

  lookup(sender, context) {
    return this.db.prepare(`SELECT root,state,binding,token_hash,expires,due,diagnosis,body
      FROM jobs WHERE sender=? AND context=?`).get(sender, context);
  }

  accept({ sender, context, task, parent, url, token, received = Date.now() }) {
    this.expire();
    const peer = this.peers.get(sender);
    if (!peer || this.secrets.includes(token) || !grantAllowed(peer, url, token)) throw new RpcError(-32602, 'Invalid grant');
    const binding = digest(JSON.stringify([task, parent, url]));
    const hash = digest(token);
    const prior = this.lookup(sender, context);
    if (prior) {
      if (prior.binding !== binding || prior.token_hash !== hash) throw new RpcError(-32602, 'Conflicting retry');
      // A replay during a POST must not be lost when that earlier POST settles.
      if (prior.body) this.db.prepare(`UPDATE jobs SET due=0, attempts=0, generation=generation+1
        WHERE sender=? AND context=? AND token IS NOT NULL AND expires>?`).run(sender, context, Date.now());
      return;
    }
    const previous = parent && this.lookup(sender, parent);
    if (parent && previous?.state !== 'finished') throw new RpcError(-32602, 'Unknown or unfinished parent');
    if (this.db.prepare('SELECT 1 FROM jobs WHERE token_hash=?').get(hash))
      throw new RpcError(-32602, 'Invalid grant');
    this.db.prepare(`INSERT INTO jobs(sender,context,task,parent,root,binding,token_hash,url,token,expires)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(sender, context, task, parent, previous?.root ?? randomUUID(),
        binding, hash, url, token, received + lifetime);
  }

  claim() {
    this.expire();
    const job = this.db.prepare(`UPDATE jobs SET state='running' WHERE rowid=(
      SELECT q.rowid FROM jobs q WHERE q.sender IN (${this.placeholders}) AND q.state='queued'
        AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.state='running' AND r.root=q.root)
      ORDER BY q.rowid LIMIT 1
    ) RETURNING sender,context,root,task,parent`).get(...this.ids);
    if (job?.parent) job.history = this.db.prepare(
      "SELECT task,scope FROM jobs WHERE root=? AND sender=? AND state='finished'"
    ).all(job.root, job.sender).map(row => ({ task: row.task, scope: JSON.parse(row.scope) }));
    return job;
  }

  // Bind session restrictions before the first RPC. They outlive the grant,
  // including when a request is interrupted or revoked while in flight.
  saveScope({ sender, context }, scope) {
    const result = this.db.prepare(`UPDATE jobs SET scope=?
      WHERE sender=? AND context=? AND state='running' AND scope IS NULL`)
      .run(JSON.stringify(scope), sender, context);
    if (result.changes !== 1) throw new Error('Cannot bind investigation scope');
  }

  finish({ sender, context }, result) {
    this.expire();
    const { token, url } = this.db.prepare('SELECT token,url FROM jobs WHERE sender=? AND context=?')
      .get(sender, context);
    const body = token && notification(context, result,
      [token, url, ...this.secrets], this.redact);
    this.db.prepare(`UPDATE jobs SET state='finished',body=?,due=?
      WHERE sender=? AND context=? AND state='running'`).run(body, body ? 0 : null, sender, context);
  }

  pending() {
    return this.db.prepare(`SELECT sender,context,due FROM jobs WHERE sender IN (${this.placeholders}) AND due IS NOT NULL
      ORDER BY due,rowid LIMIT 1`).get(...this.ids);
  }

  async send({ sender, context }) {
    this.expire();
    const peer = this.peers.get(sender);
    if (!peer) return;
    const grant = this.db.prepare(`SELECT url,token,body,expires,attempts,generation FROM jobs
      WHERE sender=? AND context=? AND token IS NOT NULL AND due<=?`).get(sender, context, Date.now());
    if (!grant) return;
    const { retry, revoke, diagnosis } = this.secrets.includes(grant.token)
      ? { revoke: true, diagnosis: 'invalid grant' } : await deliver(peer, grant);
    this.expire();
    const delay = Math.min(300_000, 1000 * 2 ** Math.min(grant.attempts, 9));
    const due = Date.now() + delay;
    // A 401 revokes even an identical replay racing this attempt.
    if (revoke) {
      this.db.prepare(`UPDATE jobs SET token=NULL,url=NULL,body=NULL,due=NULL,task=NULL,parent=NULL,
        diagnosis=? WHERE sender=? AND context=?`).run(diagnosis, sender, context);
    } else {
      this.db.prepare(`UPDATE jobs SET attempts=attempts+1, diagnosis=?, due=?
        WHERE sender=? AND context=? AND generation=? AND token IS NOT NULL`)
        .run(diagnosis, retry && due < grant.expires ? due : null, sender, context, grant.generation);
    }
    if (diagnosis) console.warn('A2A push', context, diagnosis,
      retry && due < grant.expires ? 'retry scheduled' : 'delivery stopped');
  }
}

// Separate serial consumers: a slow result endpoint cannot hold the worker slot.
export function consumers(queue, investigate, fatal) {
  let working = 0;
  let sending = false;
  let timer;
  let stopped = false;
  let expiryTimer;

  // Independent of pending retries: a successful grant may sit idle for hours.
  function scheduleExpiry() {
    if (stopped) return;
    clearTimeout(expiryTimer);
    try {
      queue.expire();
      const next = queue.nextExpiry();
      if (next !== null) expiryTimer = setTimeout(scheduleExpiry, Math.max(1, next - Date.now()));
    } catch { fatal(); }
  }

  function work() {
    while (!stopped && working < queue.limit) {
      const job = queue.claim();
      if (!job) break;
      working++;
      run(job).catch(fatal);
    }
  }

  async function run(job) {
    const { task, parent, root, history } = job;
    const saveScope = scope => queue.saveScope(job, scope);
    const result = await investigate({ task, parent, root, history }, saveScope);
    queue.finish(job, result);
    working--;
    push().catch(fatal);
    work();
  }

  async function push() {
    if (sending || stopped) return;
    sending = true;
    clearTimeout(timer);
    let job;
    while (!stopped && (job = queue.pending())) {
      const delay = job.due - Date.now();
      if (delay > 0) {
        timer = setTimeout(() => push().catch(fatal), Math.min(delay, 300_000));
        break;
      }
      await queue.send(job);
    }
    sending = false;
  }

  return {
    wake() {
      scheduleExpiry();
      setImmediate(() => {
        try { work(); } catch { fatal(); }
        push().catch(fatal);
      });
    },
    stop() { stopped = true; clearTimeout(timer); clearTimeout(expiryTimer); },
  };
}
