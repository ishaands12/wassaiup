// First draft written by a local model (qwen2.5-coder), expectations corrected by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slug, isRoomId, newRoomId, assistantLabel, seatKey, looksLikeSecret, timeAgo, formatNote, clamp } from '../src/util.js';

test('slug', () => {
  assert.equal(slug(null), '');
  assert.equal(slug(undefined), '');
  assert.equal(slug(''), '');
  assert.equal(slug('hello-world'), 'hello-world');
  assert.equal(slug('Hello-World'), 'hello-world');
  assert.equal(slug('hello, world!'), 'hello-world');
  assert.equal(slug('  Riya S.  '), 'riya-s');
  assert.equal(slug('../../etc/passwd'), 'etc-passwd');
  assert.equal(slug('a'.repeat(40)), 'a'.repeat(24));
  assert.equal(slug('abc def', 4), 'abc'); // never ends on a dash after the cut
});

test('isRoomId', () => {
  assert.equal(isRoomId('4auyfuh48jxm'), true);
  assert.equal(isRoomId('abc123'), false); // too short
  assert.equal(isRoomId('a'.repeat(25)), false); // too long
  assert.equal(isRoomId('abc123-xyz99'), false);
  assert.equal(isRoomId('ABCDEFGH1234'), false);
  assert.equal(isRoomId(null), false);
  assert.equal(isRoomId(12345678), false);
});

test('newRoomId', () => {
  const ids = new Set(Array.from({ length: 200 }, newRoomId));
  assert.equal(ids.size, 200);
  for (const id of ids) {
    assert.match(id, /^[a-z0-9]{20}$/);
    assert.equal(isRoomId(id), true);
  }
});

test('assistantLabel', () => {
  assert.equal(assistantLabel('claude-code'), 'Claude Code');
  assert.equal(assistantLabel('claude'), 'Claude');
  assert.equal(assistantLabel('chatgpt'), 'ChatGPT');
  assert.equal(assistantLabel('cursor'), 'Cursor');
  assert.equal(assistantLabel('web'), 'web');
  assert.equal(assistantLabel('my-own-bot'), 'My Own Bot');
  assert.equal(assistantLabel(null), 'an assistant');
  assert.equal(assistantLabel(''), 'an assistant');
});

test('seatKey', () => {
  assert.equal(seatKey('Riya', 'Cursor'), 'riya/cursor');
  assert.equal(seatKey('ishaan', 'claude-code'), 'ishaan/claude-code');
  assert.equal(seatKey('ishaan', null), 'ishaan/assistant');
  assert.equal(seatKey('ishaan', ''), 'ishaan/assistant');
});

test('looksLikeSecret lets ordinary notes through', () => {
  assert.equal(looksLikeSecret(null), null);
  assert.equal(looksLikeSecret(''), null);
  assert.equal(looksLikeSecret('Renamed amount to amount_paise in POST /pay.'), null);
  assert.equal(looksLikeSecret('The password reset flow is done, token expiry is 15 minutes.'), null);
  assert.equal(looksLikeSecret('ask-me-anything session moved to 4pm'), null);
});

test('looksLikeSecret catches keys', () => {
  assert.equal(looksLikeSecret('key is sk-abcdefghijklmnopqrstuvwxyz123456'), 'an API key (sk-...)');
  assert.equal(looksLikeSecret(`ghp_${'a1B2'.repeat(9)}`), 'a GitHub token');
  assert.equal(looksLikeSecret('aws AKIAIOSFODNN7EXAMPLE here'), 'an AWS access key');
  assert.equal(looksLikeSecret('-----BEGIN RSA PRIVATE KEY-----\nMIIE...'), 'a private key');
  assert.equal(looksLikeSecret('-----BEGIN PRIVATE KEY-----'), 'a private key');
  assert.equal(looksLikeSecret('xoxb-1234567890-abcdefghij'), 'a Slack token');
  assert.equal(looksLikeSecret('password: hunter2hunter2'), 'a password or key assignment');
  assert.equal(looksLikeSecret('API_KEY=abcd1234efgh5678'), 'a password or key assignment');
});

test('timeAgo', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  assert.equal(timeAgo(now, now), 'just now');
  assert.equal(timeAgo(now - 20_000, now), 'just now');
  assert.equal(timeAgo(now - 30 * 60_000, now), '30 min ago');
  assert.equal(timeAgo(now - 2 * 3_600_000, now), '2 h ago');
  assert.equal(timeAgo(now - 48 * 3_600_000, now), '2 d ago');
  assert.equal(timeAgo('2026-01-01T11:57:00Z', now), '3 min ago');
  assert.equal(timeAgo(now + 60_000, now), 'just now'); // clock skew never shows the future
  assert.equal(timeAgo('not a date', now), '');
});

test('formatNote', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const note = {
    seq: 7,
    author: 'riya',
    via: 'cursor',
    kind: 'decision',
    body: 'Line one\nLine two',
    to: 'ishaan',
    reply_to: 3,
    created_at: '2026-01-01T11:58:00Z',
  };
  assert.equal(formatNote(note, now), '#7 · riya via Cursor · 2 min ago · DECISION → for ishaan (reply to #3)\n  Line one\n  Line two');
  assert.equal(
    formatNote({ seq: 1, author: 'a', via: 'claude-code', kind: 'claim', body: 'x', created_at: '2026-01-01T12:00:00Z' }, now),
    '#1 · a via Claude Code · just now · WORKING ON IT\n  x',
  );
});

test('clamp', () => {
  assert.equal(clamp(null, 20), '');
  assert.equal(clamp(undefined, 20), '');
  assert.equal(clamp('  hello  ', 20), 'hello');
  assert.equal(clamp('hello world', 50), 'hello world');
  assert.equal(clamp('hello world', 10), 'hello wor…');
  assert.equal(clamp('hello world', 10).length, 10);
});

test('detectClient recognises the caller, whatever the URL says', async () => {
  const { detectClient } = await import('../src/util.js');
  assert.equal(detectClient('claude-code/2.1.0 (cli)'), 'claude-code');
  assert.equal(detectClient('Cursor/1.4.2'), 'cursor');
  assert.equal(detectClient('openai-mcp/1.0.0'), 'chatgpt');
  assert.equal(detectClient('Mozilla/5.0 (compatible; ChatGPT-User/1.0)'), 'chatgpt');
  assert.equal(detectClient('Claude-User'), 'claude');
  assert.equal(detectClient('curl/8.7.1'), null);
  assert.equal(detectClient(''), null);
});
