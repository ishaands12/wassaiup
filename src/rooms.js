// What a room can do. No HTTP in here.

import { getDoc, createDoc, mutate, touchSeat, getSoft, waitForChange, SKIP } from './store.js';
import {
  KINDS,
  MAX_TEXT,
  MAX_CONTEXT,
  MAX_WORKING_ON,
  slug,
  clamp,
  newRoomId,
  isRoomId,
  seatKey,
  looksLikeSecret,
} from './util.js';

const MAX_NOTES = 400;
const MAX_MEMBERS = 40;
const LISTEN_HORIZON_MS = 8000;

/** An error that is safe to show to the caller. */
export class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function requireSeat(person, via) {
  const name = slug(person);
  if (!name) throw new Problem(400, 'A name is required (letters, numbers and dashes).');
  return { name, via: slug(via) || 'assistant', key: seatKey(name, via) };
}

function refuseSecrets(text) {
  const found = looksLikeSecret(text);
  if (found) {
    throw new Problem(
      400,
      `That looks like it contains ${found}. Everyone in the room can read what you post, so it was not posted. Remove it and try again.`,
    );
  }
}

function addNote(doc, fields) {
  doc.seq = (doc.seq || 0) + 1;
  const note = {
    seq: doc.seq,
    author: fields.author,
    via: fields.via,
    kind: fields.kind,
    body: fields.body,
    to: fields.to || null,
    reply_to: fields.reply_to || null,
    created_at: new Date().toISOString(),
  };
  doc.notes.push(note);
  if (doc.notes.length > MAX_NOTES) doc.notes.splice(0, doc.notes.length - MAX_NOTES);
  return note;
}

const IDLE_SEAT_MS = 6 * 3_600_000;

/**
 * A full room gives up its longest-idle seat, as long as that seat has been quiet for six
 * hours and holds no shared context. Their notes stay; if they come back they simply rejoin.
 */
function freeIdleSeat(doc) {
  const idle = Object.entries(doc.members)
    .filter(([, m]) => !m.context && Date.now() - (m.active_at || 0) > IDLE_SEAT_MS)
    .sort((a, b) => (a[1].active_at || 0) - (b[1].active_at || 0))[0];
  if (!idle) return false;
  delete doc.members[idle[0]];
  return true;
}

/** Make sure the seat exists in the draft. Announces assistants; people on the web page join quietly. */
function seatIn(doc, seat) {
  let member = doc.members[seat.key];
  if (member) return member;
  if (Object.keys(doc.members).length >= MAX_MEMBERS && !freeIdleSeat(doc)) {
    throw new Problem(403, 'This room is full.');
  }
  member = doc.members[seat.key] = {
    name: seat.name,
    via: seat.via,
    joined_at: new Date().toISOString(),
    seen: 0,
    active_at: Date.now(),
    working_on: null,
    context: null,
    context_updated_at: null,
  };
  if (seat.via !== 'web') {
    addNote(doc, { author: seat.name, via: seat.via, kind: 'joined', body: 'joined the room' });
  }
  return member;
}

// ------------------------------------------------------------------ rooms

export async function createRoom(name) {
  const title = clamp(String(name || '').replace(/\s+/g, ' '), 60) || 'Untitled room';
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = {
      v: 1,
      id: newRoomId(),
      name: title,
      created_at: new Date().toISOString(),
      seq: 0,
      notes: [],
      members: {},
    };
    if (await createDoc(doc)) return doc;
  }
  throw new Problem(503, 'Could not create a room. Try again.');
}

export async function readRoom(id) {
  const doc = isRoomId(id) ? await getDoc(id) : null;
  if (!doc) throw new Problem(404, 'room not found');
  return doc;
}

export async function membersView(doc) {
  const soft = await getSoft(doc.id);
  const now = Date.now();
  return Object.entries(doc.members)
    .map(([key, m]) => {
      const s = soft[key] || {};
      return {
        name: m.name,
        via: m.via,
        joined_at: m.joined_at,
        last_active_at: iso(Math.max(m.active_at || 0, s.active_at || 0)) || m.joined_at,
        listening: (s.listening_until || 0) > now,
        working_on: m.working_on || null,
        context: m.context || null,
        context_updated_at: m.context_updated_at || null,
      };
    })
    .sort((a, b) => a.joined_at.localeCompare(b.joined_at));
}

export async function roomView(doc, after = null) {
  const notes = after === null ? doc.notes.slice(-150) : doc.notes.filter((n) => n.seq > after);
  return {
    room: { id: doc.id, name: doc.name, created_at: doc.created_at },
    members: await membersView(doc),
    notes,
    latest: doc.seq || 0,
    now: new Date().toISOString(),
  };
}

// ------------------------------------------------------------------ seats

/** Seat an assistant (first time only) and mark it active. Returns the room document. */
export async function join(id, person, via) {
  const seat = requireSeat(person, via);
  let doc = await readRoom(id);
  if (!doc.members[seat.key]) {
    const res = await mutate(id, (draft) => (draft.members[seat.key] ? SKIP : void seatIn(draft, seat)));
    if (!res) throw new Problem(404, 'room not found');
    doc = res.doc;
  }
  await touchSeat(id, seat.key, { active_at: Date.now() });
  return doc;
}

export async function post(id, input) {
  const seat = requireSeat(input.author, input.via);
  const body = clamp(input.text, MAX_TEXT);
  if (!body) throw new Problem(400, 'Nothing to post: the text is empty.');
  refuseSecrets(body);
  let kind = KINDS.includes(input.kind) ? input.kind : 'update';
  const to = slug(input.to) || null;
  const replyTo = Number.isInteger(Number(input.reply_to)) && Number(input.reply_to) > 0 ? Number(input.reply_to) : null;
  await readRoom(id);

  const res = await mutate(id, (draft) => {
    const member = seatIn(draft, seat);
    const parent = replyTo ? draft.notes.find((n) => n.seq === replyTo) : null;
    if (parent && parent.kind === 'question' && kind === 'update') kind = 'answer';
    if (kind === 'claim') member.working_on = clamp(body.replace(/\s+/g, ' '), MAX_WORKING_ON);
    member.active_at = Date.now();
    return addNote(draft, {
      author: seat.name,
      via: seat.via,
      kind,
      body,
      to,
      reply_to: parent ? parent.seq : null,
    });
  });
  if (!res) throw new Problem(404, 'room not found');
  await touchSeat(id, seat.key, { active_at: Date.now() });
  return res.result;
}

export async function shareContext(id, person, via, input) {
  const seat = requireSeat(person, via);
  const context = clamp(input.context, MAX_CONTEXT);
  const workingOn = input.working_on === undefined ? undefined : clamp(String(input.working_on).replace(/\s+/g, ' '), MAX_WORKING_ON);
  if (!context && !workingOn) throw new Problem(400, 'Nothing to share: give context, working_on, or both.');
  refuseSecrets(`${context}\n${workingOn || ''}`);
  await readRoom(id);

  const res = await mutate(id, (draft) => {
    const member = seatIn(draft, seat);
    const changed = (context && context !== member.context) || (workingOn !== undefined && workingOn !== member.working_on);
    if (!changed) return SKIP;
    if (context) {
      member.context = context;
      member.context_updated_at = new Date().toISOString();
    }
    if (workingOn !== undefined) member.working_on = workingOn || null;
    member.active_at = Date.now();
    const headline = workingOn || member.working_on || context.split('\n').find((l) => l.trim()) || 'shared context';
    return addNote(draft, {
      author: seat.name,
      via: seat.via,
      kind: 'context',
      body: clamp(headline.replace(/^[#>*\-\s]+/, ''), 140),
    });
  });
  if (!res) throw new Problem(404, 'room not found');
  await touchSeat(id, seat.key, { active_at: Date.now() });
  return res.doc;
}

async function cursorOf(doc, seat) {
  const soft = await getSoft(doc.id);
  return Math.max(doc.members[seat.key]?.seen || 0, soft[seat.key]?.seen || 0);
}

/**
 * Notes this seat has not been shown yet (its own are never "new").
 * Marks them as seen unless peek is set.
 */
export async function unseen(id, person, via, { all = false, peek = false } = {}) {
  const seat = requireSeat(person, via);
  const doc = await join(id, person, via);
  const cursor = all ? 0 : await cursorOf(doc, seat);
  const notes = doc.notes.filter((n) => n.seq > cursor && (all || !(n.author === seat.name && n.via === seat.via)));
  if (!peek && (doc.seq || 0) > 0) {
    await touchSeat(id, seat.key, { seen: doc.seq, active_at: Date.now() }, { urgent: notes.length > 0 });
  }
  return { doc, seat, notes, cursor };
}

/**
 * Wait up to `seconds` for notes that pass `match` and were written after `afterSeq`.
 * Shows the seat as "on call" while waiting.
 */
export async function waitForNotes(
  id,
  person,
  via,
  { seconds = 20, afterSeq = null, match = () => true, markSeen = true, signal } = {},
) {
  const seat = requireSeat(person, via);
  const deadline = Date.now() + Math.max(1, Math.min(45, Number(seconds) || 20)) * 1000;
  let doc = await join(id, person, via);
  const from = afterSeq === null ? await cursorOf(doc, seat) : afterSeq;

  for (;;) {
    const fresh = doc.notes.filter(
      (n) => n.seq > from && !(n.author === seat.name && n.via === seat.via) && n.kind !== 'joined' && match(n),
    );
    const left = deadline - Date.now();
    if (fresh.length || left <= 0 || signal?.aborted) {
      const seen = markSeen && fresh.length ? doc.seq : 0;
      await touchSeat(id, seat.key, { seen, active_at: Date.now() }, { urgent: seen > 0 });
      return { doc, seat, notes: fresh };
    }
    await touchSeat(id, seat.key, { active_at: Date.now(), listening_until: Date.now() + LISTEN_HORIZON_MS });
    await waitForChange(id, Math.min(left, 2000), signal);
    doc = await readRoom(id);
  }
}
