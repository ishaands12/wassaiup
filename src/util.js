// Pure helpers: no I/O, no globals. Safe to unit test in isolation.
import { randomBytes } from 'node:crypto';

export const KINDS = ['update', 'decision', 'question', 'answer', 'claim'];
export const SYSTEM_KINDS = ['joined', 'context'];

export const MAX_TEXT = 2000;
export const MAX_CONTEXT = 8000;
export const MAX_WORKING_ON = 160;

const ASSISTANT_LABELS = {
  'claude-code': 'Claude Code',
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  cursor: 'Cursor',
  codex: 'Codex',
  gemini: 'Gemini',
  web: 'web',
  agent: 'an agent',
  assistant: 'an assistant',
};

/** Lowercase a-z 0-9 and dashes, trimmed, at most `max` chars. '' if nothing usable. */
export function slug(input, max = 24) {
  return String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

/**
 * The secret part of a room link: 20 chars from 31 distinct symbols (about 99 bits).
 * It is also what the room's storage key is derived from, so it is never stored.
 */
export function newRoomId() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789x';
  const bytes = randomBytes(20);
  let out = '';
  for (const b of bytes) out += alphabet[b & 31];
  return out;
}

export function isRoomId(id) {
  return typeof id === 'string' && /^[a-z0-9]{8,24}$/.test(id);
}

/** Human label for an assistant slug: 'claude-code' -> 'Claude Code'. */
export function assistantLabel(via) {
  const key = slug(via) || 'assistant';
  if (ASSISTANT_LABELS[key]) return ASSISTANT_LABELS[key];
  return key
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Which assistant is really calling, judged from its User-Agent. People paste the line meant
 * for one assistant into another; the caller's own signature is more reliable than the URL.
 * Returns null when the caller is not recognised, and the URL's value is used.
 */
export function detectClient(userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  if (!ua) return null;
  if (/claude[-_ ]?code|claude-cli/.test(ua)) return 'claude-code';
  if (/cursor/.test(ua)) return 'cursor';
  if (/codex/.test(ua)) return 'codex';
  if (/openai|chatgpt/.test(ua)) return 'chatgpt';
  if (/claude|anthropic/.test(ua)) return 'claude';
  if (/gemini|google-extended/.test(ua)) return 'gemini';
  return null;
}

/** Stable key for one person's one assistant. */
export function seatKey(person, via) {
  return `${slug(person)}/${slug(via) || 'assistant'}`;
}

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\bsk-[A-Za-z0-9_-]{20,}/, 'an API key (sk-...)'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'a GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/, 'a GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google API key'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'a JWT'],
  [/\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*["']?[^\s"']{8,}/i, 'a password or key assignment'],
];

/** Returns a short description of the secret found in `text`, or null. */
export function looksLikeSecret(text) {
  const s = String(text ?? '');
  for (const [re, what] of SECRET_PATTERNS) if (re.test(s)) return what;
  return null;
}

/** 'just now', '3 min ago', '2 h ago', '4 d ago'. */
export function timeAgo(iso, now = Date.now()) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const KIND_LABEL = {
  update: 'UPDATE',
  decision: 'DECISION',
  question: 'QUESTION',
  answer: 'ANSWER',
  claim: 'WORKING ON IT',
  joined: 'JOINED',
  context: 'CONTEXT UPDATED',
};

/** One note as plain text for an assistant to read. */
export function formatNote(note, now = Date.now()) {
  const head = [
    `#${note.seq}`,
    `${note.author} via ${assistantLabel(note.via)}`,
    timeAgo(note.created_at, now),
    KIND_LABEL[note.kind] || String(note.kind || 'update').toUpperCase(),
  ].filter(Boolean);
  let line = head.join(' · ');
  if (note.to) line += ` → for ${note.to}`;
  if (note.reply_to) line += ` (reply to #${note.reply_to})`;
  const body = String(note.body ?? '')
    .split('\n')
    .map((l) => `  ${l}`)
    .join('\n');
  return `${line}\n${body}`;
}

/** Clamp text to max chars, marking the cut. */
export function clamp(text, max) {
  const s = String(text ?? '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
