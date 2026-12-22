/** EN-08 (one transcription URL) and UX-10 (endpoint validation), real sockets. */
const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub();
silenceLogger();
const logged = [];
require.cache[require.resolve('../app/main/logger.js')].exports.log = (...a) => logged.push(
  a.map((p) => (p instanceof Error ? `${p.message}\n${p.stack}` : String(p))).join(' '),
);
const { EngineManager } = require('../app/stt/engine-manager');

const seen = [];
let reply = (res, req) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(req.method === 'GET' ? '{"data":[]}' : '{"text":"hi"}');
};
const server = http.createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  req.resume();
  req.on('end', () => reply(res, req));
});
const ready = new Promise((r) => server.listen(0, '127.0.0.1', r));
const audio = path.join(os.tmpdir(), `mvp-ih-endpoint-${process.pid}.webm`);
fs.writeFileSync(audio, Buffer.alloc(100, 1));
after(() => { server.closeAllConnections(); server.close(); fs.rmSync(audio, { force: true }); });

async function hit(typedSuffix) {
  await ready;
  const typed = `http://127.0.0.1:${server.address().port}${typedSuffix}`;
  const mgr = new EngineManager();
  mgr.configureEndpoint({ endpointUrl: typed, apiKey: '' });
  seen.length = 0;
  await mgr.remoteAdapter.isAvailable();
  await mgr.remoteAdapter.transcribe(audio);
  return { mgr, typed };
}

describe('EN-08 — the URL that tests OK is the URL that transcribes', () => {
  for (const suffix of ['', '/', '/v1', '/v1/', '/v1/audio/transcriptions', '/v1/audio/transcriptions/']) {
    test(`typed "${suffix}"`, async () => {
      const { mgr, typed } = await hit(suffix);
      assert.deepStrictEqual(seen, ['GET /v1/models', 'POST /v1/audio/transcriptions']);
      assert.strictEqual(mgr.getCloudConfig().endpointUrl, typed, 'the field shows what was typed');
    });
  }

  test('just the address and port is enough: http is found, and the field keeps what was typed', async () => {
    await ready;
    const typed = `127.0.0.1:${server.address().port}`;
    const mgr = new EngineManager();
    assert.strictEqual(mgr.configureEndpoint({ endpointUrl: typed, apiKey: '' }).success, true);
    seen.length = 0;
    assert.strictEqual((await mgr.remoteAdapter.isAvailable()).available, true);
    await mgr.remoteAdapter.transcribe(audio);
    assert.deepStrictEqual(seen, ['GET /v1/models', 'POST /v1/audio/transcriptions']);
    assert.strictEqual(mgr.getCloudConfig().endpointUrl, typed);
    const restarted = new EngineManager();   // the scheme that worked is remembered
    seen.length = 0;
    await restarted.remoteAdapter.transcribe(audio);
    assert.deepStrictEqual(seen, ['POST /v1/audio/transcriptions']);
  });

  test('https is tried first, so the key never goes in the clear to a server that has it', async () => {
    const net = require('net');
    const first = [];
    const tls = net.createServer((s) => { s.on('error', () => {}); s.once('data', (d) => { first.push(d[0]); s.destroy(); }); });
    await new Promise((r) => tls.listen(0, '127.0.0.1', r));
    const mgr = new EngineManager();
    mgr.configureEndpoint({ endpointUrl: `127.0.0.1:${tls.address().port}`, apiKey: 'k' });
    await mgr.remoteAdapter.isAvailable();
    tls.close();
    assert.strictEqual(first[0], 0x16, 'the first bytes are a TLS handshake');
  });

  test('an address that has answered over https is never asked over http again', async () => {
    const mgr = new EngineManager();
    mgr.configureEndpoint({ endpointUrl: '192.168.1.10:1', apiKey: 'k' });
    const a = mgr.remoteAdapter;
    const asked = [];
    let answers = [{ available: true, status: 200 }];
    a._probe = async (base) => { asked.push(base); return answers.shift(); };
    await a.isAvailable();
    answers = [{ available: false, status: null, wrongScheme: true, error: 'down' }, { available: true, status: 200 }];
    assert.strictEqual((await a.isAvailable()).available, false);
    assert.deepStrictEqual(asked, ['https://192.168.1.10:1', 'https://192.168.1.10:1']);
    assert.strictEqual(a.scheme, 'https');
  });

  test('a key that cannot be sent says so, and stays out of the log', async () => {
    const mgr = new EngineManager();
    mgr.configureEndpoint({ endpointUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'secret\u200bkey' });
    logged.length = 0;
    const res = await mgr.remoteAdapter.isAvailable();
    assert.match(res.error, /API key/);
    await assert.rejects(mgr.remoteAdapter.transcribe(audio), /API key/);
    assert.ok(!logged.join('\n').includes('secret'), logged.join('\n'));
  });

  test('a dropped https connection is not a reason to send the key over http', async () => {
    const mgr = new EngineManager();
    const net = require('net');
    let connections = 0;
    const flaky = net.createServer((s) => { connections++; s.on('error', () => {}); s.once('data', () => s.destroy()); });
    await new Promise((r) => flaky.listen(0, '127.0.0.1', r));
    mgr.configureEndpoint({ endpointUrl: `127.0.0.1:${flaky.address().port}`, apiKey: 'k' });
    await mgr.remoteAdapter.isAvailable();
    flaky.close();
    assert.strictEqual(connections, 1);
  });

  test('a 400 over http (an https server saying "wrong protocol") is not remembered', async () => {
    const mgr = new EngineManager();
    mgr.configureEndpoint({ endpointUrl: '192.168.1.11:1', apiKey: 'k' });
    const answers = [{ status: null, wrongScheme: true }, { status: 400, available: false }];
    mgr.remoteAdapter._probe = async () => answers.shift();
    await mgr.remoteAdapter.isAvailable();
    assert.strictEqual(mgr.remoteAdapter.scheme, null);
  });

  test('a custom full path is posted to exactly as typed', async () => {
    await hit('/api/whisper/transcribe');
    assert.strictEqual(seen[1], 'POST /api/whisper/transcribe');
  });
});

describe('UX-10 — validation', () => {
  const GOOD = 'http://host.example:8000/v1/audio/transcriptions';
  for (const bad of ['192.168.1.10', 'sk-pasted-key', 'host:99999', 'ftp://host/x', 'http://', 'not a url', 'http:/host']) {
    test(`"${bad}" is refused in plain words and the saved endpoint and key stay`, () => {
      const mgr = new EngineManager();
      mgr.configureEndpoint({ endpointUrl: GOOD, apiKey: 'k' });
      logged.length = 0;
      const res = mgr.configureEndpoint({ endpointUrl: bad, apiKey: 'other' });
      assert.strictEqual(res.success, false);
      assert.match(res.error, /192\.168\.1\.10:20300/);
      assert.strictEqual(mgr.remoteAdapter.endpointUrl, GOOD);
      assert.strictEqual(mgr.remoteAdapter.apiKey, 'k');
    });
  }

  test('clearing the field still works', () => {
    const mgr = new EngineManager();
    mgr.configureEndpoint({ endpointUrl: GOOD, apiKey: 'k' });
    assert.strictEqual(mgr.configureEndpoint({ endpointUrl: '  ', apiKey: '' }).success, true);
    assert.strictEqual(mgr.remoteAdapter.endpointUrl, null);
  });

  test('a connection failure is reported without library jargon', async () => {
    const mgr = new EngineManager();
    mgr.configureEndpoint({ endpointUrl: 'https://127.0.0.1:1/v1/audio/transcriptions' });
    mgr.configureEndpoint({ endpointUrl: `http://127.0.0.1:${server.address().port}` });
    const keep = reply;
    reply = (res) => res.destroy();
    try {
      const res = await mgr.remoteAdapter.isAvailable();
      assert.strictEqual(res.available, false);
      assert.ok(!/request to|reason:|socket hang up|ECONN/.test(res.error), res.error);
    } finally { reply = keep; }
  });

  test('Test Connection does not test the old URL after a refused save', async () => {
    const { saveAndTestEndpoint } = await import('../app/renderer/app/endpoint-save.ts');
    const calls = [];
    const probe = await saveAndTestEndpoint(async (ch) => {
      calls.push(ch);
      return { success: false, error: 'Enter a full address' };
    }, { endpointUrl: 'x', apiKey: '' });
    assert.deepStrictEqual(calls, ['cloud:configure']);
    assert.deepStrictEqual(probe, { ok: false, error: 'Enter a full address' });
  });
});

describe('EN-10 — a remote reply that is not JSON must not put its text in the log', () => {
  test('plain-text transcript with a 200', async () => {
    const keep = reply;
    reply = (res, req) => {
      if (req.method === 'GET') return keep(res, req);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('zebra quartz confidential');
    };
    try {
      logged.length = 0;
      await assert.rejects(hit(''), (e) => !e.message.includes('zebra'));
      assert.ok(!logged.join('\n').includes('zebra'), logged.join('\n'));
    } finally { reply = keep; }
  });
});

describe('EN-10 — the unused whisper-remote.js does not log text either', () => {
  // Source check: nothing requires this file, so there is no behaviour to drive.
  test('no console line interpolates transcript text', () => {
    const src = fs.readFileSync(path.join(__dirname, '../app/stt/whisper-remote.js'), 'utf8');
    assert.ok(!/console\.\w+\([^\n]*\$\{(seg\.text|trimmed|cleaned|lastNorm|lastPhrase)\}/.test(src));
  });
});
