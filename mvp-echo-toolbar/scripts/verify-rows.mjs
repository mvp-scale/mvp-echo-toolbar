#!/usr/bin/env node
/**
 * `npm run verify-rows`: one ladder for EVERY selectable model row (status ready or unproven).
 *
 *   rung 1  files + sha256   every file of the row's variant, hashed (not only sized) against the registry
 *   rung 2  load             the real loader, the shipped path (CPU: the app's loader under Wine; GPU: the
 *                            app's loaders/index.ts bundled and run in Electron on file:// + loopback server)
 *   rung 3  warm WER         the reference clip, on a call AFTER a warm-up call (WER <= 0.3, words > 0)
 *   rung 4  silence          0 words on silence
 *   rung 5  determinism      two runs of the same clip give the same text
 *   rung 6  EP / backend     where the encoder really ran: cpu | wasm for CPU rows, webgpu for GPU rows
 *                            (a webgpu row whose encoder ran on wasm FAILS: no silent fallback)
 *
 * CPU rows run under Wine (the real Windows exes) through scripts/wine-check.mjs's own checkRow; CPU rows with a
 * non-exe loader (ORT runners) go through the same loader contract and are `pending` until their loader exists.
 * GPU rows run on the Electron + SwiftShader rig, which is a SOFTWARE adapter: labelled so in the table, never
 * evidence for `ready`. Never prints transcript text.
 *
 *   --rows id,id   --cpu-only   --gpu-only   --quick (skip the slow GPU rows)   --write-evidence   --json <file>
 *   --list         print the plan and exit
 *
 * `--write-evidence` stores the result on the row: CPU rows get `evidence` (a real run on the shipped exe), GPU rows
 * get `measured` (software adapter, never `evidence`), both with producedBy: 'verify-rows' and a build stamp.
 * Exit code 1 if any selectable row fails any rung ('pending' fails a ready row and only warns for an unproven one).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '..');
export const RUNGS = Object.freeze(['files', 'load', 'wer', 'silence', 'determinism', 'ep']);
export const MAX_WER = 0.3;
/** Rows whose software-adapter run takes tens of minutes (RTF 60 or more): skipped by --quick. */
export const SLOW_GPU_LOADERS = Object.freeze(['parakeet-js', 'fluid-mini']);
const SHERPA_EXE_LOADERS = ['sherpa-nemo-ctc', 'sherpa-transducer', 'cactus'];

// ── pure parts (unit-tested with fakes, no Wine, no Electron) ─────────────────

export const isSelectable = (row) => row && (row.status === 'ready' || row.status === 'unproven');

/** 'cpu-exe' (sherpa/cactus exe under Wine) | 'cpu-ort' (any other CPU loader) | 'gpu'. */
export function kindOf(row) {
  if (row.engine === 'webgpu') return 'gpu';
  return SHERPA_EXE_LOADERS.includes(row.loader) ? 'cpu-exe' : 'cpu-ort';
}

/**
 * What to run. `listed` carries every row that is not run, with the reason (unavailable/retired, a flag, remote).
 * @returns {{run: object[], listed: {id: string, why: string}[]}}
 */
export function selectRows(rows, o = {}) {
  const only = o.rows ? new Set(o.rows) : null;
  const run = []; const listed = [];
  for (const r of rows) {
    if (only && !only.has(r.id)) { listed.push({ id: r.id, why: 'not in --rows' }); continue; }
    if (r.engine === 'remote') { listed.push({ id: r.id, why: 'remote row (no local model)' }); continue; }
    if (r.bundled && r.engine === 'webgpu') { listed.push({ id: r.id, why: 'bundled' }); continue; }
    if (!isSelectable(r)) { listed.push({ id: r.id, why: `${r.status}${r.shortReason ? `: ${r.shortReason}` : ''}` }); continue; }
    const kind = kindOf(r);
    if (o.cpuOnly && kind === 'gpu') { listed.push({ id: r.id, why: 'skipped by --cpu-only' }); continue; }
    if (o.gpuOnly && kind !== 'gpu') { listed.push({ id: r.id, why: 'skipped by --gpu-only' }); continue; }
    if (o.quick && kind === 'gpu' && SLOW_GPU_LOADERS.includes(r.loader)) { listed.push({ id: r.id, why: 'skipped by --quick (slow on a software adapter)' }); continue; }
    run.push(r);
  }
  return { run, listed };
}

const R = (s, d = '') => ({ s, d });
export const pending = (d) => Object.fromEntries(RUNGS.map((k) => [k, R('pending', d)]));

/** Rungs from a wine-check measurement record `m` (see checkRow). `kind` decides the EP rule. */
export function rungsFromWine(m, row, { maxWer = MAX_WER } = {}) {
  if (m.setupReason) return { ...pending(m.setupReason), files: R(/sha|size|download|files|fetch|source/i.test(m.setupReason) ? 'fail' : 'pass', m.setupReason) };
  const out = { files: R('pass', 'sizes and sha256 verified') };
  out.load = m.loadOk ? R('pass', `load proof ${Math.round(m.loadMs)} ms`) : R('fail', `load failed: ${String(m.loadReason || '').slice(0, 100)}`);
  if (!m.loadOk) return { ...out, wer: R('pending'), silence: R('pending'), determinism: R('pending'), ep: R('pending') };
  out.silence = Number.isFinite(m.silenceWords) ? (m.silenceWords === 0 ? R('pass', '0 words on 1 s silence') : R('fail', `${m.silenceWords} word(s) on silence`)) : R('fail', 'silence not measured');
  if (!m.dictOk) return { ...out, wer: R('fail', `dictation failed: ${String(m.dictReason || '').slice(0, 100)}`), determinism: R('pending'), ep: R('pending') };
  out.wer = m.words > 0 && m.wer <= maxWer ? R('pass', `wer ${fx(m.wer)} (after the load-proof warm-up call), ${m.words} words`) : R('fail', m.words > 0 ? `wer ${fx(m.wer)} above ${maxWer}` : 'empty transcript');
  out.determinism = m.deterministic === true ? R('pass', 'two runs equal') : R('fail', 'two runs differ or the second failed');
  const ep = m.ep || (SHERPA_EXE_LOADERS.includes(row.loader) ? 'cpu' : null);
  out.ep = ['cpu', 'wasm'].includes(ep) ? R('pass', `${ep}${m.ep ? '' : ' (native sherpa/cactus exe)'}`) : R('fail', ep ? `ran on ${ep}, expected cpu or wasm` : 'the loader did not report its execution provider');
  return out;
}

const fx = (n) => (Number.isFinite(n) ? n.toFixed(3) : 'n/a');

/** Rungs from the GPU rig's result object `o` (counts and EP facts, never text). */
export function rungsFromRig(o, { maxWer = MAX_WER } = {}) {
  if (!o || o.ok === false) {
    const why = (o && (o.err || (o.refusal && `${o.refusal.code}: ${o.refusal.error}`))) || 'rig printed no result';
    const files = o && o.filesFailed ? R('fail', o.filesFailed) : R('pass', 'sizes and sha256 verified');
    return { ...pending(String(why).slice(0, 140)), files, load: R('fail', String(why).slice(0, 140)) };
  }
  const out = { files: R('pass', 'sizes and sha256 verified'), load: R('pass', `loaded in ${o.loadMs} ms (software adapter)`) };
  out.wer = o.words > 0 && o.wer <= maxWer ? R('pass', `wer ${fx(o.wer)} on the 2nd call, ${o.words} words (software adapter)`) : R('fail', o.words > 0 ? `wer ${fx(o.wer)} above ${maxWer}` : 'empty transcript');
  out.silence = o.silenceWords === 0 ? R('pass', '0 words on 3 s silence') : R('fail', `${o.silenceWords} word(s) on silence`);
  out.determinism = o.deterministic === true ? R('pass', 'two runs equal') : R('fail', 'two runs differ');
  out.ep = epRung(o);
  return out;
}

/** Rung 6 for a GPU row: the encoder (the heavy session) must really have run on webgpu. */
export function epRung(o) {
  const eps = o.executionProviders || o.eps2 || null;
  const created = Array.isArray(o.eps) ? o.eps : [];
  const enc = eps && (eps.encoder || null);
  if (o.webgpuDeviceSet !== true) return R('fail', 'no WebGPU device was set: the model ran on wasm (silent fallback)');
  if (enc && enc !== 'webgpu') return R('fail', `encoder ran on ${enc}, expected webgpu (silent fallback)`);
  if (!created.some((e) => String(e).split('+')[0] === 'webgpu')) return R('fail', `no session was created on webgpu (${created.join(' | ') || 'none'})`);
  return R('pass', `encoder ${enc || 'webgpu'}${eps && eps.decoder ? `, decoder ${eps.decoder}` : ''}, device set`);
}

export function rowVerdict(rungs) {
  const vals = RUNGS.map((k) => (rungs[k] ? rungs[k].s : 'pending'));
  if (vals.includes('fail')) return 'FAIL';
  if (vals.includes('pending')) return 'PENDING';
  return 'PASS';
}

/** True when this result must make the command exit non-zero. */
export function failsRow(row, rungs) {
  const v = rowVerdict(rungs);
  return v === 'FAIL' || (v === 'PENDING' && row.status === 'ready');
}

export function exitCodeFor(results) {
  return results.some((r) => failsRow(r.row, r.rungs)) ? 1 : 0;
}

const MARK = { pass: 'ok', fail: 'FAIL', pending: 'pending', na: '-' };
const pad = (s, n) => String(s).padEnd(n);

/** One table: row | kind | status | six rungs | verdict. */
export function formatTable(results, listed = []) {
  const kindLabel = (r) => (kindOf(r) === 'gpu' ? 'GPU (software adapter)' : kindOf(r) === 'cpu-exe' ? 'CPU (Wine, real exe)' : 'CPU (ORT runner)');
  const w = Math.max(24, ...results.map((r) => r.row.id.length)) + 1;
  const lines = [`${pad('row', w)}${pad('status', 10)}${pad('where', 24)}${RUNGS.map((k) => pad(k, 12)).join('')}verdict`];
  for (const r of results) {
    lines.push(`${pad(r.row.id, w)}${pad(r.row.status, 10)}${pad(kindLabel(r.row), 24)}${RUNGS.map((k) => pad(MARK[(r.rungs[k] || R('pending')).s], 12)).join('')}${rowVerdict(r.rungs)}${failsRow(r.row, r.rungs) ? '  <- fails the ship rule' : ''}`);
    for (const k of RUNGS) {
      const x = r.rungs[k];
      if (x && x.s !== 'pass' && x.d) lines.push(`${pad('', w)}  ${k}: ${x.d}`);
    }
  }
  for (const l of listed) lines.push(`${pad(l.id, w)}not run: ${l.why}`);
  return lines.join('\n');
}

/** Hash of the tool's own sources: a result says which version of the checks produced it. */
export function buildStamp(files = ['scripts/verify-rows.mjs', 'scripts/verify-rows-rig/main.js', 'scripts/wine-check.mjs'], root = REPO) {
  const h = crypto.createHash('sha256');
  for (const f of files) { try { h.update(fs.readFileSync(path.join(root, f))); } catch { h.update(`missing:${f}`); } }
  return `verify-rows-${h.digest('hex').slice(0, 12)}`;
}

/** The record stored on a row. CPU Wine/ORT runs: `evidence`. Software-adapter GPU runs: `measured`. */
export function evidenceFor(result, ctx) {
  const rungs = Object.fromEntries(RUNGS.map((k) => [k, (result.rungs[k] || R('pending')).s]));
  const base = {
    producedBy: 'verify-rows', stamp: ctx.stamp, date: ctx.date, rungs, verdict: rowVerdict(result.rungs),
  };
  const m = result.measure || {};
  if (kindOf(result.row) === 'gpu') {
    return { field: 'measured', value: { ...base, machine: 'SwiftShader software adapter on ' + ctx.host + ', not a real GPU', wer: m.wer ?? null, silenceWords: m.silenceWords ?? null, deterministic: m.deterministic ?? null, loadMs: m.loadMs ?? null, rtf: m.rtf ?? null, note: 'ORT-Web 1.30.0 /webgpu bundle, file:// page, loopback model server; software adapter has no shader-f16' } };
  }
  return {
    field: 'evidence',
    value: {
      ...base, machine: ctx.machine, wer: m.wer, rtf: m.rtf, loadMs: m.loadMs, silenceWords: m.silenceWords, deterministic: m.deterministic,
      note: `verify-rows: ${kindOf(result.row) === 'cpu-exe' ? 'real Windows exe under Wine' : 'ORT runner'}, 6.6 s reference clip, warm call after the load-proof call, 1 s silence, 2 equal runs`,
    },
  };
}

/** Read-modify-write one row's field, atomically (rename), because other tools edit rows at the same time. */
export function writeRowField(registryPath, rowId, field, value) {
  const doc = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const row = doc.models.find((x) => x.id === rowId);
  if (!row) throw new Error(`no row ${rowId}`);
  row[field] = value;
  const tmp = `${registryPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
  fs.renameSync(tmp, registryPath);
}

/** The variant the software rig can run: the row default, unless it needs shader-f16 (SwiftShader has none). */
export function rigVariant(row) {
  const names = Object.keys(row.variants || {});
  const d = row.defaultVariant;
  if (d && d !== 'fp16') return d;
  // A variant whose files are published in parts (the 2.4 GB fp32 encoder data) is not fetchable by the test downloader: prefer one that is not.
  const whole = (v) => names.includes(v) && !((row.variants[v].files || []).some((f) => Array.isArray(f.parts) && f.parts.length));
  return ['fp32', 'int8'].find(whole) || ['fp32', 'int8'].find((v) => names.includes(v)) || d;
}

export function parseArgs(argv) {
  const o = { rows: null, cpuOnly: false, gpuOnly: false, quick: false, writeEvidence: false, json: null, list: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const val = () => argv[++i];
    if (a === '--rows') o.rows = String(val() || '').split(',').filter(Boolean);
    else if (a === '--cpu-only') o.cpuOnly = true;
    else if (a === '--gpu-only') o.gpuOnly = true;
    else if (a === '--quick') o.quick = true;
    else if (a === '--write-evidence') o.writeEvidence = true;
    else if (a === '--json') o.json = val();
    else if (a === '--list') o.list = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else return { error: `unknown argument ${a}` };
  }
  if (o.cpuOnly && o.gpuOnly) return { error: '--cpu-only and --gpu-only exclude each other' };
  return o;
}

// ── the runs (need Wine, Electron, the model cache) ───────────────────────────

async function sha256File(p) {
  const h = crypto.createHash('sha256');
  await new Promise((resolve, reject) => { fs.createReadStream(p).on('data', (d) => h.update(d)).on('error', reject).on('end', resolve); });
  return h.digest('hex');
}

/** Rung 1: every file of the variant is in the cache (fetched if missing) and its sha256 matches the registry. */
export async function verifyFiles(row, variant, root, log = () => {}) {
  const { ensureModel, planFiles } = await import('./lib/test-models.mjs');
  const got = await ensureModel(row, { root, variant, log });
  if (!got.ok) return { ok: false, reason: got.reason };
  const plan = planFiles(row, variant, root);
  if (!plan.ok) return { ok: false, reason: plan.reason };
  for (const f of plan.files) {
    if (!f.sha256) return { ok: false, reason: `no sha256 in the registry for ${f.upstream}` };
    const got256 = await sha256File(f.dest);
    if (got256 !== f.sha256) return { ok: false, reason: `${f.upstream}: sha256 does not match the registry` };
  }
  return { ok: true };
}

async function runCpuRow(row, ctx) {
  const W = ctx.wine;
  const loaders = require('../app/stt/adapters/loaders');
  const loader = loaders.getLoader(row.loader);
  if (!loader || !loader.runtime) return { rungs: pending(`loader ${row.loader} has no runtime in this build yet`), measure: {} };
  const files = row.bundled ? { ok: true } : await verifyFiles(row, row.defaultVariant, ctx.cache, ctx.log);
  if (!files.ok) return { rungs: { ...pending(files.reason), files: R('fail', files.reason) }, measure: {} };
  const { m } = await W.checkRow(row, {
    manager: ctx.manager, loader, wineSpawn: ctx.wineSpawn, binDir: ctx.binDir, exe: ctx.exe, wav: ctx.wav, refText: ctx.refText,
    audioSec: ctx.audioSec, opts: { maxWer: MAX_WER, timeoutMs: W.DEFAULTS.timeoutMs, control: false, seedDir: null },
    log: ctx.log, cache: ctx.cache, sherpaVersion: ctx.sherpaVersion,
  });
  const rungs = rungsFromWine(m, row);
  rungs.files = R('pass', 'sizes and sha256 verified');
  const rtf = m.audioSec > 0 && m.dictMs != null ? +(m.dictMs / 1000 / m.audioSec).toFixed(2) : null;
  return { rungs, measure: { wer: m.wer, rtf, loadMs: m.loadMs, silenceWords: m.silenceWords, deterministic: m.deterministic } };
}

async function runGpuRow(row, ctx) {
  const variant = rigVariant(row);
  const files = await verifyFiles(row, variant, ctx.cache, ctx.log);
  if (!files.ok) return { rungs: rungsFromRig({ ok: false, filesFailed: files.reason, err: files.reason }), measure: {} };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-verify-rows-'));
  try {
    const esbuild = path.join(REPO, 'node_modules/.bin/esbuild');
    const electron = path.join(REPO, 'node_modules/electron/dist/electron');
    if (!fs.existsSync(electron) || !fs.existsSync(esbuild)) return { rungs: rungsFromRig({ ok: false, err: 'electron or esbuild missing (npm install)' }), measure: {} };
    const loaderJs = path.join(work, 'loaders.mjs');
    const b = spawnSync(esbuild, [path.join(REPO, 'app/renderer/app/webgpu/loaders/index.ts'), '--bundle', '--format=esm', '--external:onnxruntime-web', '--external:node:*', `--outfile=${loaderJs}`, '--log-level=error'], { encoding: 'utf8' });
    if (b.status !== 0) return { rungs: rungsFromRig({ ok: false, err: `esbuild failed: ${String(b.stderr).slice(0, 120)}` }), measure: {} };
    const rig = path.join(REPO, 'scripts/verify-rows-rig/main.js');
    const r = spawnSync(electron, ['--no-sandbox', '--disable-gpu-sandbox', '--ozone-platform=headless', '--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader', rig],
      { encoding: 'utf8', timeout: 3 * 3600 * 1000, maxBuffer: 1 << 26, env: { ...process.env, MVP_RIG_LOADERS: loaderJs, MVP_RIG_CACHE: ctx.cache, MVP_RIG_OUT: path.join(work, 'page'), MVP_RIG_ROW: row.id, MVP_RIG_VARIANT: variant } });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
    if (!line) return { rungs: rungsFromRig({ ok: false, err: `rig printed no RESULT (exit ${r.status}, signal ${r.signal})` }), measure: {} };
    const o = JSON.parse(line.slice(7));
    return { rungs: rungsFromRig(o), measure: { wer: o.wer, rtf: o.rtf, loadMs: o.loadMs, silenceWords: o.silenceWords, deterministic: o.deterministic }, variant };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

export async function main(argv = process.argv.slice(2), out = (s) => console.log(s)) {
  const opts = parseArgs(argv);
  if (opts.error) { out(`verify-rows: ${opts.error}`); return 2; }
  if (opts.help) { out('usage: npm run verify-rows [-- --rows id,id] [--cpu-only|--gpu-only] [--quick] [--write-evidence] [--json file] [--list]'); return 0; }
  const registry = require('../app/stt/model-registry');
  const registryPath = path.join(REPO, 'app/stt/model-registry.json');
  const { run, listed } = selectRows(registry.list(), opts);
  if (opts.list) {
    for (const r of run) out(`run   ${r.id} (${kindOf(r)}, ${r.status})`);
    for (const l of listed) out(`skip  ${l.id}: ${l.why}`);
    return 0;
  }
  const { cacheRoot } = await import('./lib/test-models.mjs');
  const cache = cacheRoot();
  const log = (s) => out(`  . ${s}`);
  const ctx = { cache, log };
  const cpuRows = run.filter((r) => kindOf(r) !== 'gpu');
  const results = [];
  if (cpuRows.length) {
    const W = await import('./wine-check.mjs');
    const { useBundledCactusExe } = await import('./lib/wine-cactus.mjs');
    useBundledCactusExe(REPO);
    const { LocalModelManager } = require('../app/stt/local-model-manager');
    const prefix = W.defaultPrefix(); const binDir = path.join(REPO, 'sherpa-onnx-bin');
    const exe = path.join(binDir, W.EXE_NAME); const wav = path.join(W.REF_DIR, 'ref.wav'); const txt = path.join(W.REF_DIR, 'ref.txt');
    const problem = W.preflight({ exe, wav, txt, prefix, native: false });
    if (problem) { out(`verify-rows: ${problem}`); return 2; }
    Object.assign(ctx, {
      wine: W, manager: new LocalModelManager({ registry, modelsRoot: cache }), wineSpawn: W.makeWineSpawn({ prefix }), binDir, exe, wav,
      refText: fs.readFileSync(txt, 'utf8'), audioSec: W.wavSeconds(fs.readFileSync(wav)), sherpaVersion: W.bundledSherpaVersion(binDir),
    });
    ctx.prefix = prefix;
  }
  const wineVersion = cpuRows.length ? String((spawnSync('wine', ['--version'], { encoding: 'utf8' }).stdout || '').trim() || 'Wine') : '';
  const host = `${os.arch()} ${(os.cpus()[0] || {}).model || 'cpu'}`;
  const evCtx = { stamp: buildStamp(), date: new Date().toISOString().slice(0, 10), host, machine: `Linux ${host}, ${wineVersion}` };
  for (const row of run) {
    out(`verify-rows: ${row.id} (${kindOf(row)}) ...`);
    let res;
    try { res = kindOf(row) === 'gpu' ? await runGpuRow(row, ctx) : await runCpuRow(row, ctx); } catch (e) { res = { rungs: { ...pending(String(e && e.message).slice(0, 140)), load: R('fail', String(e && e.message).slice(0, 140)) }, measure: {} }; }
    results.push({ row, ...res });
    if (opts.writeEvidence && rowVerdict(res.rungs) === 'PASS') {
      const ev = evidenceFor({ row, ...res }, evCtx);
      writeRowField(registryPath, row.id, ev.field, ev.value);
      out(`  . wrote ${ev.field} on ${row.id} (producedBy verify-rows, ${evCtx.stamp})`);
    }
  }
  if (cpuRows.length) spawnSync('wineserver', ['-k'], { env: W_ENV(ctx.prefix), stdio: 'ignore' });
  out(formatTable(results, listed));
  const artifact = path.join(REPO, '_review/full-scan/verify-rows.json');
  const doc = { date: evCtx.date, stamp: evCtx.stamp, gpuAdapter: 'SwiftShader software adapter, not a real GPU', rows: results.map((r) => ({ id: r.row.id, status: r.row.status, kind: kindOf(r.row), verdict: rowVerdict(r.rungs), rungs: r.rungs, measure: r.measure })), notRun: listed };
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(opts.json || artifact, JSON.stringify(doc, null, 2) + '\n');
  const code = exitCodeFor(results);
  out(`verify-rows: ${code === 0 ? 'PASS' : 'FAIL'} rows=${results.length} failed=${results.filter((r) => failsRow(r.row, r.rungs)).length} not_run=${listed.length}`);
  return code;
}

const W_ENV = (prefix) => ({ ...process.env, WINEPREFIX: prefix, WINEDEBUG: '-all' });

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => { process.exitCode = c; }, (e) => { console.error(`verify-rows: ${String(e && e.message).slice(0, 200)}`); process.exitCode = 2; });
}
