/**
 * W3 — the `cactus` loader: argument contract, runner lookup, result parsing,
 * structured failures, and a real run of the bundled Windows runner under Wine
 * when this box has Wine, the exe and the model cache (skipped otherwise; the
 * full proof is `npm run wine-check -- --row local-whistle`).
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub();
silenceLogger();

const cactus = require('../app/stt/adapters/loaders/cactus');
const { getLoader } = require('../app/stt/adapters/loaders');
const registry = require('../app/stt/model-registry');

const FILES = [{ arg: '--model', path: '/m/whistle.cact' }];

/** A fake child: emits what the script says, then closes. */
function fakeSpawn({ stdout = '', stderr = '', code = 0, signal = null, hang = false, throws = null, record = [] } = {}) {
  return (exe, args, opts) => {
    record.push({ exe, args, opts });
    if (throws) throw new Error(throws);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 4242;
    child.kill = () => { child.killed = true; if (hang) setImmediate(() => child.emit('close', null, 'SIGTERM')); };
    setImmediate(() => {
      if (hang) return;
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      setImmediate(() => { child.emit('exit', code, signal); child.emit('close', code, signal); });
    });
    return child;
  };
}

const OK_LINE = '{"text":"after early nightfall","language":"en","ttft_ms":1099.3,"decode_tps":37.1}\n';
const ctx = (over = {}) => ({ row: { id: 'local-whistle' }, files: FILES, cactusPath: '/bin/cactus.exe', ...over });

describe('cactus loader: shape', () => {
  test('is registered, a real runtime, requires the model flag', () => {
    assert.strictEqual(getLoader('cactus'), cactus);
    assert.strictEqual(cactus.name, 'cactus');
    assert.strictEqual(cactus.runtime, true);
    assert.deepStrictEqual(cactus.requiredArgs, ['model']);
    for (const fn of ['buildArgs', 'transcribe', 'isAvailable', 'getHealth']) assert.strictEqual(typeof cactus[fn], 'function', fn);
  });
});

describe('cactus loader: buildArgs', () => {
  test('exact command line: --model --audio --audio-language --threads', () => {
    const b = cactus.buildArgs({ files: FILES, audioPath: '/a/clip.wav', numThreads: 2, language: 'en' });
    assert.deepStrictEqual(b, {
      ok: true,
      args: ['--model', '/m/whistle.cact', '--audio', '/a/clip.wav', '--audio-language', 'en', '--threads', '2'],
    });
  });

  test('defaults: 4 threads, English; a bad thread count falls back', () => {
    const d = cactus.buildArgs({ files: FILES, audioPath: '/a.wav' });
    assert.deepStrictEqual(d.args.slice(-4), ['--audio-language', 'en', '--threads', '4']);
    for (const bad of [0, -1, 1.5, NaN, '3']) {
      assert.strictEqual(cactus.buildArgs({ files: FILES, audioPath: '/a.wav', numThreads: bad }).args.pop(), '4');
    }
  });

  test('the arg may be written with or without dashes', () => {
    const b = cactus.buildArgs({ files: [{ arg: 'model', path: '/m/x.cact' }], audioPath: '/a.wav' });
    assert.strictEqual(b.args[1], '/m/x.cact');
  });

  test('no model file is a structured refusal that names the flag; no audio too', () => {
    for (const files of [undefined, [], [{ arg: '--tokens', path: '/t' }], [{ arg: '--model' }]]) {
      const b = cactus.buildArgs({ files, audioPath: '/a.wav' });
      assert.strictEqual(b.ok, false);
      assert.strictEqual(b.code, 'not-installed');
      assert.match(b.error, /--model/);
    }
    assert.strictEqual(cactus.buildArgs({ files: FILES }).ok, false);
  });
});

describe('cactus loader: runner lookup', () => {
  test('override, then resources, then the project tree; null when none exists', () => {
    const present = new Set();
    const exists = (p) => present.has(p);
    const base = { env: {}, resourcesPath: '/res', platform: 'win32', dir: '/proj/app/stt/adapters/loaders', exists };
    assert.strictEqual(cactus.resolveBinary(base), null);
    present.add(path.join('/proj/app/stt/adapters/loaders', '../../../..', 'cactus-bin', 'cactus.exe'));
    assert.match(cactus.resolveBinary(base), /cactus-bin[\\/]cactus\.exe$/);
    present.add(path.join('/res', 'cactus-bin', 'cactus.exe'));
    assert.strictEqual(cactus.resolveBinary(base), path.join('/res', 'cactus-bin', 'cactus.exe'));
    present.add('/x/override.exe');
    assert.strictEqual(cactus.resolveBinary({ ...base, env: { MVP_CACTUS_BIN: '/x/override.exe' } }), '/x/override.exe');
  });

  test('the bundled runner is named cactus.exe on Windows and cactus elsewhere', () => {
    assert.strictEqual(cactus.binaryName('win32'), 'cactus.exe');
    assert.strictEqual(cactus.binaryName('linux'), 'cactus');
  });

  test('the repo ships the cactus licence and notice; the exe is pinned in engines.lock.json (and verified when fetched)', () => {
    const dir = path.join(__dirname, '..', 'cactus-bin');
    for (const f of ['LICENSE.txt', 'NOTICE.txt']) assert.ok(fs.existsSync(path.join(dir, f)), f);
    // cactus.exe is gitignored and fetched by scripts/fetch-engines.mjs, so a fresh checkout (CI gate) has no exe:
    // the pin is the always-checked contract, the bytes are checked wherever the exe has been fetched.
    const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'engines.lock.json'), 'utf8'));
    const eng = lock.engines.find((e) => e.name === 'cactus');
    const pin = eng.extract.find((x) => /cactus\.exe$/.test(x.to));
    assert.strictEqual(pin.sha256 || eng.sha256, '3727bc70f4ad4f5dcf3719b90ec01a3a5cbf7a79da9db8424b8ea64c7c4db1b2');
    const exe = path.join(dir, 'cactus.exe');
    if (fs.existsSync(exe)) {
      assert.strictEqual(require('crypto').createHash('sha256').update(fs.readFileSync(exe)).digest('hex'), eng.sha256);
    }
  });
});

describe('cactus loader: transcribe', () => {
  test('success: spawns the cactus runner (not ctx.binaryPath) with the built args, returns the text', async () => {
    const record = [];
    const r = await cactus.transcribe('/a/clip.wav', ctx({ binaryPath: '/bin/sherpa.exe', numThreads: 3, spawnImpl: fakeSpawn({ stdout: OK_LINE, record }) }));
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.text, 'after early nightfall');
    assert.strictEqual(typeof r.processingTime, 'number');
    assert.strictEqual(record.length, 1);
    assert.match(record[0].exe, /cactus\.exe$/);
    assert.deepStrictEqual(record[0].args,
      ['--model', '/m/whistle.cact', '--audio', '/a/clip.wav', '--audio-language', 'en', '--threads', '3']);
    assert.strictEqual(record[0].opts.windowsHide, true);
  });

  test("the row's language is passed; a malformed one falls back to en", async () => {
    const record = [];
    await cactus.transcribe('/a.wav', ctx({ row: { id: 'x', loaderOptions: { language: 'de' } }, spawnImpl: fakeSpawn({ stdout: OK_LINE, record }) }));
    assert.strictEqual(record[0].args[5], 'de');
    await cactus.transcribe('/a.wav', ctx({ row: { id: 'x', loaderOptions: { language: 'en; rm -rf' } }, spawnImpl: fakeSpawn({ stdout: OK_LINE, record }) }));
    assert.strictEqual(record[1].args[5], 'en');
  });

  test('silence gives a valid empty text: still a success (the load proof depends on it)', async () => {
    const r = await cactus.transcribe('/s.wav', ctx({ spawnImpl: fakeSpawn({ stdout: '{"text":"","language":"","ttft_ms":0.0,"decode_tps":0.0}\n' }) }));
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.text, '');
  });

  test('non-zero exit: structured error with the runner message, no throw', async () => {
    const r = await cactus.transcribe('/a.wav', ctx({ spawnImpl: fakeSpawn({ code: 1, stderr: 'C:\\x\\cactus.exe: cannot load /m/whistle.cact: invalid .cact model\n' }) }));
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.text, '');
    assert.strictEqual(r.code, 'run-failed');
    assert.match(r.error, /^cactus exited with code 1: .*invalid \.cact model/);
  });

  test('a Windows crash status is named as such', async () => {
    const r = await cactus.transcribe('/a.wav', ctx({ spawnImpl: fakeSpawn({ code: 0xC0000409 }) }));
    assert.match(r.error, /crashed or could not start \(Windows status 0xc0000409\)/);
  });

  test('exit 0 with no result line is an error, not "no speech"', async () => {
    for (const stdout of ['', 'loading...\n', 'not json\n{"nope":1}\n']) {
      const r = await cactus.transcribe('/a.wav', ctx({ spawnImpl: fakeSpawn({ stdout }) }));
      assert.strictEqual(r.success, false);
      assert.match(r.error, /unreadable/);
    }
  });

  test('the result line is found among other output', async () => {
    const r = await cactus.transcribe('/a.wav', ctx({ spawnImpl: fakeSpawn({ stdout: `banner\n${OK_LINE}tail\n` }) }));
    assert.strictEqual(r.text, 'after early nightfall');
  });

  test('timeout kills the runner and reports it', async () => {
    const r = await cactus.transcribe('/a.wav', ctx({ timeoutMs: 40, spawnImpl: fakeSpawn({ hang: true }) }));
    assert.strictEqual(r.success, false);
    assert.match(r.error, /timed out|was stopped/);
  });

  test('a spawn that throws, or no runner, or no model file: structured, never a throw', async () => {
    let r = await cactus.transcribe('/a.wav', ctx({ spawnImpl: fakeSpawn({ throws: 'EACCES' }) }));
    assert.deepStrictEqual([r.success, r.code], [false, 'run-failed']);
    assert.match(r.error, /EACCES/);

    r = await cactus.transcribe('/a.wav', { row: { id: 'x' }, files: FILES, resolveOpts: { env: {}, resourcesPath: '', exists: () => false } });
    assert.deepStrictEqual([r.success, r.code], [false, 'run-failed']);
    assert.match(r.error, /runner not found/);

    r = await cactus.transcribe('/a.wav', ctx({ files: [] }));
    assert.deepStrictEqual([r.success, r.code], [false, 'not-installed']);

    r = await cactus.transcribe('/a.wav', undefined);
    assert.strictEqual(r.success, false);
  });

  test('no transcript text reaches the log (only sizes)', async () => {
    const loggerPath = require.resolve('../app/main/logger.js');
    const loaderPath = require.resolve('../app/stt/adapters/loaders/cactus');
    const lines = [];
    const savedLogger = require.cache[loggerPath];
    const savedLoader = require.cache[loaderPath];
    require.cache[loggerPath] = { ...savedLogger, exports: { ...savedLogger.exports, log: (...a) => lines.push(a.join(' ')) } };
    delete require.cache[loaderPath];
    try {
      const fresh = require('../app/stt/adapters/loaders/cactus'); // captures the spying log
      const r = await fresh.transcribe('/a.wav', ctx({ spawnImpl: fakeSpawn({ stdout: OK_LINE }) }));
      assert.strictEqual(r.text, 'after early nightfall');
      assert.ok(lines.length >= 2, 'the loader logs its run');
      assert.ok(!lines.join('\n').includes('nightfall'));
    } finally {
      require.cache[loggerPath] = savedLogger;
      require.cache[loaderPath] = savedLoader;
    }
  });
});

describe('cactus loader: parseOutput', () => {
  test('text is trimmed; a non-string text is not a result', () => {
    assert.strictEqual(cactus.parseOutput('{"text":"  hi  "}\n', ''), 'hi');
    assert.strictEqual(cactus.parseOutput('{"text":5}\n', ''), null);
    assert.strictEqual(cactus.parseOutput('', ''), null);
  });
});

describe('cactus loader: availability and health', () => {
  test('available only with a runner and the model file', async () => {
    assert.strictEqual(await cactus.isAvailable(ctx()), true);
    assert.strictEqual(await cactus.isAvailable(ctx({ files: [] })), false);
    assert.strictEqual(await cactus.isAvailable({ files: FILES, resolveOpts: { env: {}, resourcesPath: '', exists: () => false } }), false);
  });

  test('health: ready, missing model, missing runner', async () => {
    assert.deepStrictEqual(await cactus.getHealth(ctx()), { gpu: null, model: 'local-whistle', status: 'ready', reason: null });
    assert.strictEqual((await cactus.getHealth(ctx({ files: [] }))).status, 'missing');
    const h = await cactus.getHealth({ row: { id: 'local-whistle' }, files: FILES, resolveOpts: { env: {}, resourcesPath: '', exists: () => false } });
    assert.strictEqual(h.status, 'missing');
    assert.match(h.reason, /cactus-bin/);
  });
});

describe('local-whistle registry row', () => {
  const row = registry.get('local-whistle');
  test('loads through the cactus loader with the verified .cact (size and sha256 from the HF API)', () => {
    assert.strictEqual(row.loader, 'cactus');
    assert.strictEqual(row.upstream.repo, 'Cactus-Compute/whistle');
    assert.match(row.upstream.revision, /^[0-9a-f]{40}$/);
    const files = row.variants[row.defaultVariant].files;
    assert.strictEqual(files.length, 1);
    assert.strictEqual(files[0].name, 'whistle.cact');
    assert.strictEqual(files[0].arg, '--model');
    assert.strictEqual(files[0].bytes, 16919407);
    assert.match(files[0].sha256, /^[0-9a-f]{64}$/);
    assert.strictEqual(row.licence.spdx, 'Apache-2.0');
  });
  test('a ready row carries no stale reason', () => {
    if (row.status === 'ready') { assert.strictEqual(row.statusReason, null); assert.ok(!row.shortReason); }
  });
});

describe('scripts/lib/wine-cactus.mjs', () => {
  test('points MVP_CACTUS_BIN at the bundled exe, keeps an explicit override, reports a missing exe', async () => {
    const lib = await import('../scripts/lib/wine-cactus.mjs');
    // A throwaway repo root with a stand-in exe: the real one is fetched, not committed, so it may be absent.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wine-cactus-'));
    try {
      fs.mkdirSync(path.join(repo, 'cactus-bin'));
      fs.writeFileSync(path.join(repo, 'cactus-bin', 'cactus.exe'), 'x');
      const env = {};
      assert.deepStrictEqual(lib.useBundledCactusExe(repo, env), { ok: true, path: path.join(repo, 'cactus-bin', 'cactus.exe') });
      assert.strictEqual(env.MVP_CACTUS_BIN, path.join(repo, 'cactus-bin', 'cactus.exe'));
      assert.strictEqual(lib.useBundledCactusExe(repo, { MVP_CACTUS_BIN: __filename }).path, __filename);
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
    const miss = lib.useBundledCactusExe('/nonexistent-repo', {});
    assert.strictEqual(miss.ok, false);
    assert.match(miss.reason, /missing/);
  });
});

describe('cactus loader: real runner under Wine (skipped without Wine, exe or model)', () => {
  const home = os.homedir();
  const exe = path.join(__dirname, '..', 'cactus-bin', 'cactus.exe');
  const wav = path.join(__dirname, 'fixtures', 'wine-ref', 'ref.wav');
  const txt = path.join(__dirname, 'fixtures', 'wine-ref', 'ref.txt');
  const cacheRoot = process.env.MVP_TEST_MODELS_DIR || path.join(home, '.cache', 'mvp-echo-test-models');
  const row = registry.get('local-whistle');
  let cact = null;
  try { cact = path.join(cacheRoot, ...registry.storePath('local-whistle', row.defaultVariant, 'whistle.cact').split(/[\\/]/)); } catch (_e) { /* no store path */ }
  const have = process.platform !== 'win32' && cact && fs.existsSync(cact) && fs.existsSync(exe)
    && fs.statSync(cact).size === 16919407
    && require('child_process').spawnSync('wine', ['--version']).status === 0;

  test('transcribes the reference clip with the exact args the loader builds (WER 0)', { skip: !have && 'no wine / cactus.exe / cached whistle.cact' }, async () => {
    const { spawn } = require('child_process');
    const prefix = process.env.MVP_WINE_PREFIX || path.join(home, '.cache', 'mvp-echo-wine');
    const toZ = (a) => (a.startsWith('/') ? `Z:${a}` : a);
    const spawnImpl = (e, args, o) => spawn('wine', [e, ...args.map(toZ)], {
      cwd: o.cwd, windowsHide: true,
      env: { ...process.env, WINEPREFIX: prefix, WINEDEBUG: '-all', WINEARCH: 'win64', WINEDLLOVERRIDES: 'mscoree,mshtml=' },
    });
    const r = await cactus.transcribe(wav, {
      row, files: [{ arg: '--model', path: cact }], cactusPath: exe, spawnImpl, timeoutMs: 120000,
    });
    assert.strictEqual(r.success, true, r.error);
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    assert.strictEqual(norm(r.text), norm(fs.readFileSync(txt, 'utf8')));
  });
});
