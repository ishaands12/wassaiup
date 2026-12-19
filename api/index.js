// Vercel function: every dynamic route is rewritten here (see vercel.json).
import { handle } from '../src/http.js';

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
export const OPTIONS = handle;
