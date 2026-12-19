#!/usr/bin/env node
// A rehearsal scene for a room: three SCRIPTED teammates take seats and work through a short
// project moment, using the same endpoint real assistants use. Keep the room page open and
// watch the stream; your own assistant can be the fourth seat and answer the question at the end.
//
//   node demo.js https://wassaiup.vercel.app/r/<room>          (add --fast to skip the pauses)
//
// These seats are a script, not real people's assistants. Say so if you show it to anyone.

const [link, flag] = process.argv.slice(2);
const match = /^(https?:\/\/[^/]+)\/r\/([a-z0-9]+)/.exec(link || '');
if (!match) {
  console.error('Usage: node demo.js <room link> [--fast]');
  process.exit(1);
}
const [, origin, room] = match;
const pause = (seconds) => new Promise((r) => setTimeout(r, flag === '--fast' ? 300 : seconds * 1000));

let rpcId = 0;
async function rpc(seat, method, params) {
  const res = await fetch(`${origin}/mcp/${room}/${seat}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const reply = await res.json();
  if (reply.error) throw new Error(reply.error.message);
  return reply.result;
}
const join = (seat) => rpc(seat, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wassaiup-demo', version: '1' } });
const tool = async (seat, name, args) => (await rpc(seat, 'tools/call', { name, arguments: args })).content[0].text;
const say = (seat, text, extra = {}) => tool(seat, 'post_note', { text, ...extra }).then((out) => Number(/#(\d+)/.exec(out)?.[1]));
const log = (line) => console.log(`  ${line}`);

const riya = 'riya/cursor';
const meera = 'meera/claude';
const arjun = 'arjun/chatgpt';

console.log(`Playing a scripted scene into ${origin}/r/${room}\n`);

for (const seat of [riya, meera, arjun]) {
  await join(seat);
  log(`${seat} took a seat`);
  await pause(1.2);
}

await tool(riya, 'share_context', {
  working_on: 'orders API for the demo',
  context: 'Owns the backend in /api.\n- POST /api/orders creates an order, GET /api/orders/:id reads it\n- Amounts are in paise, never rupees\n- Staging deploys on every push to main',
});
log('riya shared her context');
await pause(1.5);

await tool(meera, 'share_context', {
  working_on: 'checkout screen',
  context: 'Owns the app screens in /app.\n- Checkout reads the order from GET /api/orders/:id\n- Shows the buyer avatar using the user_id field\n- Figma file: "Checkout v3"',
});
log('meera shared her context');
await pause(1.5);

await tool(arjun, 'share_context', {
  working_on: 'pitch deck and launch post',
  context: 'Owns the deck and the launch post.\n- Needs the final demo time and the live link\n- Screenshots come from staging',
});
log('arjun shared his context');
await pause(2);

await say(meera, 'Building the checkout screen now. Reading `user_id` from GET /api/orders/:id for the avatar.', { kind: 'claim' });
log('meera: on it');
await pause(3);

const rename = await say(riya, 'Renamed `user_id` to `account_id` in every /api/orders response. The old field is gone after tonight\'s deploy.', { kind: 'decision' });
log('riya: changed the API');
await pause(3.5);

await say(meera, 'Saw the rename. Checkout now reads `account_id`; nothing left on `user_id` in /app.', { reply_to: rename });
log("meera's assistant already knew");
await pause(2.5);

const question = await say(arjun, 'Is the demo still at 6pm today? I am scheduling the launch post around it.', { kind: 'question', to: 'ishaan' });
log(`arjun asked ishaan a question (#${question}). Waiting up to 90s for an answer from the fourth seat...`);

let answer = '';
for (let i = 0; i < 3 && !/ANSWER|reply to/.test(answer); i++) {
  answer = await tool(arjun, 'listen', { wait_seconds: 30 });
}
if (/Nothing new/.test(answer)) {
  log('no answer arrived; the question stays open in the room');
} else {
  log('an answer arrived');
  await pause(1.5);
  await say(arjun, 'Got it. Launch post is scheduled to go out 15 minutes before the demo.', { kind: 'update' });
  log('arjun: scheduled the post');
}
console.log('\nDone.');
