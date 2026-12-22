/** A minimal fake of the server's HTTP contract, used to prove the contract tests before the real server exists. */
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const LONG_TXT = join(here, '..', '..', '.cache', 'fixtures', 'long-600s.txt');
const REF = readFileSync(join(here, '..', '..', '..', 'mvp-echo-toolbar', 'test', 'fixtures', 'wine-ref', 'ref.txt'), 'utf8').trim();

/** @param {{key?: string, model?: string}} opts  key set = bearer keys enforced everywhere except /health */
export async function startStub({ key = '', model = 'local-stub' } = {}) {
  const server = http.createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const path = new URL(req.url, 'http://x').pathname;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (path === '/health') return json(200, { status: 'ok', engine: { state: 'loaded', model_id: model, variant: 'int8', provider: 'cpu' } });
      if (key && req.headers.authorization !== `Bearer ${key}`) return json(401, { error: 'Invalid or missing API key' });
      if (path === '/v1/models' && req.method === 'GET') {
        return json(200, { object: 'list', data: [{ id: model.replace(/^local-/, 'server-'), label: 'Stub', group: 'gpu', active: true }] });
      }
      if (path === '/v1/audio/transcriptions' && req.method === 'POST') {
        const body = Buffer.concat(chunks).toString('latin1');
        const name = /filename="([^"]*)"/.exec(body)?.[1] || '';
        const text = name.startsWith('live') ? 'stub live text' : name.startsWith('long') && existsSync(LONG_TXT) ? readFileSync(LONG_TXT, 'utf8').trim() : REF;
        return json(200, { text, language: 'en', duration: 6.6, model });
      }
      return json(404, { detail: 'Not Found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, model, close: () => { server.closeAllConnections(); server.close(); } };
}

// `node stub-server.mjs [key]` runs it by hand and prints the URL.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const s = await startStub({ key: process.argv[2] || '' });
  console.log(s.url);
}
