/**
 * EN-01 / EN-04 — the remote adapter against real black-hole and 5xx servers.
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub();
silenceLogger();
const RemoteAdapter = require('../app/stt/adapters/remote-adapter');
const { DEADLINES } = require('../app/stt/deadlines');

DEADLINES.REMOTE_QUERY_MS = 300; // real sockets, so shorten rather than fake the clock

const servers = [];
async function serve(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}/v1/audio/transcriptions`;
}
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

function adapterFor(url) {
  const a = new RemoteAdapter();
  a.endpointUrl = url; a.isConfigured = true; a.retryBaseDelayMs = 10;
  return a;
}
/** Fails the test, rather than hanging it, if the call is unbounded. */
function within(promise, ms = 3000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('UNBOUNDED')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

describe('EN-01 — retry sends a complete body again', () => {
  test('503 then 200 resolves, and both attempts deliver every byte', async () => {
    const seen = [];
    const url = await serve((req, res) => {
      let n = 0;
      req.on('data', (c) => { n += c.length; });
      req.on('end', () => {
        seen.push({ received: n, declared: Number(req.headers['content-length']) });
        if (seen.length === 1) { res.writeHead(503); return res.end('busy'); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'hello' }));
      });
    });
    const file = path.join(os.tmpdir(), `mvp-retry-${process.pid}.webm`);
    fs.writeFileSync(file, Buffer.alloc(50000, 1));
    try {
      const result = await within(adapterFor(url).transcribe(file));
      assert.strictEqual(result.text, 'hello');
      assert.strictEqual(seen.length, 2);
      for (const s of seen) assert.strictEqual(s.received, s.declared);
      assert.ok(seen[1].received > 50000);
    } finally { fs.rmSync(file, { force: true }); }
  });
});

describe('EN-04 — every remote query is bounded', () => {
  const blackHole = () => {};
  const headersThenStall = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"data":[');
  };

  for (const [name, handler] of [['black hole', blackHole], ['headers then stall', headersThenStall]]) {
    test(`listModels, ${name}`, async () => {
      assert.deepStrictEqual(await within(adapterFor(await serve(handler)).listModels()), []);
    });
    test(`getHealth first request, ${name}`, async () => {
      const health = await within(adapterFor(await serve(handler)).getHealth());
      assert.strictEqual(health.state, 'unavailable');
      assert.strictEqual(health.error, 'Connection timeout');
    });
    test(`isAvailable, ${name}`, async () => {
      const result = await within(adapterFor(await serve(handler)).isAvailable());
      // Headers that arrived are an answer; no headers is "could not reach".
      assert.strictEqual(result.available, name === 'headers then stall');
    });
  }

  test('getHealth: a stalled second (models) request does not hang a healthy answer', async () => {
    const url = await serve((req, res) => {
      if (req.url === '/health') { res.writeHead(200); return res.end('{"status":"ok"}'); }
      return headersThenStall(req, res);
    });
    const health = await within(adapterFor(url).getHealth());
    assert.strictEqual(health.state, 'loaded');
    assert.strictEqual(health.extra.modelCount, 0);
  });
});
