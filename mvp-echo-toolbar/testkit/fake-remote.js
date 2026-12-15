/**
 * Fake remote server: a REAL loopback HTTP endpoint (the remote adapter speaks
 * node-fetch to it) with the routes the app uses:
 *   GET  /health                  GET /v1/models
 *   POST /v1/models/switch        POST /v1/audio/transcriptions
 *
 * Modes:  switch: 'ok' | 'unsupported' (404 {detail:'Not Found'}, which the app
 *         treats as fine) | 'refused' (404 {error:...}: the server rejects the model)
 *         down: true closes the listener (connection refused) until down: false.
 */
const http = require('http');
const { SENTINEL } = require('./fake-sherpa');

async function createFakeRemote({ models = ['srv-a'] } = {}) {
  const sockets = new Set();
  const state = { switchMode: 'ok', requests: [], port: 0, gate: null };

  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      state.requests.push(`${req.method} ${req.url}`);
      if (req.method === 'GET' && req.url === '/health') return json(res, 200, { status: 'ok', model: models[0] });
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        return json(res, 200, { object: 'list', data: models.map((id, i) => ({ id, object: 'model', label: id, active: i === 0 })) });
      }
      if (req.method === 'POST' && req.url === '/v1/models/switch') {
        const reply = () => {
          if (state.switchMode === 'unsupported') return json(res, 404, { detail: 'Not Found' });
          if (state.switchMode === 'refused') return json(res, 404, { error: 'unknown model' });
          return json(res, 200, { status: 'ok' });
        };
        if (state.gate) state.gate.then(reply); else reply();
        return undefined;
      }
      if (req.method === 'POST' && req.url.endsWith('/v1/audio/transcriptions')) {
        // A server that refused the model at switch time does not know it at transcription time either.
        if (state.switchMode === 'refused') return json(res, 404, { error: 'unknown model' });
        return json(res, 200, { text: `${SENTINEL} one two three`, language: 'en', duration: 1 });
      }
      return json(res, 404, { detail: 'Not Found' });
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  const listen = (port) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address().port); });
  });
  state.port = await listen(0);

  return {
    get url() { return `http://127.0.0.1:${state.port}`; },
    models,
    requests: state.requests,
    setSwitchMode(mode) { state.switchMode = mode; },
    /** Keep every /v1/models/switch answer pending until releaseSwitch(): a slow server. */
    holdSwitch() { state.gate = new Promise((resolve) => { state.release = resolve; }); },
    releaseSwitch() { if (state.release) state.release(); state.gate = null; },
    /** Close (connection refused) or reopen the listener on the same port. */
    async setDown(down) {
      if (down && server.listening) {
        for (const s of sockets) s.destroy();
        await new Promise((r) => server.close(() => r()));
      } else if (!down && !server.listening) {
        await listen(state.port);
      }
    },
    async close() {
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise((r) => server.close(() => r()));
    },
  };
}

module.exports = { createFakeRemote };
