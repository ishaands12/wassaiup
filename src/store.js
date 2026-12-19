// Room storage: one document per room, encrypted at rest.
//
// Sealed copy    : the stored bytes are AES-256-GCM ciphertext. Both the storage name and the
//                  key are derived (one-way) from the room link, and the link itself is never
//                  written anywhere. Whoever holds the storage holds nothing readable; only
//                  the people (and assistants) with the link can open a room.
// Where it lives : Vercel Blob (private store) when BLOB_READ_WRITE_TOKEN is set;
//                  files in ADDA_DATA_DIR when you host it on your own machine;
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
const ON_VERCEL = Boolean(process.env.VERCEL);
const BEACON_EVERY_MS = 1200;
const REVALIDATE_EVERY_MS = 120_000;
const MISSING_TTL_MS = 20_000;
const MAX_HOT_ROOMS = 400;

export const storeKind = BLOB ? 'blob' : DATA_DIR ? 'file' : 'memory';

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

const driver = BLOB ? blobDriver : DATA_DIR ? fileDriver : memoryDriver;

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

    // Show the change to everyone connected to this instance right away, then make it
    // durable. The live stream should not wait for a storage round trip.
    const optimistic = { doc: draft, etag: entry.etag, loadedAt: entry.loadedAt, checkedAt: Date.now() };
    hot.set(id, optimistic);
    bus.emit(id);
    try {
      const etag = await driver.write(id, draft, entry.etag);
      if (hot.get(id) === optimistic) remember(id, draft, etag);
      background(cacheSet(`rev:${lockerOf(id)}`, draft.rev));
      return settle(draft);
    } catch (err) {
      // Another instance wrote first (or storage failed): take the change back and retry on
      // top of the stored copy.
      if (hot.get(id) === optimistic) hot.set(id, entry);
      bus.emit(id);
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
