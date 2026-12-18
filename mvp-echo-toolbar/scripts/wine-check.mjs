#!/usr/bin/env node
/**
 * Local test chain, layer 2: the Wine CPU conformance check.
 *
 * Runs the REAL Windows sherpa executable under Wine for every CPU registry row
 * that is not unavailable, with the app's own loader building the arguments and
 * the app's own LocalModelManager choosing the working directory. The only
 * translation is the path syntax (/abs -> Z:/abs), done in one place (mapArgs).
 *
 *   npm run wine-check [-- --row <id>] [--max-wer 0.3] [--seed-dir <dir>] [--no-control]
 *
 * Per row: ensure model files (cache, sha256) -> load proof (1 s of silence, the
 * same as LocalSidecarAdapter.probe) -> real dictation on the reference clip ->
 * WER. One line per row, a summary, non-zero exit on any FAIL. Sidecar rows also
 * run once with the WRONG cwd (the bin folder), a version-aware control: on sherpa
 * < 2.0.4 that must fail (or the harness could not see the Windows cwd bug); on
 * >= 2.0.4 `.data` is resolved relative to the model, so it must still load. Dictated text is never printed or logged.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { cacheRoot, ensureModel } from './lib/test-models.mjs';
import { useBundledCactusExe } from './lib/wine-cactus.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '..');
export const EXE_NAME = 'MVP-Echo CPU Engine (sherpa-onnx).exe';
export const REF_DIR = path.join(REPO, 'test', 'fixtures', 'wine-ref');
export const DEFAULTS = Object.freeze({ maxWer: 0.3, timeoutMs: 240000 });

// ── pure parts (unit-tested without Wine or network) ──────────────────────────

/** `--flag=/abs/path` -> `--flag=Z:/abs/path`; a bare `/abs/path` -> `Z:/abs/path`; anything else unchanged. */
export function mapArg(arg) {
  const m = /^(--[^=]+=)(\/.*)$/.exec(arg);
  if (m) return `${m[1]}Z:${m[2]}`;
  if (arg.startsWith('/')) return `Z:${arg}`;
  return arg;
}
export const mapArgs = (args) => args.map(mapArg);

export function wineEnv(base, prefix) {
  return {
    ...base,
    WINEPREFIX: prefix,
    WINEDEBUG: '-all',
    WINEARCH: 'win64',
    WINEDLLOVERRIDES: 'mscoree,mshtml=', // no Mono / Gecko download prompts in a fresh prefix
  };
}

/** The default Wine prefix: under $HOME/.cache (Wine refuses /tmp). */
export function defaultPrefix(env = process.env, home = os.homedir()) {
  return env.MVP_WINE_PREFIX || path.join(home, '.cache', 'mvp-echo-wine');
}

/** Lower-case, punctuation to nothing (apostrophes kept inside words), whitespace collapsed. */
export function normalizeText(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/'/g, '').replace(/\s+/g, ' ').trim();
}

const words = (s) => { const n = normalizeText(s); return n ? n.split(' ') : []; };

/** Word error rate = word-level edit distance / reference length. An empty reference gives 0 or 1. */
export function wer(reference, hypothesis) {
  const r = words(reference);
  const h = words(hypothesis);
  if (!r.length) return h.length ? 1 : 0;
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[h.length] / r.length;
}

/** Seconds of audio in a 16-bit PCM WAV buffer (reads the fmt and data chunks). */
export function wavSeconds(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return 0;
  let off = 12; let byteRate = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') byteRate = buf.readUInt32LE(off + 16);
    if (id === 'data') return byteRate ? size / byteRate : 0;
    off += 8 + size + (size % 2);
  }
  return 0;
}

/**
 * The most telling line of a multi-line sidecar error: the last one that names a
 * failure (exception / error / cannot / fail), else the last line. Keeps the
 * "sherpa-onnx exited with code N" lead so the exit status is not lost.
 */
export function pickReason(error) {
  // No colour codes, no "<timestamp> [E:onnxruntime:, file.cc:123 Fn] " log prefix.
  const text = String(error || '').replace(/\x1b\[[0-9;]*m/g, '').replace(/^\s*\d{4}-\d\d-\d\d [\d:.]+ \[[^\]]*\] /gm, '');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 1) return shortReason(text);
  const lead = (/^sherpa-onnx [^:]*/.exec(lines[0]) || [''])[0];
  const hit = [...lines].reverse().find((l) => /exception|error|cannot|fail|not found/i.test(l)) || lines[lines.length - 1];
  return shortReason(lead ? `${lead}: ${hit}` : hit, 160);
}

/** One short, single-line reason: no newlines, no dictated text (callers never pass it). */
export function shortReason(s, max = 110) {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

const fx = (n, d = 2) => (Number.isFinite(n) ? n.toFixed(d) : 'n/a');

/**
 * Decide a row from its measurements.
 * @param {{id, loadOk, loadMs, loadReason, dictOk, dictMs, dictReason, audioSec, wer, words, maxWer}} m
 */
export function decideRow(m) {
  const base = {
    id: m.id, loadMs: m.loadMs, rtf: m.audioSec > 0 && m.dictMs != null ? m.dictMs / 1000 / m.audioSec : NaN,
    wer: m.wer, words: m.words, silenceWords: m.silenceWords, deterministic: m.deterministic,
  };
  if (m.setupReason) return { ...base, pass: false, reason: shortReason(m.setupReason) };
  if (!m.loadOk) return { ...base, pass: false, reason: `load proof failed: ${pickReason(m.loadReason)}` };
  if (!m.dictOk) return { ...base, pass: false, reason: `dictation failed: ${pickReason(m.dictReason)}` };
  if (m.silenceWords > 0) return { ...base, pass: false, reason: `${m.silenceWords} word(s) on 1 s of silence` };
  if (!(m.words > 0)) return { ...base, pass: false, reason: 'empty transcript' };
  if (m.deterministic === false) return { ...base, pass: false, reason: 'two runs of the same clip gave different text' };
  if (m.wer > m.maxWer) return { ...base, pass: false, reason: `wer above ${m.maxWer}` };
  return { ...base, pass: true, reason: 'ok' };
}

/** `PASS|FAIL <row id> load=<ms> rtf=<x> wer=<x> reason=<short>` (plus the word count). */
export function formatRow(r) {
  const load = Number.isFinite(r.loadMs) ? `${Math.round(r.loadMs)}ms` : 'n/a';
  return `${r.pass ? 'PASS' : 'FAIL'} ${r.id} load=${load} rtf=${fx(r.rtf)} wer=${fx(r.wer)} words=${r.words ?? 0}${Number.isFinite(r.silenceWords) ? ` silence=${r.silenceWords}` : ''}${typeof r.deterministic === 'boolean' ? ` deterministic=${r.deterministic}` : ''} reason=${r.reason}`;
}

/** First sherpa release that resolves a model's external `.data` against the model file, not the process cwd. */
export const RELATIVE_DATA_MIN = '2.0.4';

/** Version string of a sherpa-onnx-c-api.dll buffer (a NUL-delimited `x.y.z` literal), or null. */
export function parseSherpaVersion(buf) {
  const m = /\0(\d+\.\d+\.\d+)\0/.exec(Buffer.from(buf).toString('latin1'));
  return m ? m[1] : null;
}

/** Version of the bundled sherpa, read from the sherpa-onnx-c-api.dll shipped beside the exe (null if unreadable). */
export function bundledSherpaVersion(binDir) {
  try { return parseSherpaVersion(fs.readFileSync(path.join(binDir, 'sherpa-onnx-c-api.dll'))); } catch { return null; }
}

/** -1 / 0 / 1 for dotted numeric versions. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number); const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Negative-control verdict, aware of the bundled sherpa version.
 *  - sherpa < 2.0.4 (or version unknown): a sidecar row with the WRONG cwd (the bin folder) must FAIL to
 *    load, otherwise the harness could not have seen the Windows 0xc0000409 cwd bug.
 *  - sherpa >= 2.0.4: `.data` is resolved against the model file, so the wrong cwd must NOT crash:
 *    the load must still succeed (a failure is a regression). The app keeps cwd = model folder regardless.
 */
export function decideControl(row, loadResult, sherpaVersion = null) {
  const sidecar = ((row.variants?.[row.defaultVariant]?.files) || []).some((f) => f && f.sidecarOf);
  if (!sidecar) return { id: row.id, applicable: false, ok: true, text: `CONTROL ${row.id} wrong-cwd skipped (row has no external-data files)` };
  if (sherpaVersion && compareVersions(sherpaVersion, RELATIVE_DATA_MIN) >= 0) {
    if (loadResult.success) {
      return { id: row.id, applicable: true, ok: true, text: `CONTROL-OK ${row.id} wrong-cwd tolerated: sherpa ${sherpaVersion} reads .data relative to the model (cwd bug class gone; the app still runs with cwd = model folder)` };
    }
    return { id: row.id, applicable: true, ok: false, text: `CONTROL-FAIL ${row.id} wrong-cwd load failed on sherpa ${sherpaVersion} (expected: no crash) reason=${pickReason(loadResult.error)}` };
  }
  if (loadResult.success) {
    return { id: row.id, applicable: true, ok: false, text: `CONTROL-FAIL ${row.id} wrong-cwd load PASSED: the harness cannot see the Windows cwd bug` };
  }
  return { id: row.id, applicable: true, ok: true, text: `CONTROL-OK ${row.id} wrong-cwd failed as expected reason=${pickReason(loadResult.error)}` };
}

export function summarize(results, controls) {
  const failed = results.filter((r) => !r.pass).length;
  const badControls = controls.filter((c) => !c.ok).length;
  const total = results.length;
  const ok = failed === 0 && badControls === 0 && total > 0;
  return {
    ok,
    line: `SUMMARY ${ok ? 'PASS' : 'FAIL'} rows=${total} passed=${total - failed} failed=${failed} controls_failed=${badControls}`,
    exitCode: ok ? 0 : 1,
  };
}

/** The rows this check covers: CPU rows that are not unavailable (optionally one id). */
export function selectRows(registry, only = null) {
  return registry.forEngine('local').filter((r) => r.status !== 'unavailable' && (!only || r.id === only));
}

export function parseArgs(argv) {
  const o = { row: null, maxWer: DEFAULTS.maxWer, seedDir: null, control: true, timeoutMs: DEFAULTS.timeoutMs, help: false, native: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === '--row') o.row = val();
    else if (a === '--max-wer') o.maxWer = Number(val());
    else if (a === '--seed-dir') o.seedDir = val();
    else if (a === '--timeout-ms') o.timeoutMs = Number(val());
    else if (a === '--no-control') o.control = false;
    else if (a === '--native') o.native = true; // native Windows run: no Wine, spawn the exe directly
    else if (a === '--help' || a === '-h') o.help = true;
    else return { error: `unknown argument ${a}` };
  }
  if (!Number.isFinite(o.maxWer) || o.maxWer < 0) return { error: '--max-wer needs a number' };
  if (!Number.isFinite(o.timeoutMs) || o.timeoutMs < 1000) return { error: '--timeout-ms needs a number >= 1000' };
  return o;
}

/**
 * spawnImpl for the app's runSherpa: runs `wine <exe> <args>` with the args
 * path-mapped. cwd is passed through unchanged (Wine takes it from the process).
 */
export function makeWineSpawn({ prefix, wineBin = 'wine', spawnFn = spawn, baseEnv = process.env }) {
  return (exePath, args, opts = {}) => spawnFn(wineBin, [exePath, ...mapArgs(args)], {
    env: wineEnv({ ...baseEnv, ...(opts.env || {}) }, prefix),
    cwd: opts.cwd,
    windowsHide: true,
  });
}

// ── the run (needs Wine, the exe and the model cache) ─────────────────────────

export function preflight({ exe, wav, txt, prefix, native = false }) {
  if (!native) {
    const probe = spawnSync('wine', ['--version'], { encoding: 'utf8' });
    if (probe.error || probe.status !== 0) return 'wine is not installed or does not run (wine --version failed)';
  }
  for (const [what, p] of [['sherpa exe', exe], ['reference wav', wav], ['reference text', txt]]) {
    if (!fs.existsSync(p)) return `${what} missing: ${p}`;
  }
  if (!native) fs.mkdirSync(path.dirname(prefix), { recursive: true });
  return null;
}

export async function checkRow(row, ctx) {
  const { manager, loader, wineSpawn, binDir, exe, wav, refText, audioSec, opts, log } = ctx;
  const m = { id: row.id, audioSec, maxWer: opts.maxWer, words: 0, wer: NaN };

  // 1. model files in place
  if (!row.bundled) {
    const got = await ensureModel(row, { root: ctx.cache, seedDir: opts.seedDir, log });
    if (!got.ok) return { m: { ...m, setupReason: got.reason } };
  }
  if (!manager.isModelDownloaded(row.id)) return { m: { ...m, setupReason: 'model files not present at their recorded sizes' } };

  // Absolute, as they always are inside the installed app (a dev tree can hand back relative ones).
  const files = manager.getModelFiles(row.id).map((f) => ({ ...f, path: path.resolve(f.path) }));
  const runDir = path.resolve(manager.getRunDir(row.id));
  const threads = (process.env.WINE_CHECK_THREADS ? Number(process.env.WINE_CHECK_THREADS) : undefined) // lane S measurement override
    ?? require('../app/stt/adapters/loaders/sherpa-process').resolveThreads({ rowValue: row.loaderOptions && row.loaderOptions.numThreads, sherpa: String(row.loader).startsWith('sherpa') });
  const run = (audio, cwd) => loader.transcribe(audio, {
    row, binaryPath: exe, files, cwd, numThreads: threads, timeoutMs: opts.timeoutMs, spawnImpl: wineSpawn,
  });

  // 2. load proof: 1 s of silence, as adapter.probe does
  const { encodeWav16 } = require('../app/stt/wav-encode');
  const silence = path.join(os.tmpdir(), `mvp-echo-wine-silence-${process.pid}-${Date.now()}.wav`);
  fs.writeFileSync(silence, encodeWav16(new Float32Array(16000), 16000));
  let control = null;
  try {
    const t0 = Date.now();
    const load = await run(silence, runDir);
    m.loadMs = Date.now() - t0; m.loadOk = !!load.success; m.loadReason = load.error;
    m.silenceWords = load.success ? words(load.text || '').length : undefined;
    // 3. negative control: the same proof with the wrong cwd (the bin folder)
    if (opts.control) control = decideControl(row, await run(silence, binDir), ctx.sherpaVersion);
  } finally {
    try { fs.unlinkSync(silence); } catch { /* already gone */ }
  }
  if (!m.loadOk) return { m, control };

  // 4. real dictation on the reference clip
  const t1 = Date.now();
  const dict = await run(wav, runDir);
  m.dictMs = Date.now() - t1; m.dictOk = !!dict.success; m.dictReason = dict.error;
  m.ep = dict.executionProvider || dict.backend || null; // a loader may report where it ran; sherpa/cactus exes are CPU
  if (dict.success) {
    m.words = words(dict.text).length;
    m.wer = wer(refText, dict.text);
    // Determinism proof (lab acceptance check): the same clip again must give the same text.
    const again = await run(wav, runDir);
    m.deterministic = !!again.success && normalizeText(again.text) === normalizeText(dict.text);
  }
  return { m, control };
}

export async function main(argv = process.argv.slice(2), out = (s) => console.log(s)) {
  const opts = parseArgs(argv);
  if (opts.error) { out(`wine-check: ${opts.error}`); return 2; }
  if (opts.help) { out('usage: npm run wine-check [-- --row <id>] [--max-wer 0.3] [--seed-dir <dir>] [--timeout-ms N] [--no-control] [--native (Windows, no Wine)]'); return 0; }

  useBundledCactusExe(REPO);
  const registry = require('../app/stt/model-registry');
  const loaders = require('../app/stt/adapters/loaders');
  const { LocalModelManager } = require('../app/stt/local-model-manager');
  const cache = cacheRoot();
  const prefix = defaultPrefix();
  const binDir = path.join(REPO, 'sherpa-onnx-bin');
  const exe = path.join(binDir, EXE_NAME);
  const wav = path.join(REF_DIR, 'ref.wav');
  const txt = path.join(REF_DIR, 'ref.txt');

  const problem = preflight({ exe, wav, txt, prefix, native: opts.native });
  if (problem) { out(`wine-check: ${problem}`); return 2; }
  const refText = fs.readFileSync(txt, 'utf8');
  const audioSec = wavSeconds(fs.readFileSync(wav));
  const rows = selectRows(registry, opts.row);
  if (!rows.length) { out('wine-check: no matching CPU rows'); return 2; }

  const sherpaVersion = bundledSherpaVersion(binDir);
  const manager = new LocalModelManager({ registry, modelsRoot: cache });
  const wineSpawn = opts.native
    ? (exePath, args, o = {}) => spawn(exePath, args, { env: { ...process.env, ...(o.env || {}) }, cwd: o.cwd, windowsHide: true })
    : makeWineSpawn({ prefix });
  const log = (s) => out(`  . ${s}`);
  out(`wine-check: wine prefix ${prefix}; model cache ${cache}; ref clip ${audioSec.toFixed(1)}s; sherpa ${sherpaVersion || 'version unknown'}`);

  const results = []; const controls = [];
  for (const row of rows) {
    const loader = loaders.getLoader(row.loader);
    if (!loader || !loader.runtime) {
      results.push(decideRow({ id: row.id, audioSec, maxWer: opts.maxWer, setupReason: `no runtime for loader ${row.loader}` }));
      out(formatRow(results[results.length - 1]));
      continue;
    }
    const { m, control } = await checkRow(row, { manager, loader, wineSpawn, binDir, exe, wav, refText, audioSec, opts, log, cache, sherpaVersion });
    const r = decideRow(m);
    results.push(r); out(formatRow(r));
    if (control) { controls.push(control); out(control.text); }
  }
  spawnSync('wineserver', ['-k'], { env: wineEnv(process.env, prefix), stdio: 'ignore' }); // our own prefix only
  const sum = summarize(results, controls);
  out(sum.line);
  return sum.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(`wine-check: ${shortReason(err && err.message)}`); process.exitCode = 2; });
}
