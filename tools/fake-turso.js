// A stand-in for a Turso database, for tests: it answers the same HTTP calls
// (POST /v2/pipeline) from a throwaway SQLite database in memory.
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

export function startFakeTurso({ token = 'test-token', port = 0 } = {}) {
  const db = new DatabaseSync(':memory:');
  const stats = { requests: 0, rowsWritten: 0, denied: 0 };
  const cell = (v) => (v === null ? { type: 'null' } : typeof v === 'number' || typeof v === 'bigint' ? { type: 'integer', value: String(v) } : { type: 'text', value: String(v) });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        stats.denied += 1;
        res.writeHead(401).end('unauthorized');
        return;
      }
      stats.requests += 1;
      const results = JSON.parse(body).requests.map((r) => {
        if (r.type === 'close') return { type: 'ok', response: { type: 'close' } };
        try {
          const args = (r.stmt.args || []).map((a) => (a.type === 'integer' ? Number(a.value) : a.type === 'null' ? null : a.value));
          const stmt = db.prepare(r.stmt.sql);
          const reads = /^\s*select/i.test(r.stmt.sql);
          const rows = reads ? stmt.all(...args) : [];
          const changed = reads ? 0 : Number(stmt.run(...args).changes);
          stats.rowsWritten += changed;
          const cols = rows[0] ? Object.keys(rows[0]).map((name) => ({ name })) : [];
          return { type: 'ok', response: { type: 'execute', result: { cols, rows: rows.map((row) => Object.values(row).map(cell)), affected_row_count: changed, last_insert_rowid: null } } };
        } catch (err) {
          return { type: 'error', error: { message: String(err.message) } };
        }
      });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ baton: null, base_url: null, results }));
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, stats, db, close: () => { server.closeAllConnections(); server.close(); } })));
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const fake = await startFakeTurso({ port: Number(process.env.PORT || 8088) });
  console.log(`fake Turso on ${fake.url}`);
}
