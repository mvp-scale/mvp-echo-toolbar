/**
 * The installer's fault-injection suite (plan section 6, P2 exit criterion):
 * cancel, disk full, sha mismatch, offline, kill mid-download, remove the active
 * model, single-flight. The real downloader runs against a fake fetch, so the
 * .part and rename behaviour under test is the shipped behaviour.
 *
 * Fixture rows only: no real model id or store file name appears here.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createInstaller, CODES, PREFLIGHT_FLAT_BYTES } = require('../app/main/model-installer');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-inst-'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const BODIES = {
  'enc.onnx': Buffer.alloc(3000, 1),
  'dec.onnx': Buffer.alloc(500, 2),
  'vocab.txt': Buffer.alloc(40, 3),
};

const gpuRow = (over = {}) => ({
  id: 'webgpu-fx', engine: 'webgpu', loader: 'fx', status: 'ready', storeKey: 'fx', version: '1',
  mirror: { base: 'http://mirror.test/fx' },
  variants: {
    fp16: {
      files: [
        { name: 'enc.onnx', key: 'encoderUrl', bytes: BODIES['enc.onnx'].length, sha256: sha(BODIES['enc.onnx']) },
        { name: 'dec.onnx', key: 'decoderUrl', bytes: BODIES['dec.onnx'].length, sha256: sha(BODIES['dec.onnx']) },
        { name: 'vocab.txt', key: 'tokenizerUrl', bytes: BODIES['vocab.txt'].length, sha256: sha(BODIES['vocab.txt']) },
      ],
    },
  },
  ...over,
});

const cpuRow = () => ({
  id: 'local-fx', engine: 'local', loader: 'fx', status: 'experimental', storeKey: 'fxcpu', version: '1',
  mirror: { base: 'http://mirror.test/fxcpu' },
  variants: { int8: { files: [
    { name: 'enc.onnx', arg: '--encoder', bytes: BODIES['enc.onnx'].length, sha256: null },
    { name: 'vocab.txt', arg: '--tokens', bytes: BODIES['vocab.txt'].length, sha256: null },
  ] } },
});

const otherGpuRow = () => ({
  ...gpuRow(), id: 'webgpu-fy', storeKey: 'fy', mirror: { base: 'http://mirror.test/fy' },
});

function fakeInstalls() {
  const recs = {};
  return {
    recs,
    get: (k) => recs[k] || null,
    set: (k, v) => { recs[k] = v; },
    remove: (k) => { delete recs[k]; },
    all: () => ({ ...recs }),
  };
}

/** A fake mirror. `behaviour(url, init)` may throw/hang to inject faults; `log` records GETs. */
function fakeMirror({ behaviour = () => null } = {}) {
  const gets = [];
  const heads = [];
  const fetchImpl = async (url, init = {}) => {
    const name = url.split('/').pop();
    const body = BODIES[name];
    if (init.method === 'HEAD') {
      heads.push(url);
      return { ok: true, status: 200, headers: new Map([['content-length', String(body.length)]]) };
    }
    gets.push(url);
    const injected = await behaviour(url, init);
    if (injected) return injected;
    return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) };
  };
  return { fetchImpl, gets, heads };
}

/** statfs reporting `freeBytes` free. */
const statfsWith = (freeBytes) => () => ({ bsize: 1, bavail: freeBytes });
const roomy = statfsWith(10 * 1024 ** 3);

function setup({ rows = [gpuRow(), cpuRow(), otherGpuRow()], mirror = fakeMirror(), ...over } = {}) {
  const root = tmp();
  const installs = fakeInstalls();
  const events = [];
  const changes = [];
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  const installer = createInstaller({
    root, installs, registry: { get: (id) => byId[id] || null },
    fetchImpl: mirror.fetchImpl, statfs: roomy, sleep: async () => {}, retryDelayMs: 0,
    onProgress: (e) => events.push(e), onChanged: (e) => changes.push(e),
    ...over,
  });
  return { root, installs, installer, events, changes, mirror };
}

const exists = (root, name) => fs.existsSync(path.join(root, ...name.split('/')));
const parts = (root) => fs.readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith('.part'));

describe('install: the happy path', () => {
  test('GPU files land under <storeKey>__<upstream> and a record is written after all of them', async () => {
    const { root, installs, installer } = setup();
    const res = await installer.install('webgpu-fx', 'fp16');

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.state, 'installed');
    for (const n of Object.keys(BODIES)) assert.ok(exists(root, `fx__${n}`), n);
    const rec = installs.recs['webgpu-fx/fp16'];
    assert.deepStrictEqual(rec.files.map((f) => f.store), ['fx__enc.onnx', 'fx__dec.onnx', 'fx__vocab.txt']);
    assert.strictEqual(rec.files[0].sha256, sha(BODIES['enc.onnx']));
    assert.strictEqual(rec.adopted, false);
    assert.ok(rec.installedAt && rec.verifiedAt);
    assert.deepStrictEqual(parts(root), []);
  });

  test('CPU models install into cpu/<storeKey>/ with upstream names', async () => {
    const { root, installs, installer } = setup();
    const res = await installer.install('local-fx', 'int8');

    assert.strictEqual(res.success, true);
    assert.ok(exists(root, 'cpu/fxcpu/enc.onnx'));
    assert.ok(exists(root, 'cpu/fxcpu/vocab.txt'));
    assert.deepStrictEqual(installs.recs['local-fx/int8'].files.map((f) => f.store),
      ['cpu/fxcpu/enc.onnx', 'cpu/fxcpu/vocab.txt']);
  });

  test('progress is cumulative across files, uses the {modelId, variant, file, loaded, total, pct} shape and ends at 100', async () => {
    const { installer, events } = setup();
    await installer.install('webgpu-fx', 'fp16');

    assert.ok(events.length >= 1);
    for (const e of events) {
      assert.deepStrictEqual(Object.keys(e).sort(), ['file', 'loaded', 'modelId', 'pct', 'total', 'variant']);
      assert.strictEqual(e.modelId, 'webgpu-fx');
    }
    const last = events.at(-1);
    assert.strictEqual(last.pct, 100);
    assert.strictEqual(last.loaded, last.total);
    for (let i = 1; i < events.length; i++) assert.ok(events[i].loaded >= events[i - 1].loaded);
  });

  test('files already at the right size are skipped, with no request for them', async () => {
    const { root, installer, mirror } = setup();
    fs.writeFileSync(path.join(root, 'fx__enc.onnx'), BODIES['enc.onnx']);
    const res = await installer.install('webgpu-fx', 'fp16');

    assert.strictEqual(res.success, true);
    assert.ok(!mirror.gets.some((u) => u.endsWith('/enc.onnx')), 'the finished file was fetched again');
    assert.strictEqual(mirror.gets.length, 2);
  });

  test('a damaged (wrong-size) file is the only one repaired', async () => {
    const { root, installer, mirror } = setup();
    await installer.install('webgpu-fx', 'fp16');
    mirror.gets.length = 0;
    fs.writeFileSync(path.join(root, 'fx__dec.onnx'), Buffer.alloc(7));

    await installer.install('webgpu-fx', 'fp16');
    assert.deepStrictEqual(mirror.gets, ['http://mirror.test/fx/dec.onnx']);
    assert.strictEqual(fs.statSync(path.join(root, 'fx__dec.onnx')).size, BODIES['dec.onnx'].length);
  });

  test('not-installable rows are refused by name: unavailable, retired, bundled, remote, unknown', async () => {
    const rows = [
      gpuRow(),
      gpuRow({ id: 'webgpu-un', status: 'unavailable', statusReason: 'needs a runtime we lack' }),
      gpuRow({ id: 'webgpu-old', status: 'retired' }),
      gpuRow({ id: 'local-bundled', bundled: true }),
      gpuRow({ id: 'remote-server', engine: 'remote' }),
    ];
    const { installer } = setup({ rows });
    const un = await installer.install('webgpu-un', 'fp16');
    assert.strictEqual(un.code, CODES.NOT_INSTALLABLE);
    assert.match(un.error, /needs a runtime we lack/);
    assert.strictEqual((await installer.install('webgpu-old', 'fp16')).code, CODES.NOT_INSTALLABLE);
    assert.strictEqual((await installer.install('local-bundled', 'fp16')).code, CODES.BUNDLED);
    assert.strictEqual((await installer.install('remote-server', 'fp16')).code, CODES.NOT_INSTALLABLE);
    assert.strictEqual((await installer.install('nope', 'fp16')).code, CODES.UNKNOWN_MODEL);
    assert.strictEqual((await installer.install('webgpu-fx', 'int4')).code, CODES.UNKNOWN_VARIANT);
  });
});

describe('preflight: disk space', () => {
  test('refuses before any request, naming needed and free bytes', async () => {
    const missing = Object.values(BODIES).reduce((n, b) => n + b.length, 0);
    const needed = missing + Math.ceil(missing * 0.1) + PREFLIGHT_FLAT_BYTES;
    const free = needed - 1;
    const { installer, mirror, installs, root } = setup({ statfs: statfsWith(free) });

    const res = await installer.install('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.DISK_SPACE);
    assert.ok(res.error.includes(String(needed)), `needed ${needed} not named in: ${res.error}`);
    assert.ok(res.error.includes(String(free)), `free ${free} not named in: ${res.error}`);
    assert.strictEqual(res.neededBytes, needed);
    assert.strictEqual(res.freeBytes, free);
    assert.strictEqual(mirror.heads.length + mirror.gets.length, 0);
    assert.deepStrictEqual(installs.recs, {});
    assert.deepStrictEqual(fs.readdirSync(root), []);
  });

  test('only the MISSING bytes count: a nearly-complete model fits in little space', async () => {
    const { root, installer } = setup({ statfs: statfsWith(PREFLIGHT_FLAT_BYTES + 100) });
    fs.writeFileSync(path.join(root, 'fx__enc.onnx'), BODIES['enc.onnx']);
    fs.writeFileSync(path.join(root, 'fx__dec.onnx'), BODIES['dec.onnx']);
    // missing = 40 B -> needs 40 + 4 + 200 MB: fits.
    assert.strictEqual((await installer.install('webgpu-fx', 'fp16')).success, true);
  });

  test('a statfs that throws does not block the install', async () => {
    const { installer } = setup({ statfs: () => { throw new Error('EPERM'); } });
    assert.strictEqual((await installer.install('webgpu-fx', 'fp16')).success, true);
  });

  test('an ENOSPC from the write itself is DISK_FULL and is not retried', async () => {
    let calls = 0;
    const download = async () => { calls++; const e = new Error('no space left on device'); e.code = 'ENOSPC'; throw e; };
    const { installer } = setup({ download });
    const res = await installer.install('webgpu-fx', 'fp16');
    assert.strictEqual(res.code, CODES.DISK_FULL);
    assert.strictEqual(calls, 1);
  });
});

describe('sha256 mismatch', () => {
  test('a corrupt file is never renamed into place, never retried, and no record is written', async () => {
    const mirror = fakeMirror({
      behaviour: (url) => (url.endsWith('/dec.onnx')
        ? { ok: true, status: 200, arrayBuffer: async () => Buffer.alloc(BODIES['dec.onnx'].length, 9).buffer }
        : null),
    });
    const { root, installer, installs } = setup({ mirror });

    const res = await installer.install('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.SHA_MISMATCH);
    assert.match(res.error, /sha256 mismatch/);
    assert.strictEqual(res.file, 'fx__dec.onnx');
    assert.strictEqual(mirror.gets.filter((u) => u.endsWith('/dec.onnx')).length, 1, 'a mismatch must not auto-retry');
    assert.ok(!exists(root, 'fx__dec.onnx'));
    assert.deepStrictEqual(parts(root), []);
    assert.ok(exists(root, 'fx__enc.onnx'), 'the finished file was lost');
    assert.deepStrictEqual(installs.recs, {});
    assert.strictEqual(res.state, 'partial');
  });

  test('a null sha256 in the row means nothing to check', async () => {
    const { installer } = setup();
    assert.strictEqual((await installer.install('local-fx', 'int8')).success, true);
  });
});

describe('offline and transport errors', () => {
  test('offline from the first byte: failed, nothing on disk, no record', async () => {
    const mirror = fakeMirror({ behaviour: () => { throw new TypeError('fetch failed'); } });
    const { root, installer, installs } = setup({ mirror });
    const res = await installer.install('webgpu-fx', 'fp16');

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.TRANSPORT);
    assert.strictEqual(res.state, 'failed');
    assert.deepStrictEqual(fs.readdirSync(root), []);
    assert.deepStrictEqual(installs.recs, {});
    assert.strictEqual(installer.stateOf('webgpu-fx', 'fp16').state, 'failed');
  });

  test('exactly ONE automatic retry per file, then failed; earlier files are kept', async () => {
    const mirror = fakeMirror({
      behaviour: (url) => { if (url.endsWith('/dec.onnx')) throw new TypeError('fetch failed'); return null; },
    });
    const { root, installer, installs } = setup({ mirror });
    const res = await installer.install('webgpu-fx', 'fp16');

    assert.strictEqual(mirror.gets.filter((u) => u.endsWith('/dec.onnx')).length, 2, '1 try + 1 retry');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.state, 'partial');
    assert.strictEqual(res.completed, 1);
    assert.strictEqual(res.file, 'fx__dec.onnx');
    assert.ok(exists(root, 'fx__enc.onnx'), 'a finished file must survive a partial failure');
    assert.deepStrictEqual(parts(root), []);
    assert.deepStrictEqual(installs.recs, {});
  });

  test('a flaky file that works on the retry succeeds', async () => {
    let n = 0;
    const mirror = fakeMirror({
      behaviour: (url) => { if (url.endsWith('/vocab.txt') && n++ === 0) throw new TypeError('fetch failed'); return null; },
    });
    const { installer, installs } = setup({ mirror });
    const res = await installer.install('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, true);
    assert.ok(installs.recs['webgpu-fx/fp16']);
  });

  test('a failed install never touches an existing record or its files', async () => {
    const { root, installer, installs } = setup();
    await installer.install('webgpu-fx', 'fp16');
    const before = JSON.stringify(installs.recs);
    const sizes = fs.readdirSync(root).map((f) => fs.statSync(path.join(root, f)).size);

    // Damage one file so a repair is attempted, with the network down.
    fs.writeFileSync(path.join(root, 'fx__dec.onnx'), Buffer.alloc(3));
    const offline = createInstaller({
      root, installs, registry: { get: (id) => ({ 'webgpu-fx': gpuRow() })[id] || null },
      fetchImpl: async () => { throw new TypeError('fetch failed'); }, statfs: roomy, sleep: async () => {},
    });
    const res = await offline.install('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, false);
    assert.strictEqual(JSON.stringify(installs.recs), before);
    assert.ok(exists(root, 'fx__enc.onnx') && exists(root, 'fx__vocab.txt'));
    assert.ok(sizes.length === 3);
  });
});

describe('cancel', () => {
  /** A mirror whose GET for `name` hangs until its request signal aborts. */
  function hangingMirror(name, started) {
    return fakeMirror({
      behaviour: (url, init) => (url.endsWith(`/${name}`)
        ? new Promise((_, reject) => {
          started?.();
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        })
        : null),
    });
  }

  test('cancel mid-download removes the .part, keeps finished files, writes no record', async () => {
    let started;
    const hit = new Promise((r) => { started = r; });
    const mirror = hangingMirror('dec.onnx', started);
    const { root, installer, installs } = setup({ mirror });

    const p = installer.install('webgpu-fx', 'fp16');
    await hit;
    assert.deepStrictEqual(installer.cancel('webgpu-fx', 'fp16'), { success: true, state: 'cancelling' });
    const res = await p;

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.cancelled, true);
    assert.strictEqual(res.state, 'cancelled');
    assert.ok(exists(root, 'fx__enc.onnx'), 'the finished file was deleted by a cancel');
    assert.ok(!exists(root, 'fx__dec.onnx'));
    assert.deepStrictEqual(parts(root), []);
    assert.deepStrictEqual(installs.recs, {});
    assert.strictEqual(mirror.gets.filter((u) => u.endsWith('/dec.onnx')).length, 1, 'a cancel must not retry');
  });

  test('cancel does not stop the next queued install', async () => {
    let started;
    const hit = new Promise((r) => { started = r; });
    const { installer, installs } = setup({ mirror: hangingMirror('dec.onnx', started) });

    const first = installer.install('webgpu-fx', 'fp16');
    const second = installer.install('local-fx', 'int8');
    await hit;
    installer.cancel('webgpu-fx', 'fp16');
    assert.strictEqual((await first).cancelled, true);
    assert.strictEqual((await second).success, true);
    assert.ok(installs.recs['local-fx/int8']);
  });

  test('a queued install can be cancelled before it starts', async () => {
    let started;
    const hit = new Promise((r) => { started = r; });
    const mirror = hangingMirror('dec.onnx', started);
    const { installer, changes } = setup({ mirror });

    const first = installer.install('webgpu-fx', 'fp16');
    const second = installer.install('local-fx', 'int8');
    assert.strictEqual(installer.stateOf('local-fx', 'int8').state, 'queued');
    assert.ok(changes.some((c) => c.modelId === 'local-fx' && c.state === 'queued'));
    await hit;
    assert.deepStrictEqual(installer.cancel('local-fx', 'int8'), { success: true, state: 'cancelled' });
    assert.strictEqual((await second).cancelled, true);
    assert.deepStrictEqual(installer.snapshot().queued, []);
    installer.cancel('webgpu-fx', 'fp16');
    await first;
    assert.ok(!mirror.gets.some((u) => u.includes('fxcpu')), 'a cancelled queued install must never fetch');
  });

  test('cancelling something that is not installing says so', () => {
    const { installer } = setup();
    assert.strictEqual(installer.cancel('webgpu-fx', 'fp16').success, false);
  });
});

describe('kill mid-download', () => {
  test('completed files survive, a stray .part is replaced, and the next run fetches only the rest', async () => {
    // Run 1 dies after the first file: simulated by a download that finishes one file then never returns,
    // as a killed process would. Nothing after it runs, so nothing cleans up.
    const root = tmp();
    const installs = fakeInstalls();
    const registry = { get: (id) => ({ 'webgpu-fx': gpuRow() })[id] || null };
    const real = require('../app/main/model-downloader').downloadFile;
    let n = 0;
    const dying = createInstaller({
      root, installs, registry, fetchImpl: fakeMirror().fetchImpl, statfs: roomy, sleep: async () => {},
      download: async (url, dest, opts) => {
        if (n++ === 0) return real(url, dest, opts);
        fs.writeFileSync(`${dest}.part`, Buffer.alloc(10)); // died mid-write
        return new Promise(() => {});
      },
    });
    dying.install('webgpu-fx', 'fp16'); // never settles, like a dead process

    await new Promise((r) => setTimeout(r, 50));
    assert.ok(exists(root, 'fx__enc.onnx'));
    assert.strictEqual(parts(root).length, 1);
    assert.deepStrictEqual(installs.recs, {});

    // Relaunch: a fresh installer over the same directory.
    const mirror = fakeMirror();
    const second = createInstaller({
      root, installs, registry, fetchImpl: mirror.fetchImpl, statfs: roomy, sleep: async () => {},
    });
    const res = await second.install('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, true);
    assert.ok(!mirror.gets.some((u) => u.endsWith('/enc.onnx')), 'the finished file was downloaded again');
    assert.deepStrictEqual(parts(root), []);
    assert.ok(installs.recs['webgpu-fx/fp16']);
  });
});

describe('single-flight and the queue', () => {
  test('two requests for the same model/variant share one download and one result', async () => {
    const { installer, mirror } = setup();
    const [a, b] = await Promise.all([installer.install('webgpu-fx', 'fp16'), installer.install('webgpu-fx', 'fp16')]);

    assert.strictEqual(a, b);
    assert.strictEqual(mirror.gets.length, 3, 'each file fetched once');
  });

  test('only one install is ever active; the rest are queued in order', async () => {
    let concurrent = 0;
    let peak = 0;
    const mirror = fakeMirror({
      behaviour: async () => { concurrent++; peak = Math.max(peak, concurrent); await new Promise((r) => setTimeout(r, 5)); concurrent--; return null; },
    });
    const { installer, changes } = setup({ mirror });

    const all = [
      installer.install('webgpu-fx', 'fp16'),
      installer.install('local-fx', 'int8'),
      installer.install('webgpu-fy', 'fp16'),
    ];
    assert.deepStrictEqual(installer.snapshot().active, { modelId: 'webgpu-fx', variant: 'fp16' });
    assert.deepStrictEqual(installer.snapshot().queued.map((q) => q.modelId), ['local-fx', 'webgpu-fy']);
    const results = await Promise.all(all);

    assert.ok(results.every((r) => r.success));
    assert.strictEqual(peak, 1);
    const order = changes.filter((c) => c.state === 'installing').map((c) => c.modelId);
    assert.deepStrictEqual(order, ['webgpu-fx', 'local-fx', 'webgpu-fy']);
  });

  test('a failed install does not wedge the queue', async () => {
    const mirror = fakeMirror({
      behaviour: (url) => { if (url.includes('/fx/')) throw new TypeError('fetch failed'); return null; },
    });
    const { installer } = setup({ mirror });
    const [a, b] = await Promise.all([installer.install('webgpu-fx', 'fp16'), installer.install('local-fx', 'int8')]);
    assert.strictEqual(a.success, false);
    assert.strictEqual(b.success, true);
  });
});

describe('remove', () => {
  test('refused for the selected model; files and record stay', async () => {
    const { root, installer, installs } = setup({ isSelected: (id) => id === 'webgpu-fx' });
    await installer.install('webgpu-fx', 'fp16');

    const res = await installer.remove('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.SELECTED);
    assert.match(res.error, /switch/i);
    assert.ok(exists(root, 'fx__enc.onnx'));
    assert.ok(installs.recs['webgpu-fx/fp16']);
  });

  test('refused for a bundled model', async () => {
    const { installer } = setup({ rows: [gpuRow({ id: 'local-bundled', bundled: true })] });
    assert.strictEqual((await installer.remove('local-bundled', 'fp16')).code, CODES.BUNDLED);
  });

  test('refused while that model is installing (the active one), files untouched', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let started;
    const hit = new Promise((r) => { started = r; });
    const mirror = fakeMirror({ behaviour: async (url) => { if (url.endsWith('/dec.onnx')) { started(); await gate; } return null; } });
    const { root, installer } = setup({ mirror });

    const p = installer.install('webgpu-fx', 'fp16');
    await hit;
    const res = await installer.remove('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.BUSY);
    assert.ok(exists(root, 'fx__enc.onnx'));
    release();
    assert.strictEqual((await p).success, true);
  });

  test('deletes the files and the record and reports bytes freed', async () => {
    const { root, installer, installs, changes } = setup();
    await installer.install('webgpu-fx', 'fp16');

    const res = await installer.remove('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.freedBytes, Object.values(BODIES).reduce((n, b) => n + b.length, 0));
    assert.deepStrictEqual(fs.readdirSync(root), []);
    assert.deepStrictEqual(installs.recs, {});
    assert.ok(changes.some((c) => c.state === 'removed'));
  });

  test('deletes only files no OTHER record lists', async () => {
    const { root, installer, installs } = setup();
    await installer.install('webgpu-fx', 'fp16');
    // A second record (another model) claims one of the first model's files.
    installs.recs['webgpu-fy/fp16'] = { files: [{ store: 'fx__vocab.txt', bytes: 40, sha256: null }] };

    const res = await installer.remove('webgpu-fx', 'fp16');
    assert.deepStrictEqual(res.removed.sort(), ['fx__dec.onnx', 'fx__enc.onnx']);
    assert.ok(exists(root, 'fx__vocab.txt'), 'a file another record lists was deleted');
    assert.ok(!installs.recs['webgpu-fx/fp16']);
    assert.ok(installs.recs['webgpu-fy/fp16']);
  });

  test('removes a partly downloaded model (no record), and a CPU model takes its folder with it', async () => {
    const { root, installer } = setup();
    fs.mkdirSync(path.join(root, 'cpu', 'fxcpu'), { recursive: true });
    fs.writeFileSync(path.join(root, 'cpu', 'fxcpu', 'enc.onnx'), BODIES['enc.onnx']);
    const res = await installer.remove('local-fx', 'int8');
    assert.strictEqual(res.success, true);
    assert.ok(!exists(root, 'cpu/fxcpu'));
  });
});

describe('verify', () => {
  test('a clean model verifies and stamps verifiedAt', async () => {
    const { installer, installs } = setup();
    await installer.install('webgpu-fx', 'fp16');
    installs.recs['webgpu-fx/fp16'].verifiedAt = null;

    const res = await installer.verify('webgpu-fx', 'fp16');
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.files.map((f) => f.status), ['ok', 'ok', 'ok']);
    assert.ok(installs.recs['webgpu-fx/fp16'].verifiedAt);
  });

  test('a same-size file with different bytes is a mismatch; nothing is deleted', async () => {
    const { root, installer } = setup();
    await installer.install('webgpu-fx', 'fp16');
    fs.writeFileSync(path.join(root, 'fx__dec.onnx'), Buffer.alloc(BODIES['dec.onnx'].length, 7));

    const res = await installer.verify('webgpu-fx', 'fp16');
    assert.strictEqual(res.ok, false);
    assert.deepStrictEqual(res.damaged, ['fx__dec.onnx']);
    assert.ok(exists(root, 'fx__dec.onnx'));
  });

  test('missing and short files are reported', async () => {
    const { root, installer } = setup();
    await installer.install('webgpu-fx', 'fp16');
    fs.rmSync(path.join(root, 'fx__enc.onnx'));
    fs.writeFileSync(path.join(root, 'fx__vocab.txt'), Buffer.alloc(1));

    const res = await installer.verify('webgpu-fx', 'fp16');
    assert.deepStrictEqual(res.files.map((f) => f.status), ['missing', 'ok', 'size']);
  });

  test('a variant with no record cannot be verified', async () => {
    const { installer } = setup();
    assert.strictEqual((await installer.verify('webgpu-fx', 'fp16')).code, CODES.NOT_INSTALLED);
  });
});

describe('pruneAfterLoad', () => {
  const twoVariants = () => {
    const f = (name, bytes) => ({ name, bytes, sha256: null, key: 'encoderUrl' });
    return gpuRow({
      variants: {
        fp16: { files: [f('enc16.onnx', 3000), { name: 'vocab.txt', key: 'tokenizerUrl', bytes: 40, sha256: null }] },
        int8: { files: [f('enc8.onnx', 2000), { name: 'vocab.txt', key: 'tokenizerUrl', bytes: 40, sha256: null }] },
      },
    });
  };

  test('drops only this model\'s other variant and its record; never fp16 and never a shared file', async () => {
    const { root, installer, installs } = setup({ rows: [twoVariants()] });
    for (const [n, size] of [['fx__enc16.onnx', 3000], ['fx__enc8.onnx', 2000], ['fx__vocab.txt', 40]]) {
      fs.writeFileSync(path.join(root, n), Buffer.alloc(size));
    }
    installs.recs['webgpu-fx/fp16'] = { files: [{ store: 'fx__enc16.onnx', bytes: 3000 }, { store: 'fx__vocab.txt', bytes: 40 }] };
    installs.recs['webgpu-fx/int8'] = { files: [{ store: 'fx__enc8.onnx', bytes: 2000 }, { store: 'fx__vocab.txt', bytes: 40 }] };
    fs.writeFileSync(path.join(root, 'unrelated.bin'), 'x');

    // int8 loaded: fp16 is kept (never deleted), nothing to prune.
    assert.deepStrictEqual((await installer.pruneAfterLoad('webgpu-fx', 'int8')).removed, []);
    // fp16 loaded: int8's own encoder goes, the shared vocab stays, the int8 record goes.
    const res = await installer.pruneAfterLoad('webgpu-fx', 'fp16');
    assert.deepStrictEqual(res.removed, ['fx__enc8.onnx']);
    assert.ok(exists(root, 'fx__vocab.txt') && exists(root, 'fx__enc16.onnx') && exists(root, 'unrelated.bin'));
    assert.ok(!installs.recs['webgpu-fx/int8']);
    assert.ok(installs.recs['webgpu-fx/fp16']);
  });

  test('does nothing while an install is running', async () => {
    let started; const hit = new Promise((r) => { started = r; });
    let release; const gate = new Promise((r) => { release = r; });
    const mirror = fakeMirror({ behaviour: async () => { started(); await gate; return null; } });
    const { installer } = setup({ mirror });
    const p = installer.install('webgpu-fx', 'fp16');
    await hit;
    assert.deepStrictEqual((await installer.pruneAfterLoad('webgpu-fx', 'fp16')).removed, []);
    release();
    await p;
  });
});

describe('the record and the sha rule', () => {
  test('verifiedAt is only stamped when every file was hash-checked in this run', async () => {
    const { installer, installs } = setup();
    await installer.install('local-fx', 'int8'); // null sha256: nothing was checked
    assert.strictEqual(installs.recs['local-fx/int8'].verifiedAt, null);
  });

  test('a reinstall keeps lastUsedAt', async () => {
    const { installer, installs } = setup();
    await installer.install('webgpu-fx', 'fp16');
    installs.recs['webgpu-fx/fp16'].lastUsedAt = '2026-12-01T00:00:00.000Z';
    await installer.install('webgpu-fx', 'fp16');
    assert.strictEqual(installs.recs['webgpu-fx/fp16'].lastUsedAt, '2026-12-01T00:00:00.000Z');
  });
});

describe('installsFor: the real installed.json', () => {
  test('install, remove and prune round-trip through model-installs.js', async () => {
    const { installsFor } = require('../app/main/model-installer');
    const root = tmp();
    const real = installsFor(root);
    const installer = createInstaller({
      root, installs: real, registry: { get: (id) => ({ 'webgpu-fx': gpuRow() })[id] || null },
      fetchImpl: fakeMirror().fetchImpl, statfs: roomy, sleep: async () => {},
    });

    assert.strictEqual((await installer.install('webgpu-fx', 'fp16')).success, true);
    assert.ok(fs.existsSync(path.join(root, 'installed.json')));
    assert.strictEqual(real.get('webgpu-fx/fp16').files.length, 3);
    assert.deepStrictEqual(Object.keys(real.all()), ['webgpu-fx/fp16']);
    assert.strictEqual((await installer.remove('webgpu-fx', 'fp16')).success, true);
    assert.deepStrictEqual(real.all(), {});
  });

  test('a record that cannot be written fails the install and keeps the files', async () => {
    const root = tmp();
    const installs = { get: () => null, set: () => { throw new Error('installed.json locked'); }, remove() {}, all: () => ({}) };
    const installer = createInstaller({
      root, installs, registry: { get: (id) => ({ 'webgpu-fx': gpuRow() })[id] || null },
      fetchImpl: fakeMirror().fetchImpl, statfs: roomy, sleep: async () => {},
    });
    const res = await installer.install('webgpu-fx', 'fp16');
    assert.strictEqual(res.success, false);
    assert.match(res.error, /locked/);
    assert.ok(exists(root, 'fx__enc.onnx'));
  });
});
