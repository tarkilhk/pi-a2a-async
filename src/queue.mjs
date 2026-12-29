import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deliver, failure, replyURL, notification, RpcError } from './protocol.mjs';

const lifetime = 86_400_000;

// One durable transition per statement. Only the service holding the exclusive
// lock may recover work or start a writer. No transaction spans network I/O.
export class Queue {
  constructor({ directory, secret, workerLimit = 1 }, redact) {
    this.redact = redact;
    this.secret = secret;
    this.limit = workerLimit;
    mkdirSync(directory, { mode: 0o700, recursive: true });
    // Never replay or migrate an older protocol's jobs.
    const path = join(directory, 'queue-v3.sqlite3');
    const db = this.db = new DatabaseSync(path);
    try {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version !== 3 && (version || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()))
        throw new Error('Incompatible queue');
      chmodSync(path, 0o600);
      db.exec(`
        PRAGMA locking_mode = EXCLUSIVE;
        PRAGMA synchronous = FULL;
        PRAGMA secure_delete = ON;
        PRAGMA journal_size_limit = 0;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS jobs (
          context TEXT PRIMARY KEY, root TEXT NOT NULL, binding TEXT NOT NULL,
          task TEXT, parent TEXT, url TEXT, expires INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued', body TEXT,
          due INTEGER, attempts INTEGER NOT NULL DEFAULT 0, diagnosis TEXT,
          generation INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS active_root ON jobs(root) WHERE state='running';
        CREATE INDEX IF NOT EXISTS waiting ON jobs(state) WHERE state='queued';
        CREATE INDEX IF NOT EXISTS retries ON jobs(due) WHERE due IS NOT NULL;
        CREATE INDEX IF NOT EXISTS expiry ON jobs(expires) WHERE url IS NOT NULL;
        PRAGMA user_version = 3;
        COMMIT;
      `);
      this.expire();
      for (const job of db.prepare("SELECT context FROM jobs WHERE state='running'").all())
        this.finish(job, failure('Service interrupted; progress uncertain. Not repeated.'));
    } catch (err) {
      db.close();
      throw err;
    }
  }

  expire() {
    this.db.prepare(`UPDATE jobs SET url=NULL,body=NULL,due=NULL,task=NULL,parent=NULL,
      state=CASE WHEN state='queued' THEN 'expired' ELSE state END,
      diagnosis=CASE WHEN due IS NOT NULL OR state!='finished' THEN 'expired' ELSE diagnosis END
      WHERE url IS NOT NULL AND expires<=?`).run(Date.now());
  }

  nextExpiry() {
    return this.db.prepare('SELECT min(expires) AS at FROM jobs WHERE url IS NOT NULL').get().at;
  }

  lookup(context) {
    return this.db.prepare('SELECT root,state,binding,expires,due,diagnosis,body FROM jobs WHERE context=?').get(context);
  }

  accept({ context, task, parent, url, received = Date.now() }) {
    if (!replyURL(url) || [task, url, context, parent].some(v => v?.includes(this.secret)))
      throw new RpcError(-32602, 'Invalid request');
    this.expire();
    const binding = createHash('sha256').update(JSON.stringify([task, parent, url])).digest('hex');
    const prior = this.lookup(context);
    if (prior) {
      if (prior.binding !== binding) throw new RpcError(-32602, 'Conflicting retry');
      // A replay arriving during a POST must survive the older POST settling.
      if (prior.body) this.db.prepare(`UPDATE jobs SET due=0,attempts=0,generation=generation+1
        WHERE context=? AND expires>?`).run(context, Date.now());
      return;
    }
    const previous = parent && this.lookup(parent);
    if (parent && previous?.state !== 'finished') throw new RpcError(-32602, 'Unknown or unfinished parent');
    this.db.prepare(`INSERT INTO jobs(context,task,parent,root,binding,url,expires)
      VALUES(?,?,?,?,?,?,?)`).run(context, task, parent, previous?.root ?? randomUUID(),
        binding, url, received + lifetime);
  }

  claim() {
    this.expire();
    return this.db.prepare(`UPDATE jobs SET state='running' WHERE rowid=(
      SELECT q.rowid FROM jobs q WHERE q.state='queued'
        AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.state='running' AND r.root=q.root)
      ORDER BY q.rowid LIMIT 1
    ) RETURNING context,root,task,parent`).get();
  }

  finish({ context }, result) {
    this.expire();
    const { url } = this.db.prepare('SELECT url FROM jobs WHERE context=?').get(context);
    const body = url && notification(context, result, [this.secret, url], this.redact);
    this.db.prepare(`UPDATE jobs SET state='finished',body=?,due=?,task=NULL
      WHERE context=? AND state='running'`).run(body, body ? 0 : null, context);
  }

  pending() {
    return this.db.prepare('SELECT context,due FROM jobs WHERE due IS NOT NULL ORDER BY due,rowid LIMIT 1').get();
  }

  async send({ context }) {
    this.expire();
    const item = this.db.prepare(`SELECT url,body,expires,attempts,generation FROM jobs
      WHERE context=? AND due<=?`).get(context, Date.now());
    if (!item) return;
    const { retry, diagnosis } = await deliver(this, item);
    this.expire();
    const due = Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(item.attempts, 9));
    const again = retry && due < item.expires;
    this.db.prepare(`UPDATE jobs SET attempts=attempts+1, diagnosis=?, due=?
      WHERE context=? AND generation=? AND url IS NOT NULL`)
      .run(diagnosis, again ? due : null, context, item.generation);
    if (diagnosis) console.warn('A2A push:', diagnosis, again ? 'retry scheduled' : 'delivery stopped');
  }
}

// Separate serial consumers: a slow result endpoint cannot hold the worker slot.
export function consumers(queue, runTask, fatal) {
  let working = 0;
  let sending = false;
  let timer;
  let stopped = false;
  let expiryTimer;

  // Independent of pending retries: a finished task may sit idle for hours.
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
    const { task, parent, root } = job;
    const result = await runTask({ task, parent, root });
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
