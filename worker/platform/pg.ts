import postgres from 'postgres';

// The database interface the routes use: the small D1-shaped surface plan 2 was written against
// (`prepare(sql).bind(...).first/all/run`, `batch`), on Postgres. Two drivers sit behind it: `postgres` (porsager) for a
// real server, and an in-process PGlite instance for tests. SQL keeps `?` / `?n` placeholders; `toPg` maps them to `$n`.

export type RunResult = { meta: { changes: number } };
export type AllResult<T> = { results: T[]; success: true; meta: { changes: number } };
export type BatchResult = { results: Record<string, unknown>[]; meta: { changes: number } };

export interface Stmt {
  bind(...values: unknown[]): Stmt;
  /** The first row, or null. With a column name: that column of the first row, or null. */
  first<T = Record<string, unknown>>(col?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<AllResult<T>>;
  run(): Promise<RunResult>;
}

export interface Db {
  prepare(sql: string): Stmt;
  /** Runs the statements in order in one transaction: all of them or none. */
  batch(stmts: Stmt[]): Promise<BatchResult[]>;
  /**
   * Runs `fn` in one transaction (commit on return, rollback on throw). Inside, use only the `db` passed to `fn`:
   * statements prepared on the outer Db run outside the transaction (and on PGlite would wait for it forever).
   * A `tx` inside a `tx` joins the outer transaction.
   */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  /**
   * Calls `fn` once the current transaction has committed (on the Db passed to a `tx` callback, after the outermost
   * transaction commits; never after a rollback). On a Db outside a transaction every statement has already committed,
   * so `fn` runs at once. Errors thrown by `fn` are logged, never passed on. Used by the jobs runner's in-process kick (QA5).
   */
  afterCommit(fn: () => void): void;
  /** Runs one or more statements without parameters (migrations, test fixtures). */
  exec(sql: string): Promise<void>;
  /**
   * Runs `fn` only if no one else holds the advisory lock `key`; otherwise returns `{ ran: false }` at once without
   * waiting. The lock is released when `fn` settles, also when it throws (the error is passed on). `fn` uses the normal
   * Db. Real server: a session-level `pg_try_advisory_lock` on a dedicated lock connection (not from the pool), plus an
   * in-process set so the same Db never takes a key twice; if that session dies while `fn` runs, the lock is already
   * released by the server and `fn` still finishes.
   * PGlite (one session, where advisory locks are re-entrant): an in-process set of held keys per database (P27).
   */
  tryLock<T>(key: number, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
  /**
   * LISTEN on `channel`: `onNotify` gets each notification's payload (Postgres delivers a `pg_notify` only when its
   * transaction commits). `onListen` runs once listening has started. On a real server, after the driver's listen
   * connection is lost the driver reconnects with backoff, listens again and calls `onListen` again (notifications sent
   * while it was down are lost, so catch up there). Callers must not re-listen themselves on a drop: `unlisten()` cannot
   * remove the listeners the driver recreates, so a second listen would deliver twice. Nothing is delivered after
   * `unlisten()`. Do not call it inside `tx`.
   */
  listen(channel: string, onNotify: (payload: string) => void, onListen: () => void): Promise<{ unlisten(): Promise<void> }>;
  close(): Promise<void>;
}

/** The advisory lock key of the jobs runner (Task 2); differs from the migration lock in migrate.ts. */
export const JOBS_LOCK = 4_720_261_211;

/** The part of a PGlite instance (or its transaction) this adapter uses; PGlite itself stays a dev dependency. */
export interface PgliteLike {
  query<T>(sql: string, params?: unknown[], opts?: { parsers?: Record<number, (x: string, typeId?: number) => unknown> }): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
  transaction?<T>(fn: (tx: PgliteLike) => Promise<T>): Promise<T>;
  /** Resolves to the function that stops this listener. */
  listen(channel: string, cb: (payload: string) => void): Promise<() => Promise<void>>;
  close?(): Promise<void>;
}

// ---- placeholders -------------------------------------------------------------------------------------------------

/**
 * Maps `?` (in order) and `?n` (by number) to `$n`, outside string literals, quoted identifiers, comments and
 * dollar-quoted bodies. A statement uses one style or the other. Postgres' jsonb `?`, `?|`, `?&` operators cannot be
 * written in this SQL; use `jsonb_exists()` and friends.
 */
export function toPg(sql: string): string {
  return translate(sql).text;
}

/** `toPg` plus how many values the statement takes (the count of `?`, or the highest `?n`). */
export function translate(sql: string): { text: string; arity: number } {
  let out = '';
  let highest = 0;
  let next = 0;
  let numbered = false;
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i]!;
    const two = sql.slice(i, i + 2);
    if (ch === "'") {
      // A string literal; E'...' strings also take backslash escapes.
      const escapes = i > 0 && /[eE]/.test(sql[i - 1]!) && (i < 2 || !/[A-Za-z0-9_]/.test(sql[i - 2]!));
      let j = i + 1;
      while (j < len) {
        if (escapes && sql[j] === '\\') j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < len && !(sql[j] === '"' && sql[j + 1] !== '"')) j += sql[j] === '"' ? 2 : 1;
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (two === '--') {
      const j = sql.indexOf('\n', i);
      const end = j < 0 ? len : j;
      out += sql.slice(i, end);
      i = end;
    } else if (two === '/*') {
      let depth = 0;
      let j = i;
      while (j < len) {
        if (sql.startsWith('/*', j)) { depth++; j += 2; }
        else if (sql.startsWith('*/', j)) { depth--; j += 2; if (depth === 0) break; }
        else j++;
      }
      out += sql.slice(i, j);
      i = j;
    } else if (ch === '$' && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]!))) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (!m) { out += ch; i++; continue; }
      const tag = m[0];
      const close = sql.indexOf(tag, i + tag.length);
      const end = close < 0 ? len : close + tag.length;
      out += sql.slice(i, end);
      i = end;
    } else if (ch === '?') {
      const m = /^\?(\d+)/.exec(sql.slice(i));
      if (m) {
        if (next > 0) throw new Error('SQL must not mix ? and ?n placeholders');
        numbered = true;
        highest = Math.max(highest, Number(m[1]));
        out += `$${m[1]}`;
        i += m[0].length;
      } else {
        if (numbered) throw new Error('SQL must not mix ? and ?n placeholders');
        out += `$${++next}`;
        i++;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return { text: out, arity: numbered ? highest : next };
}

// ---- values -------------------------------------------------------------------------------------------------------

function toParam(v: unknown, i: number): unknown {
  if (v === undefined) throw new TypeError(`SQL value ${i + 1} is undefined (use null)`);
  if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError(`SQL value ${i + 1} is not a finite number`);
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return v;
  if (v instanceof Uint8Array || v instanceof Date) return v;
  return JSON.stringify(v);
}

/** int8 (count(*), sums, epoch-ms columns) and numeric as JS numbers; a value past 2^53 stays a string rather than lose digits. */
function toNumber(x: string): number | string {
  const n = Number(x);
  return Number.isSafeInteger(n) || (!Number.isInteger(n) && Number.isFinite(n)) ? n : x;
}

/** True for a Postgres unique violation (SQLSTATE 23505), from either driver. */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

// ---- executors ----------------------------------------------------------------------------------------------------

type Rows = { rows: Record<string, unknown>[]; changes: number };
interface Exec {
  query(sql: string, params: unknown[]): Promise<Rows>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (ex: Exec) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function porsagerExec(sql: postgres.Sql | postgres.TransactionSql, owner: postgres.Sql | null): Exec {
  return {
    async query(text, params) {
      const r = await sql.unsafe(text, params as postgres.ParameterOrJSON<never>[]);
      return { rows: r as unknown as Record<string, unknown>[], changes: r.count ?? 0 };
    },
    async exec(text) {
      await sql.unsafe(text).simple();
    },
    transaction(fn) {
      if (!owner) return fn(this);
      return owner.begin((t) => fn(porsagerExec(t, null))) as Promise<never>;
    },
    async close() {
      if (owner) await owner.end({ timeout: 5 });
    },
  };
}

const PARSERS = { 20: toNumber, 1700: toNumber };

function pgliteExec(pg: PgliteLike, root: boolean): Exec {
  return {
    async query(text, params) {
      const r = await pg.query<Record<string, unknown>>(text, params, { parsers: PARSERS });
      return { rows: r.rows, changes: r.affectedRows ?? 0 };
    },
    async exec(text) {
      await pg.exec(text);
    },
    transaction(fn) {
      if (!root || !pg.transaction) return fn(this);
      return pg.transaction((t) => fn(pgliteExec(t, false)));
    },
    async close() {
      if (root) await pg.close?.();
    },
  };
}

// ---- locks and notifications -------------------------------------------------------------------------------------

/** What a Db needs beyond statements; shared by the root Db and every transaction's Db. */
type Primitives = Pick<Db, 'tryLock' | 'listen'> & { /** Closes what the primitives opened (the lock connection). */ end(): Promise<void> };

type Locked<T> = { ran: true; value: T } | { ran: false };

/** Wraps the driver's subscription so that nothing reaches the caller after `unlisten()`, even across reconnects. */
async function guardedListen(
  start: (onNotify: (p: string) => void, onListen: () => void) => Promise<() => Promise<void>>,
  onNotify: (payload: string) => void,
  onListen: () => void,
): Promise<{ unlisten(): Promise<void> }> {
  let active = true;
  const stop = await start((p) => { if (active) onNotify(p); }, () => { if (active) onListen(); });
  return {
    async unlisten() {
      if (!active) return;
      active = false;
      await stop();
    },
  };
}

/** Runs `fn` unless `key` is already in `keys` (held by this process through the same Db); the key is freed when `fn` settles. */
async function holdInProcess<T>(keys: Set<number>, key: number, fn: () => Promise<Locked<T>>): Promise<Locked<T>> {
  if (keys.has(key)) return { ran: false };
  keys.add(key);
  try {
    return await fn();
  } finally {
    keys.delete(key);
  }
}

/**
 * Real server. Advisory locks live on a dedicated one-connection client, opened on first use, never on a connection
 * borrowed from the pool: a reserved pool connection whose backend dies makes the driver throw outside any promise
 * (an uncaught error that ends the process) and poisons the pool. A session lock is re-entrant inside its session, so
 * the in-process set refuses a key this Db already holds. When the lock session is lost while `fn` runs, the server has
 * already released the lock: `fn` finishes, no unlock is sent, and the next call reconnects.
 */
function porsagerPrimitives(sql: postgres.Sql, openLockClient: (onclose: () => void) => postgres.Sql): Primitives {
  const held = new Set<number>();
  let lockSql: postgres.Sql | null = null;
  // Bumped whenever the lock connection closes; a lock taken in an earlier generation is gone.
  let generation = 0;
  const client = () => (lockSql ??= openLockClient(() => { generation++; }));
  return {
    tryLock<T>(key: number, fn: () => Promise<T>): Promise<Locked<T>> {
      return holdInProcess<T>(held, key, async () => {
        const c = client();
        const gen = generation;
        const [row] = await c.unsafe('select pg_try_advisory_lock($1::bigint) as ok', [key]);
        if (!row?.ok) return { ran: false };
        let value: T;
        try {
          value = await fn();
        } finally {
          if (generation === gen) {
            await c.unsafe('select pg_advisory_unlock($1::bigint)', [key]).catch((err: unknown) => {
              // A session that died during the unlock released the lock with it.
              if (generation === gen) throw err;
            });
          }
        }
        return { ran: true, value };
      });
    },
    listen(channel, onNotify, onListen) {
      // The driver listens on a connection of its own; after a drop it reconnects, listens again and calls onListen.
      return guardedListen(async (n, l) => (await sql.listen(channel, n, l)).unlisten, onNotify, onListen);
    },
    async end() {
      const c = lockSql;
      lockSql = null;
      if (c) await c.end({ timeout: 5 });
    },
  };
}

/** Advisory keys held through tryLock, per PGlite database (its one session would grant the same key twice). */
const pgliteHeld = new WeakMap<PgliteLike, Set<number>>();

function pglitePrimitives(pg: PgliteLike): Primitives {
  let held = pgliteHeld.get(pg);
  if (!held) pgliteHeld.set(pg, (held = new Set()));
  const keys = held;
  return {
    tryLock<T>(key: number, fn: () => Promise<T>): Promise<Locked<T>> {
      return holdInProcess<T>(keys, key, async () => ({ ran: true, value: await fn() }));
    },
    listen(channel, onNotify, onListen) {
      // One session, no reconnects: onListen runs once.
      return guardedListen(async (n, l) => { const stop = await pg.listen(channel, n); l(); return () => stop(); }, onNotify, onListen);
    },
    async end() {},
  };
}

// ---- Db over an executor ------------------------------------------------------------------------------------------

class PgStmt implements Stmt {
  constructor(
    private readonly ex: Exec,
    readonly text: string,
    readonly arity: number,
    readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): Stmt {
    return new PgStmt(this.ex, this.text, this.arity, values.map(toParam));
  }

  /** Runs on the given executor (a batch's transaction) or the one it was prepared on. */
  async exec(ex: Exec = this.ex): Promise<Rows> {
    if (this.arity !== this.params.length) throw new TypeError(`SQL expects ${this.arity} values, got ${this.params.length}`);
    return ex.query(this.text, this.params);
  }

  async first<T>(col?: string): Promise<T | null> {
    const { rows } = await this.exec();
    const row = rows[0];
    if (!row) return null;
    return (col === undefined ? row : (row[col] ?? null)) as T;
  }

  async all<T>(): Promise<AllResult<T>> {
    const { rows, changes } = await this.exec();
    return { results: rows as T[], success: true, meta: { changes } };
  }

  async run(): Promise<RunResult> {
    const { changes } = await this.exec();
    return { meta: { changes } };
  }
}

function runHook(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error(`after-commit hook failed (${err instanceof Error ? err.name : 'error'})`);
  }
}

class PgDb implements Db {
  constructor(
    private readonly ex: Exec,
    private readonly inTx: boolean,
    private readonly prims: Primitives,
    /** The outermost transaction's after-commit hooks (null outside a transaction). */
    private readonly hooks: (() => void)[] | null = null,
  ) {}

  prepare(sql: string): Stmt {
    const { text, arity } = translate(sql);
    return new PgStmt(this.ex, text, arity);
  }

  batch(stmts: Stmt[]): Promise<BatchResult[]> {
    return this.tx(async (db) => {
      const ex = (db as PgDb).ex;
      const out: BatchResult[] = [];
      for (const s of stmts) {
        if (!(s instanceof PgStmt)) throw new TypeError('batch takes statements from prepare()');
        const r = await s.exec(ex);
        out.push({ results: r.rows, meta: { changes: r.changes } });
      }
      return out;
    });
  }

  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (this.inTx) return fn(this);
    const hooks: (() => void)[] = [];
    const value = await this.ex.transaction((ex) => fn(new PgDb(ex, true, this.prims, hooks)));
    for (const h of hooks) runHook(h);
    return value;
  }

  afterCommit(fn: () => void): void {
    if (this.hooks) this.hooks.push(fn);
    else runHook(fn);
  }

  tryLock<T>(key: number, fn: () => Promise<T>): Promise<Locked<T>> {
    return this.prims.tryLock(key, fn);
  }

  listen(channel: string, onNotify: (payload: string) => void, onListen: () => void): Promise<{ unlisten(): Promise<void> }> {
    return this.prims.listen(channel, onNotify, onListen);
  }

  exec(sql: string): Promise<void> {
    return this.ex.exec(sql);
  }

  async close(): Promise<void> {
    await this.ex.close();
    if (!this.inTx) await this.prims.end();
  }
}

export type PgOptions = {
  max?: number;
  /** Server-side limits set on every pooled connection (AE2); milliseconds. */
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
};

/** A request waits at most 5 s for a lock, no statement runs over 15 s, and a transaction left open and idle is ended after 30 s. */
export const PG_TIMEOUTS = { lockTimeoutMs: 5_000, statementTimeoutMs: 15_000, idleInTransactionTimeoutMs: 30_000 } as const;

/** A Db over a Postgres URL (`postgres` driver, a small pool) or over a PGlite instance (tests). */
export function openPg(target: string | PgliteLike, opts: PgOptions = {}): Db {
  if (typeof target !== 'string') return new PgDb(pgliteExec(target, true), false, pglitePrimitives(target));
  const common = {
    connect_timeout: 10,
    onnotice: () => {},
    connection: {
      application_name: 'datonum-api',
      lock_timeout: opts.lockTimeoutMs ?? PG_TIMEOUTS.lockTimeoutMs,
      statement_timeout: opts.statementTimeoutMs ?? PG_TIMEOUTS.statementTimeoutMs,
      idle_in_transaction_session_timeout: opts.idleInTransactionTimeoutMs ?? PG_TIMEOUTS.idleInTransactionTimeoutMs,
    },
    types: {
      int8: { to: 20, from: [20, 1700], serialize: (x: unknown) => String(x), parse: toNumber },
      // json/jsonb parameters: toParam has already turned objects into JSON text, so a string goes out as it is. The
      // driver's default would JSON.stringify it again and store a JSON string scalar instead of the object (PGlite
      // never did); every `?::jsonb` and every insert into a jsonb column relies on this.
      json: { to: 114, from: [114, 3802], serialize: (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x)), parse: (x: string) => JSON.parse(x) },
    },
  } satisfies postgres.Options<Record<string, postgres.PostgresType>>;
  const sql = postgres(target, { ...common, max: opts.max ?? 10, idle_timeout: 30 });
  // The advisory-lock session (tryLock): one connection that stays open, never recycled while it may hold a lock.
  // idle_timeout and max_lifetime 0 mean no timer in the driver: an idle or long-lived lock connection is never closed
  // (and its lock dropped) while fn runs.
  const openLockClient = (onclose: () => void) => postgres(target, { ...common, max: 1, idle_timeout: 0, max_lifetime: 0, onclose });
  return new PgDb(porsagerExec(sql, sql), false, porsagerPrimitives(sql, openLockClient));
}
