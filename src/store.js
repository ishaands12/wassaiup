// Room storage: one document per room, encrypted at rest.
//
// Sealed copy    : the stored bytes are AES-256-GCM ciphertext. Both the storage name and the
//                  key are derived (one-way) from the room link, and the link itself is never
//                  written anywhere. Whoever holds the storage holds nothing readable; only
//                  the people (and assistants) with the link can open a room.
// Where it lives : a Turso database (hosted SQLite) when TURSO_DATABASE_URL is set;
//                  Vercel Blob (private store) when BLOB_READ_WRITE_TOKEN is set;
//                  a SQLite database file when WASSAIUP_DB is set (hosting on your own machine);
//                  files in ADDA_DATA_DIR (older self-hosting option);
//                  otherwise an in-process map (tests).
// Hot copy       : every instance keeps the rooms it has touched in memory.
// Cross-instance : every stored write carries a version precondition, so two instances can
//                  never overwrite each other's notes. A small revision beacon in the Vercel
//                  Runtime Cache tells other instances to reload.
// Soft state     : presence and read cursors. Kept in memory + Runtime Cache and folded into
//                  the document on the next stored write, so they cost no writes of their own.

import { EventEmitter } from 'node:events';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { getCache, waitUntil } from '@vercel/functions';

const BLOB = Boolean(process.env.BLOB_READ_WRITE_TOKEN);
const DATA_DIR = process.env.ADDA_DATA_DIR || '';
const DB_FILE = process.env.WASSAIUP_DB || '';
const TURSO_URL = (process.env.TURSO_DATABASE_URL || '').replace(/^(libsql|turso):\/\//, 'https://').replace(/\/+$/, '');
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN || '';
const ON_VERCEL = Boolean(process.env.VERCEL);
const BEACON_EVERY_MS = 1200;
const REVALIDATE_EVERY_MS = 120_000;
const MISSING_TTL_MS = 20_000;
const MAX_HOT_ROOMS = 400;

export const storeKind = TURSO_URL ? 'turso' : BLOB ? 'blob' : DB_FILE ? 'sqlite' : DATA_DIR ? 'file' : 'memory';

const hot = new Map(); // id -> { doc, etag, loadedAt, checkedAt }
const missing = new Map(); // id -> timestamp of last "not found"
const locks = new Map(); // id -> tail of the promise chain
const softMem = new Map(); // id -> { [seatKey]: { seen, active_at, listening_until } }
const softSync = new Map(); // id -> { readAt, wroteAt }
const bus = new EventEmitter();
bus.setMaxListeners(0);

class Conflict extends Error {}

/** Last observed latency of each backend call, for /api/health. */
export const timings = {};
async function timed(name, task) {
  const start = Date.now();
  try {
    return await task();
  } finally {
    timings[name] = Date.now() - start;
  }
}

/** Let a promise finish after the response has been sent. */
function background(promise) {
  const settled = Promise.resolve(promise).catch(() => {});
  if (!ON_VERCEL) return;
  try {
    waitUntil(settled);
  } catch {
    /* outside a request: nothing to keep alive */
  }
}

// ---------------------------------------------------------------- sealing

const MAGIC = Buffer.from('ADDA1');
const derive = (label, id) => createHash('sha256').update(`adda:${label}:${id}`).digest();

/** Storage name for a room. Derived from the link; the link cannot be derived from it. */
export const lockerOf = (id) => derive('locker', id).toString('hex').slice(0, 40);

/** Encrypt a room document with the key derived from its link. */
export function seal(id, doc) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive('key', id), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(doc), 'utf8'), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

/** Decrypt what seal() produced. Throws if the bytes were not sealed with this link. */
export function unseal(id, bytes) {
  const buf = Buffer.from(bytes);
  if (!buf.subarray(0, 5).equals(MAGIC)) throw new Error('not a sealed room');
  const decipher = createDecipheriv('aes-256-gcm', derive('key', id), buf.subarray(5, 17));
  decipher.setAuthTag(buf.subarray(17, 33));
  return JSON.parse(Buffer.concat([decipher.update(buf.subarray(33)), decipher.final()]).toString('utf8'));
}

// ---------------------------------------------------------------- drivers

const memoryDisk = new Map(); // locker -> { bytes, etag }
const tagOf = (bytes) => createHash('sha1').update(bytes).digest('hex');

const memoryDriver = {
  async read(id, etag) {
    const row = memoryDisk.get(lockerOf(id));
    if (!row) return null;
    if (etag && etag === row.etag) return { notModified: true };
    return { doc: unseal(id, row.bytes), etag: row.etag };
  },
  async write(id, doc, etag) {
    const row = memoryDisk.get(lockerOf(id));
    if (etag ? !row || row.etag !== etag : Boolean(row)) throw new Conflict();
    const bytes = seal(id, doc);
    memoryDisk.set(lockerOf(id), { bytes, etag: tagOf(bytes) });
    return tagOf(bytes);
  },
};

// Self-hosting: rooms as sealed files on your own disk (single process).
const filePath = (id) => path.join(DATA_DIR, `${lockerOf(id)}.adda`);

const fileDriver = {
  async read(id, etag) {
    let bytes;
    try {
      bytes = await readFile(filePath(id));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    const tag = tagOf(bytes);
    if (etag && etag === tag) return { notModified: true };
    return { doc: unseal(id, bytes), etag: tag };
  },
  async write(id, doc, etag) {
    let current = null;
    try {
      current = tagOf(await readFile(filePath(id)));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (etag ? current !== etag : current !== null) throw new Conflict();
    const bytes = seal(id, doc);
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(`${filePath(id)}.tmp`, bytes);
    await rename(`${filePath(id)}.tmp`, filePath(id));
    return tagOf(bytes);
  },
};

const blobPath = (id) => `rooms/${lockerOf(id)}.adda`;

const blobDriver = {
  // The version tag a conditional write accepts is the one head() and put() report, so the
  // tag always comes from head(), taken BEFORE the content is read. If someone writes in
  // between, our copy is newer than our tag and the next write is refused and retried,
  // which is the safe direction (an update can be delayed, never lost).
  async read(id, etag) {
    const { get, head, BlobNotFoundError } = await import('@vercel/blob');
    let meta;
    try {
      meta = await timed('blob_head_ms', () => head(blobPath(id)));
    } catch (err) {
      if (err instanceof BlobNotFoundError) return null;
      throw err;
    }
    if (etag && meta.etag === etag) return { notModified: true };
    const res = await timed('blob_read_ms', () => get(blobPath(id), { access: 'private', useCache: false }));
    if (!res) return null;
    const bytes = Buffer.from(await new Response(res.stream).arrayBuffer());
    return { doc: unseal(id, bytes), etag: meta.etag };
  },
  async write(id, doc, etag) {
    const { put, BlobPreconditionFailedError } = await import('@vercel/blob');
    try {
      const res = await timed('blob_write_ms', () =>
        put(blobPath(id), seal(id, doc), {
          access: 'private',
          contentType: 'application/octet-stream',
          addRandomSuffix: false,
          ...(etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false }),
        }),
      );
      return res.etag;
    } catch (err) {
      if (err instanceof BlobPreconditionFailedError) throw new Conflict();
      // creating a room whose id already exists
      if (!etag && /already exists/i.test(String(err?.message))) throw new Conflict();
      throw err;
    }
  },
};

// Self-hosting with a real database: one SQLite file on the host's own disk, using the
// database built into Node (no extra install). Each room is one sealed row with a version
// number; a write only lands if the version it was based on is still the current one, so
// two writers can never overwrite each other. Loaded only when WASSAIUP_DB is set.
let sqlite = null;
async function db() {
  if (sqlite) return sqlite;
  const { DatabaseSync } = await import('node:sqlite');
  await mkdir(path.dirname(path.resolve(DB_FILE)), { recursive: true });
  const handle = new DatabaseSync(DB_FILE);
  handle.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  handle.exec(
    'CREATE TABLE IF NOT EXISTS rooms (locker TEXT PRIMARY KEY, version INTEGER NOT NULL, sealed BLOB NOT NULL, updated_at TEXT NOT NULL) WITHOUT ROWID',
  );
  sqlite = {
    get: handle.prepare('SELECT version, sealed FROM rooms WHERE locker = ?'),
    insert: handle.prepare('INSERT OR IGNORE INTO rooms (locker, version, sealed, updated_at) VALUES (?, 1, ?, ?)'),
    update: handle.prepare('UPDATE rooms SET sealed = ?, version = version + 1, updated_at = ? WHERE locker = ? AND version = ?'),
  };
  return sqlite;
}

const sqliteDriver = {
  async read(id, etag) {
    const row = (await db()).get.get(lockerOf(id));
    if (!row) return null;
    if (etag && etag === String(row.version)) return { notModified: true };
    return { doc: unseal(id, row.sealed), etag: String(row.version) };
  },
  async write(id, doc, etag) {
    const q = await db();
    const now = new Date().toISOString();
    if (!etag) {
      if (q.insert.run(lockerOf(id), seal(id, doc), now).changes !== 1) throw new Conflict();
      return '1';
    }
    if (q.update.run(seal(id, doc), now, lockerOf(id), Number(etag)).changes !== 1) throw new Conflict();
    return String(Number(etag) + 1);
  },
};

// Hosted database: Turso (SQLite over HTTP), spoken to with plain fetch so there is nothing
// to install. Same shape as the SQLite file above: one sealed row per room and a version
// number that every write must match. The sealed bytes are stored as base64 text.
const TURSO_TABLE =
  'CREATE TABLE IF NOT EXISTS rooms (locker TEXT PRIMARY KEY, version INTEGER NOT NULL, sealed TEXT NOT NULL, updated_at TEXT NOT NULL) WITHOUT ROWID';
const tursoArg = (v) => (typeof v === 'number' ? { type: 'integer', value: String(v) } : { type: 'text', value: String(v) });
const tursoCell = (c) => (!c || c.type === 'null' ? null : c.type === 'integer' ? Number(c.value) : c.value);

/** Run one statement and return { rows, changed }. */
async function tursoRun(sql, args = []) {
  const res = await fetch(`${TURSO_URL}/v2/pipeline`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TURSO_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql, args: args.map(tursoArg) } }, { type: 'close' }] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`database answered ${res.status}`);
  const first = (await res.json()).results?.[0];
  if (first?.type !== 'ok') throw new Error(`database error: ${first?.error?.message || 'no result'}`);
  const result = first.response.result;
  return { rows: (result.rows || []).map((row) => row.map(tursoCell)), changed: Number(result.affected_row_count || 0) };
}

let tursoReady = null;
const tursoTable = () =>
  (tursoReady ||= tursoRun(TURSO_TABLE).catch((err) => {
    tursoReady = null;
    throw err;
  }));

// Rooms created before the move stay where they were until someone opens them: the first
// read that misses here looks in the older storage and copies the room across.
let older = null;

const tursoDriver = {
  async read(id, etag) {
    await tursoTable();
    const locker = lockerOf(id);
    const query = () =>
      timed('turso.read', () =>
        tursoRun('SELECT version, CASE WHEN version = ? THEN NULL ELSE sealed END FROM rooms WHERE locker = ?', [etag ? Number(etag) : -1, locker]),
      );
    let { rows } = await query();
    if (!rows.length && older) {
      const old = await older.read(id, null);
      if (!old?.doc) return null;
      await tursoRun('INSERT INTO rooms (locker, version, sealed, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(locker) DO NOTHING', [
        locker,
        seal(id, old.doc).toString('base64'),
        new Date().toISOString(),
      ]);
      ({ rows } = await query());
    }
    if (!rows.length) return null;
    const [version, sealed] = rows[0];
    if (sealed === null) return { notModified: true };
    return { doc: unseal(id, Buffer.from(sealed, 'base64')), etag: String(version) };
  },
  async write(id, doc, etag) {
    await tursoTable();
    const sealed = seal(id, doc).toString('base64');
    const now = new Date().toISOString();
    const { changed } = await timed('turso.write', () =>
      etag
        ? tursoRun('UPDATE rooms SET sealed = ?, version = version + 1, updated_at = ? WHERE locker = ? AND version = ?', [sealed, now, lockerOf(id), Number(etag)])
        : tursoRun('INSERT INTO rooms (locker, version, sealed, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(locker) DO NOTHING', [lockerOf(id), sealed, now]),
    );
    if (changed !== 1) throw new Conflict();
    return etag ? String(Number(etag) + 1) : '1';
  },
};

const local = BLOB ? blobDriver : DB_FILE ? sqliteDriver : DATA_DIR ? fileDriver : memoryDriver;
if (TURSO_URL && local !== memoryDriver) older = local;
const driver = TURSO_URL ? tursoDriver : local;

// ---------------------------------------------------------- runtime cache

function runtimeCache() {
  return ON_VERCEL ? getCache({ namespace: 'adda' }) : null;
}

async function cacheGet(key) {
  try {
    const c = runtimeCache();
    return c ? await timed('cache_get_ms', () => c.get(key)) : null;
  } catch {
    return null;
  }
}

async function cacheSet(key, value, ttl = 7 * 86400) {
  try {
    const c = runtimeCache();
    if (c) await timed('cache_set_ms', () => c.set(key, value, { ttl }));
  } catch {
    /* the cache is an optimisation; never fail a request over it */
  }
}

// ------------------------------------------------------------------ rooms

function remember(id, doc, etag) {
  const now = Date.now();
  hot.set(id, { doc, etag, loadedAt: now, checkedAt: now });
  missing.delete(id);
  if (hot.size > MAX_HOT_ROOMS) {
    const oldest = [...hot.entries()].sort((a, b) => a[1].checkedAt - b[1].checkedAt).slice(0, 50);
    for (const [key] of oldest) hot.delete(key);
  }
}

async function load(id, { force = false } = {}) {
  const retrying = force;
  let entry = hot.get(id);
  const now = Date.now();

  if (!entry && !force) {
    const miss = missing.get(id);
    if (miss && now - miss < MISSING_TTL_MS) return null;
  }

  if (entry && !force) {
    if (BLOB && now - entry.checkedAt > BEACON_EVERY_MS) {
      entry.checkedAt = now;
      const rev = await cacheGet(`rev:${lockerOf(id)}`);
      if ((typeof rev === 'number' && rev > (entry.doc.rev || 0)) || now - entry.loadedAt > REVALIDATE_EVERY_MS) {
        force = true;
      }
    }
    if (!force) return entry;
  }

  // A forced reload (after a refused write) always fetches the content again.
  const res = await driver.read(id, retrying ? null : entry?.etag);
  if (res === null) {
    hot.delete(id);
    missing.set(id, now);
    return null;
  }
  if (res.notModified) {
    entry.loadedAt = entry.checkedAt = Date.now();
    return entry;
  }
  const changed = !entry || (res.doc.rev || 0) !== (entry.doc.rev || 0);
  remember(id, res.doc, res.etag);
  if (changed && entry) bus.emit(id);
  return hot.get(id);
}

function withLock(id, task) {
  const tail = locks.get(id) || Promise.resolve();
  const run = tail.then(task, task);
  const settled = run.catch(() => {});
  locks.set(id, settled);
  settled.then(() => {
    if (locks.get(id) === settled) locks.delete(id);
  });
  return run;
}

/** Current room document, or null. Treat the result as read-only. */
export async function getDoc(id) {
  const entry = await load(id);
  return entry ? entry.doc : null;
}

/** Store a brand-new room document. Returns false if the id is taken. */
export async function createDoc(doc) {
  doc.rev = 1;
  try {
    const etag = await driver.write(doc.id, doc, null);
    remember(doc.id, doc, etag);
    background(cacheSet(`rev:${lockerOf(doc.id)}`, doc.rev));
    return true;
  } catch (err) {
    if (err instanceof Conflict) return false;
    throw err;
  }
}

export const SKIP = Symbol('skip');

/**
 * Apply `fn(draft)` to a room and persist it. `fn` may throw to reject the change,
 * or return SKIP to leave the room untouched. Retries when another instance wrote first.
 * Resolves to { doc, result } or null when the room does not exist.
 */
export function mutate(id, fn) {
  return new Promise((resolve, reject) => {
    let queue = pending.get(id);
    if (!queue) pending.set(id, (queue = []));
    queue.push({ fn, resolve, reject });
    if (!draining.has(id)) drain(id);
  });
}

// Changes to one room that arrive together on this instance are saved in one write.
// Without this, twenty people posting at once means twenty storage round trips in a row.
const pending = new Map();
const draining = new Set();

async function drain(id) {
  draining.add(id);
  try {
    while (pending.get(id)?.length) {
      const batch = pending.get(id).splice(0);
      try {
        await commit(id, batch);
      } catch (err) {
        for (const item of batch) item.reject(err);
      }
    }
  } finally {
    draining.delete(id);
    pending.delete(id);
  }
}

async function commit(id, batch) {
  for (let attempt = 0; attempt < 14; attempt++) {
    // Several instances can write to one room at once; spread the retries out so they stop colliding.
    if (attempt > 0) await new Promise((r) => setTimeout(r, Math.random() * Math.min(1200, 150 * attempt)));
    const entry = await load(id, { force: attempt > 0 });
    if (!entry) {
      for (const item of batch) item.resolve(null);
      return;
    }
    // Apply each change to its own copy, so one that throws cannot leave half an edit behind.
    let draft = entry.doc;
    let changed = false;
    const outcomes = batch.map(({ fn }) => {
      const trial = structuredClone(draft);
      try {
        const result = fn(trial);
        if (result === SKIP) return { skip: true, result };
        draft = trial;
        changed = true;
        return { result };
      } catch (error) {
        return { error };
      }
    });
    const settle = (doc) =>
      batch.forEach((item, i) => {
        const o = outcomes[i];
        if (o.error) item.reject(o.error);
        else item.resolve({ doc, result: o.result });
      });
    if (!changed) return settle(entry.doc);

    draft.rev = (entry.doc.rev || 0) + 1;
    foldSoft(id, draft);

    // Store first, then show. Showing a note before it is stored meant that when another
    // instance won the write, viewers here kept a note that never existed and then ignored
    // the real one that took its number.
    try {
      const etag = await driver.write(id, draft, entry.etag);
      const current = hot.get(id);
      if (!current || (current.doc.rev || 0) <= draft.rev) remember(id, draft, etag);
      bus.emit(id);
      background(cacheSet(`rev:${lockerOf(id)}`, draft.rev));
      return settle(draft);
    } catch (err) {
      // Another instance wrote first: retry on top of the stored copy.
      if (!(err instanceof Conflict)) throw err;
    }
  }
  throw new Error('The room is busy. Try again in a moment.');
}

/** Resolve when the room changes on this instance, or after `ms`. */
export function waitForChange(id, ms, signal) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      bus.off(id, finish);
      signal?.removeEventListener?.('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    bus.on(id, finish);
    signal?.addEventListener?.('abort', finish, { once: true });
  });
}

// ------------------------------------------------------------- soft state

function mergeSeat(a = {}, b = {}) {
  return {
    seen: Math.max(a.seen || 0, b.seen || 0),
    active_at: Math.max(a.active_at || 0, b.active_at || 0),
    listening_until: Math.max(a.listening_until || 0, b.listening_until || 0),
  };
}

function mergeSoft(a = {}, b = {}) {
  const out = { ...a };
  for (const [seat, value] of Object.entries(b || {})) out[seat] = mergeSeat(out[seat], value);
  return out;
}

const DURABLE_READS = ['turso', 'sqlite', 'file'].includes(storeKind);

function foldSoft(id, draft) {
  const soft = softMem.get(id);
  if (!soft) return;
  for (const [seat, value] of Object.entries(soft)) {
    const member = draft.members?.[seat];
    if (!member) continue;
    member.seen = Math.max(member.seen || 0, value.seen || 0);
    member.active_at = Math.max(member.active_at || 0, value.active_at || 0);
  }
}

/** Record presence / read position for one seat. Cheap: no durable write. */
export async function touchSeat(id, seat, patch, { urgent = false } = {}) {
  const soft = softMem.get(id) || {};
  const before = soft[seat] || {};
  const next = mergeSeat(before, patch);
  soft[seat] = next;
  softMem.set(id, soft);
  const wasListening = (before.listening_until || 0) > Date.now();
  const isListening = (next.listening_until || 0) > Date.now();
  if (wasListening !== isListening || next.seen !== before.seen) bus.emit(id);

  // Where a write costs next to nothing, store the read position so a restart or a cold
  // instance cannot hand an assistant old notes as new. Blob storage has a small monthly
  // write allowance, so there it stays in the cache and rides along with the next post.
  if (urgent && next.seen > (before.seen || 0) && DURABLE_READS) {
    await mutate(id, (draft) => {
      const member = draft.members?.[seat];
      if (!member || (member.seen || 0) >= next.seen) return SKIP;
      member.seen = next.seen;
    }).catch((err) => console.error('read position not stored', err.message));
  }

  if (!ON_VERCEL) return;
  const sync = softSync.get(id) || { readAt: 0, wroteAt: 0 };
  const now = Date.now();
  if (!urgent && now - sync.wroteAt < 3000) return;
  sync.wroteAt = now;
  softSync.set(id, sync);
  background(
    (async () => {
      const remote = await cacheGet(`soft:${lockerOf(id)}`);
      const merged = mergeSoft(remote || {}, softMem.get(id) || {});
      softMem.set(id, merged);
      await cacheSet(`soft:${lockerOf(id)}`, merged);
    })(),
  );
}

/** Presence / read positions for a room, merged across instances when possible. */
export async function getSoft(id) {
  let soft = softMem.get(id) || {};
  if (ON_VERCEL) {
    const sync = softSync.get(id) || { readAt: 0, wroteAt: 0 };
    const now = Date.now();
    if (now - sync.readAt > 2500) {
      sync.readAt = now;
      softSync.set(id, sync);
      const remote = await cacheGet(`soft:${lockerOf(id)}`);
      if (remote) {
        soft = mergeSoft(soft, remote);
        softMem.set(id, soft);
      }
    }
  }
  return soft;
}

/** Test helper: forget everything held in this process. */
export function _reset() {
  hot.clear();
  missing.clear();
  locks.clear();
  pending.clear();
  draining.clear();
  softMem.clear();
  softSync.clear();
  memoryDisk.clear();
}
