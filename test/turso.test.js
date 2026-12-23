// The Turso storage option, run against a stand-in database that speaks the same HTTP calls.
// Older rooms live in a folder of files here, to test that they are carried across.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startFakeTurso } from '../tools/fake-turso.js';

let fake, handle, store;
const BASE = 'http://adda.test';
const call = (p, init) => handle(new Request(BASE + p, init));
const postJson = (p, body) => call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const oldDir = mkdtempSync(path.join(tmpdir(), 'wassaiup-old-'));

before(async () => {
  fake = await startFakeTurso();
  process.env.TURSO_DATABASE_URL = fake.url;
  process.env.TURSO_AUTH_TOKEN = 'test-token';
  process.env.ADDA_DATA_DIR = oldDir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  ({ handle } = await import('../src/http.js'));
  store = await import('../src/store.js');
});
after(() => fake.close());

test('rooms are stored in the database, sealed', async () => {
  assert.equal(store.storeKind, 'turso');
  const room = (await (await postJson('/api/rooms', { name: 'Hosted' })).json()).id;
  const res = await postJson(`/api/rooms/${room}/notes`, { author: 'riya', via: 'web', text: 'the secret plan' });
  assert.equal(res.status, 201);
  const rows = fake.db.prepare('SELECT locker, version, sealed FROM rooms').all();
  assert.equal(rows.length, 1);
  assert.ok(rows[0].version >= 2);
  assert.ok(!rows[0].locker.includes(room), 'the room link is not stored');
  assert.ok(!Buffer.from(rows[0].sealed, 'base64').toString('utf8').includes('secret plan'), 'the message is not readable in storage');

  store._reset(); // a fresh server instance must be able to read it back
  const view = await (await call(`/api/rooms/${room}`)).json();
  assert.equal(view.notes.at(-1).body, 'the secret plan');
});

test('60 posts at the same instant are all stored', async () => {
  const room = (await (await postJson('/api/rooms', { name: 'Burst' })).json()).id;
  const codes = await Promise.all(
    Array.from({ length: 60 }, (_, i) => postJson(`/api/rooms/${room}/notes`, { author: `u${i % 9}`, via: 'web', text: `post ${i}` }).then((r) => r.status)),
  );
  assert.deepEqual([...new Set(codes)], [201]);
  store._reset();
  const view = await (await call(`/api/rooms/${room}`)).json();
  assert.equal(view.notes.filter((n) => n.body.startsWith('post ')).length, 60);
});

test('a write based on an old version is refused, not allowed to overwrite', async () => {
  const room = (await (await postJson('/api/rooms', { name: 'Race' })).json()).id;
  await postJson(`/api/rooms/${room}/notes`, { author: 'a', via: 'web', text: 'first' });
  // Another server instance changes the room behind this one's back.
  fake.db.prepare('UPDATE rooms SET version = version + 5').run();
  const res = await postJson(`/api/rooms/${room}/notes`, { author: 'a', via: 'web', text: 'second' });
  assert.equal(res.status, 201, 'it reloads and retries');
  store._reset();
  const view = await (await call(`/api/rooms/${room}`)).json();
  assert.deepEqual(view.notes.filter((n) => n.kind === 'update').map((n) => n.body), ['first', 'second']);
});

test('a room from the older storage is carried across the first time it is opened', async () => {
  const { seal, lockerOf } = store;
  const { writeFileSync } = await import('node:fs');
  const id = 'oldroomoldroomoldroo';
  const doc = { id, name: 'Before the move', created_at: new Date().toISOString(), seq: 1, members: {}, notes: [{ seq: 1, author: 'riya', via: 'web', kind: 'update', body: 'written before the move', to: null, reply_to: null, created_at: new Date().toISOString() }] };
  writeFileSync(path.join(oldDir, `${lockerOf(id)}.adda`), seal(id, doc));

  const view = await (await call(`/api/rooms/${id}`)).json();
  assert.equal(view.notes[0].body, 'written before the move');
  assert.equal(fake.db.prepare('SELECT count(*) AS n FROM rooms WHERE locker = ?').get(lockerOf(id)).n, 1);

  const res = await postJson(`/api/rooms/${id}/notes`, { author: 'arjun', via: 'web', text: 'written after' });
  assert.equal(res.status, 201);
  assert.equal((await call('/api/rooms/nosuchroomnosuchroom')).status, 404);
});

test('a wrong database token fails loudly instead of losing data quietly', async () => {
  const room = (await (await postJson('/api/rooms', { name: 'Auth' })).json()).id;
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => real(url, { ...init, headers: { ...init.headers, authorization: 'Bearer wrong' } });
  try {
    const res = await postJson(`/api/rooms/${room}/notes`, { author: 'a', via: 'web', text: 'x' });
    assert.equal(res.status, 500);
  } finally {
    globalThis.fetch = real;
  }
});

test('what an assistant has read is remembered after the server restarts', async () => {
  const room = (await (await postJson('/api/rooms', { name: 'Restart' })).json()).id;
  await postJson(`/api/rooms/${room}/notes`, { author: 'riya', via: 'web', text: 'deploy is at five' });
  const first = await (await call(`/md/${room}/dev/claude/new`)).text();
  assert.match(first, /deploy is at five/);
  store._reset(); // the server restarts and forgets everything it held in memory
  const second = await (await call(`/md/${room}/dev/claude/new`)).text();
  assert.doesNotMatch(second, /deploy is at five/, 'an old note is not handed over as new');
});
