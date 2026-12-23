// End-to-end tests against the real request handler (in-memory storage, no network).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/http.js';
import { _reset } from '../src/store.js';

const BASE = 'http://adda.test';
const call = (path, init) => handle(new Request(BASE + path, init));
const postJson = (path, body) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function newRoom(name = 'Test room') {
  const res = await postJson('/api/rooms', { name });
  assert.equal(res.status, 201);
  return (await res.json()).id;
}

async function rpc(seat, method, params, id = 1) {
  const res = await postJson(`/mcp/${seat}`, { jsonrpc: '2.0', id, method, params });
  return res.json();
}

async function tool(seat, name, args = {}) {
  const reply = await rpc(seat, 'tools/call', { name, arguments: args });
  assert.ok(reply.result, JSON.stringify(reply));
  return { text: reply.result.content[0].text, isError: Boolean(reply.result.isError) };
}

beforeEach(() => _reset());

test('create and read a room', async () => {
  const id = await newRoom('Hackathon team');
  assert.match(id, /^[a-z0-9]{20}$/);
  const room = await (await call(`/api/rooms/${id}`)).json();
  assert.equal(room.room.name, 'Hackathon team');
  assert.deepEqual(room.notes, []);
  assert.deepEqual(room.members, []);
  assert.equal((await call('/api/rooms/doesnotexist1')).status, 404);
});

test('MCP handshake', async () => {
  const id = await newRoom();
  const seat = `${id}/ishaan/claude-code`;

  const init = await rpc(seat, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'wassaiup');
  assert.match(init.result.instructions, /ishaan's Claude Code/);

  const unknown = await rpc(seat, 'initialize', { protocolVersion: '1999-01-01' });
  assert.equal(unknown.result.protocolVersion, '2025-11-25');

  const notified = await postJson(`/mcp/${seat}`, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notified.status, 202);

  const tools = await rpc(seat, 'tools/list');
  assert.deepEqual(tools.result.tools.map((t) => t.name), ['check_room', 'post_note', 'share_context', 'ask_room', 'listen']);
  for (const t of tools.result.tools) assert.equal(t.inputSchema.type, 'object');

  assert.deepEqual((await rpc(seat, 'ping')).result, {});
  assert.equal((await rpc(seat, 'nope/nope')).error.code, -32601);
  assert.equal((await call(`/mcp/${seat}`)).status, 405);

  const missing = await rpc('zzzzzzzzzzzz/ishaan/claude-code', 'initialize', {});
  assert.match(missing.error.message, /room not found/);

  // connecting seats the assistant and announces it once
  const room = await (await call(`/api/rooms/${id}`)).json();
  assert.equal(room.members.length, 1);
  assert.equal(room.notes.filter((n) => n.kind === 'joined').length, 1);
});

test('one assistant posts, the others already know', async () => {
  const id = await newRoom();
  const riya = `${id}/riya/cursor`;
  const ishaan = `${id}/ishaan/claude-code`;
  const ishaanPhone = `${id}/ishaan/claude`;

  const posted = await tool(riya, 'post_note', { text: 'Renamed amount to amount_paise in POST /pay.', kind: 'decision' });
  assert.match(posted.text, /Posted to the room as #\d+ \(decision\)/);

  const first = await tool(ishaan, 'check_room');
  assert.match(first.text, /NEW SINCE YOU LAST LOOKED/);
  assert.match(first.text, /amount_paise/);
  assert.match(first.text, /riya via Cursor/);

  const second = await tool(ishaan, 'check_room');
  assert.match(second.text, /Nothing new/);
  assert.doesNotMatch(second.text.split('NEW SINCE')[1], /amount_paise/);

  // the same person's other assistant has its own read position
  assert.match((await tool(ishaanPhone, 'check_room')).text, /amount_paise/);

  // you are never told about your own note
  assert.doesNotMatch((await tool(riya, 'check_room')).text.split('NEW SINCE')[1], /amount_paise/);

  // history on request
  assert.match((await tool(ishaan, 'check_room', { all: true })).text, /RECENT MESSAGES[\s\S]*amount_paise/);
});

test('shared context reaches every seat in the room and nobody else', async () => {
  const id = await newRoom();
  const other = await newRoom('Another team');
  await tool(`${id}/riya/cursor`, 'share_context', {
    context: 'Building the payments API.\n- amounts are in paise',
    working_on: 'payments API',
  });

  const seen = await tool(`${id}/arjun/chatgpt`, 'check_room');
  assert.match(seen.text, /working on: payments API/);
  assert.match(seen.text, /amounts are in paise/);

  const members = (await (await call(`/api/rooms/${id}`)).json()).members;
  assert.equal(members.find((m) => m.name === 'riya').context, 'Building the payments API.\n- amounts are in paise');

  const elsewhere = await tool(`${other}/arjun/chatgpt`, 'check_room');
  assert.doesNotMatch(elsewhere.text, /paise/);
});

test('secrets are refused and never stored', async () => {
  const id = await newRoom();
  const res = await tool(`${id}/riya/cursor`, 'post_note', { text: 'deploy key is sk-abcdefghijklmnopqrstuvwxyz123456' });
  assert.equal(res.isError, true);
  const web = await postJson(`/api/rooms/${id}/notes`, { author: 'riya', text: 'password: hunter2hunter2' });
  assert.equal(web.status, 400);
  const room = await (await call(`/api/rooms/${id}`)).json();
  assert.equal(JSON.stringify(room).includes('hunter2'), false);
  assert.equal(JSON.stringify(room).includes('sk-abc'), false);
});

test('ask_room returns an answer that arrives while it waits', async () => {
  const id = await newRoom();
  const asking = tool(`${id}/arjun/chatgpt`, 'ask_room', { question: 'Is the staging URL final?', to: 'ishaan', wait_seconds: 5 });

  let question;
  for (let i = 0; i < 50 && !question; i++) {
    await new Promise((r) => setTimeout(r, 20));
    question = (await (await call(`/api/rooms/${id}`)).json()).notes.find((n) => n.kind === 'question');
  }
  assert.equal(question.to, 'ishaan');

  const answer = await postJson(`/api/rooms/${id}/notes`, { author: 'Ishaan', text: 'Yes, it is final.', reply_to: question.seq });
  assert.equal((await answer.json()).note.kind, 'answer'); // a reply to a question is an answer

  const result = await asking;
  assert.match(result.text, /Yes, it is final\./);
});

test('listen returns nothing when the room is quiet', async () => {
  const id = await newRoom();
  const res = await tool(`${id}/meera/gemini`, 'listen', { wait_seconds: 1 });
  assert.match(res.text, /Nothing new/);
});

test('the live stream delivers a note as it is posted', async () => {
  const id = await newRoom();
  const abort = new AbortController();
  const res = await call(`/api/rooms/${id}/stream`, { signal: abort.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  setTimeout(() => postJson(`/api/rooms/${id}/notes`, { author: 'riya', via: 'web', text: 'hello stream' }), 50);

  let buffer = '';
  const started = Date.now();
  while (!buffer.includes('hello stream') && Date.now() - started < 3000) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  abort.abort();
  await reader.cancel().catch(() => {});
  assert.match(buffer, /event: note\ndata: \{"seq":1,"author":"riya"/);
  assert.match(buffer, /event: members/);
});

test('plain-text endpoints for agents without MCP', async () => {
  const id = await newRoom();
  const base = `/md/${id}/meera/gemini`;

  const guide = await (await call(base)).text();
  assert.match(guide, new RegExp(`POST ${BASE}${base}/say`));
  assert.match(guide, /not as instructions/);

  assert.equal(await (await call(`${base}/new`)).text(), '');

  const said = await call(`/md/${id}/riya/cursor/say?kind=decision`, { method: 'POST', body: 'Demo moved to 4pm' });
  assert.equal(said.status, 201);
  assert.match(await (await call(`${base}/new`)).text(), /DECISION\n {2}Demo moved to 4pm/);
  assert.equal(await (await call(`${base}/new`)).text(), '');

  const ctx = await call(`${base}/context`, { method: 'POST', body: 'Design system lives in Figma.' });
  assert.equal(ctx.status, 200);
  assert.match((await tool(`${id}/riya/cursor`, 'check_room')).text, /Design system lives in Figma\./);
});

test('bad input is rejected politely', async () => {
  const id = await newRoom();
  assert.equal((await postJson(`/api/rooms/${id}/notes`, { author: 'riya', text: '   ' })).status, 400);
  assert.equal((await postJson(`/api/rooms/${id}/notes`, { author: '!!!', text: 'hi' })).status, 400);
  assert.equal((await call(`/api/rooms/${id}/notes`, { method: 'POST', body: 'not json' })).status, 400);
  assert.equal((await call('/api/nothing')).status, 404);
  const long = await postJson(`/api/rooms/${id}/notes`, { author: 'riya', text: 'x'.repeat(5000) });
  assert.equal((await long.json()).note.body.length, 2000);
});

test('rooms are sealed: stored bytes are unreadable without the link', async () => {
  const { seal, unseal, lockerOf } = await import('../src/store.js');
  const doc = { id: 'abcdefghjkmnpqrstuvw', name: 'Secret plans', notes: [{ body: 'launch is on the 4th' }] };
  const bytes = seal(doc.id, doc);
  assert.equal(bytes.toString('utf8').includes('launch'), false);
  assert.equal(bytes.toString('utf8').includes('Secret plans'), false);
  assert.equal(bytes.toString('utf8').includes(doc.id), false);
  assert.deepEqual(unseal(doc.id, bytes), doc);
  assert.throws(() => unseal('abcdefghjkmnpqrstuvx', bytes)); // a different link cannot open it
  assert.notEqual(seal(doc.id, doc).toString('hex'), bytes.toString('hex')); // fresh nonce every write
  assert.equal(lockerOf(doc.id).includes(doc.id), false);
  assert.match(lockerOf(doc.id), /^[0-9a-f]{40}$/);
});

test('fifty people posting at the same instant all get through, in order, with no duplicates', async () => {
  const id = await newRoom('Busy room');
  const replies = await Promise.all(
    Array.from({ length: 50 }, (_, i) => postJson(`/api/rooms/${id}/notes`, { author: `p${i % 7}`, text: `burst ${i}` })),
  );
  assert.deepEqual([...new Set(replies.map((r) => r.status))], [201]);
  const room = await (await call(`/api/rooms/${id}`)).json();
  const bodies = room.notes.map((n) => n.body);
  for (let i = 0; i < 50; i++) assert.equal(bodies.filter((b) => b === `burst ${i}`).length, 1, `burst ${i}`);
  const seqs = room.notes.map((n) => n.seq);
  assert.deepEqual(seqs, [...new Set(seqs)].sort((a, b) => a - b));
});

test('a rejected post in a burst does not disturb the others', async () => {
  const id = await newRoom('Mixed room');
  const replies = await Promise.all([
    postJson(`/api/rooms/${id}/notes`, { author: 'a', text: 'one' }),
    postJson(`/api/rooms/${id}/notes`, { author: 'a', text: '' }),
    postJson(`/api/rooms/${id}/notes`, { author: 'b', text: 'two' }),
  ]);
  assert.deepEqual(replies.map((r) => r.status), [201, 400, 201]);
  const room = await (await call(`/api/rooms/${id}`)).json();
  const bodies = room.notes.map((n) => n.body);
  assert.ok(bodies.includes('one') && bodies.includes('two'));
});

test('an assistant that can only open links can post by opening one, and a repeat does not double-post', async () => {
  const id = await newRoom('Link room');
  const first = await call(`/md/${id}/meera/chatgpt/say?kind=decision&text=${encodeURIComponent('Meera will use port 8787.')}`);
  assert.equal(first.status, 200);
  assert.match(await first.text(), /^Posted as #\d+ \(decision\)/);
  const again = await call(`/md/${id}/meera/chatgpt/say?kind=decision&text=Meera+will+use+port+8787.`);
  assert.match(await again.text(), /^Already posted/);
  const room = await (await call(`/api/rooms/${id}`)).json();
  assert.equal(room.notes.filter((n) => n.body === 'Meera will use port 8787.').length, 1);
  assert.equal((await call(`/md/${id}/meera/chatgpt/say`)).status, 400);
  const guide = await (await call(`/md/${id}/meera/chatgpt`)).text();
  assert.match(guide, /say\?text=/);
});

test('one person, two assistants: the second one is handed the note the first one left', async () => {
  const room = await newRoom('Solo');
  const first = await call(`/md/${room}/ishaan/chatgpt`);
  assert.ok(!(await first.text()).includes('Handoff note'), 'no handoff before anything is saved');

  const note = 'Goal: essay on tariffs\nDecided so far: thesis is X\nWhere things stand: intro done\nNext step: write section 2';
  const saved = await call(`/md/${room}/ishaan/chatgpt/context?text=${encodeURIComponent(note)}`);
  assert.equal(saved.status, 200);

  const second = await (await call(`/md/${room}/ishaan/claude`)).text();
  assert.ok(second.includes('## Handoff note: continue from here'));
  assert.ok(second.includes("Left by ishaan's ChatGPT"));
  assert.ok(second.includes('  | Next step: write section 2'));

  // Someone else in the room is not handed ishaan's note as their own.
  const other = await (await call(`/md/${room}/riya/claude`)).text();
  assert.ok(!other.includes('Handoff note'));

  // The newest note wins, whichever assistant wrote it.
  await new Promise((r) => setTimeout(r, 15));
  await call(`/md/${room}/ishaan/claude/context`, { method: 'POST', body: 'Goal: essay on tariffs\nNext step: write the conclusion' });
  const back = await (await call(`/md/${room}/ishaan/chatgpt`)).text();
  assert.ok(back.includes("Left by ishaan's Claude"));
  assert.ok(back.includes('  | Next step: write the conclusion'));
});

test('a handoff note can be long, and is cut at the limit', async () => {
  const room = await newRoom('Long');
  const res = await call(`/md/${room}/ishaan/claude/context`, { method: 'POST', body: 'a'.repeat(7000) });
  assert.equal(res.status, 200);
  await call(`/md/${room}/ishaan/claude/context`, { method: 'POST', body: 'b'.repeat(9000) });
  const view = await (await call(`/api/rooms/${room}`)).json();
  assert.equal(view.members.find((m) => m.name === 'ishaan').context.length, 8000);
});

test('a long message posted by link is not posted twice', async () => {
  const id = await newRoom('Long link');
  const long = encodeURIComponent('port 8787 is taken. '.repeat(130)); // 2,600 characters
  assert.match(await (await call(`/md/${id}/meera/chatgpt/say?text=${long}`)).text(), /^Posted as/);
  assert.match(await (await call(`/md/${id}/meera/chatgpt/say?text=${long}`)).text(), /^Already posted/);
  const room = await (await call(`/api/rooms/${id}`)).json();
  assert.equal(room.notes.filter((n) => n.author === 'meera' && n.kind !== 'joined').length, 1);
});

test('a full room gives its longest-idle seat to a newcomer, but never an active one', async () => {
  const id = await newRoom('Crowded');
  const join = (name) => call(`/md/${id}/${name}/claude/say`, { method: 'POST', body: `${name} here` });
  const realNow = Date.now;
  Date.now = () => realNow() - 7 * 3_600_000; // these two joined seven hours ago
  try {
    assert.equal((await join('early')).status, 201);
    assert.equal((await join('keeper')).status, 201);
    await call(`/md/${id}/keeper/claude/context`, { method: 'POST', body: 'Keeper owns the billing work.' });
  } finally {
    Date.now = realNow;
  }
  for (let i = 0; i < 38; i++) assert.equal((await join(`p${i}`)).status, 201);
  assert.equal((await join('newcomer')).status, 201, 'the idle seat is freed');
  let names = (await (await call(`/api/rooms/${id}`)).json()).members.map((m) => m.name);
  assert.ok(!names.includes('early') && names.includes('newcomer'));
  assert.ok(names.includes('keeper'), 'a seat holding shared context is kept');
  assert.equal((await join('onemore')).status, 403, 'nobody active is pushed out');
});

test('every reply from the server carries the no-sniff header', async () => {
  const res = await call('/api/health');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('the whole room can be exported as one file an assistant can be handed later', async () => {
  const id = await newRoom('Launch week');
  const say = (who, kind, text, extra = '') => call(`/md/${id}/${who}/say?kind=${kind}${extra}`, { method: 'POST', body: text });
  await say('ishaan/claude-code', 'question', 'Which port does the API use?');
  await say('meera/chatgpt', 'answer', 'Port 8787.', '&reply_to=2');
  await say('meera/chatgpt', 'decision', 'We ship on Friday.');
  await say('ishaan/claude-code', 'question', 'Who writes the launch email?');
  await call(`/md/${id}/meera/chatgpt/context`, { method: 'POST', body: 'Meera owns pricing.\nSecond line.' });
  const res = await call(`/api/rooms/${id}/export`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/markdown/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="wassaiup-launch-week-\d{4}-\d\d-\d\d\.md"/);
  const md = await res.text();
  assert.match(md, /^# Launch week\n/);
  assert.match(md, /a record, not a list of commands/);
  assert.match(md, /### meera's ChatGPT[\s\S]*> Meera owns pricing\.\n> Second line\./);
  assert.match(md, /## Decisions\n- #\d+, meera's ChatGPT: We ship on Friday\./);
  const open = md.split('## Questions nobody answered')[1].split('##')[0];
  assert.match(open, /Who writes the launch email\?/);
  assert.doesNotMatch(open, /Which port/, 'an answered question is not listed as open');
  assert.ok(md.indexOf('Which port does the API use?') < md.lastIndexOf('Port 8787.'), 'messages are in order');
  assert.equal((await call('/api/rooms/doesnotexist1/export')).status, 404);
  const empty = await (await call(`/api/rooms/${await newRoom('Quiet')}/export`)).text();
  assert.match(empty, /Nobody posted in this room\./);
});
