#!/usr/bin/env node
/**
 * eval-models: harness skeleton (_review/reports/FULL_SCAN_PLAN.md "The harness", plan §6 P4).
 *
 *   node scripts/eval-models.mjs --manifest <json> --transcriber <module.mjs> --models a,b [--out <csv>] [--commit <sha>]
 *   node scripts/eval-models.mjs --self-test
 *
 * Manifest: {"clips":[{"id":"c01","audio":"path.wav","reference":"hand-checked text","durationSec":5.1}]}
 *   (`reference` may be replaced by `referenceFile`; `durationSec` is optional and enables rtf.)
 * Transcriber module: `export default async function ({model, clip}) { return {text} }`.
 *   The harness feeds it the clip as given (raw audio, no filtering) and keeps ONLY the metrics.
 *
 * CSV columns: model, clip, status, wer_norm, wer_strict, ref_words, seconds, rtf, commit
 *   wer_norm   = case- and punctuation-insensitive; wer_strict = as written.
 * Privacy: the CSV, stdout and stderr carry ids, numbers and the commit sha only. Neither the
 * transcript, the reference, nor any error message from the transcriber is ever written.
 * Node built-ins only.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CSV_HEADER = ['model', 'clip', 'status', 'wer_norm', 'wer_strict', 'ref_words', 'seconds', 'rtf', 'commit'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function normalise(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'\s]+/gu, ' ')
    .replace(/(^|\s)'+|'+(?=\s|$)/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

export function strictWords(s) {
  return String(s).split(/\s+/).filter(Boolean);
}

/** Word error rate = word edit distance / reference length. null when the reference is empty. */
export function wer(refWords, hypWords) {
  if (!refWords.length) return null;
  let prev = Array.from({ length: hypWords.length + 1 }, (_, i) => i);
  for (let i = 1; i <= refWords.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hypWords.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (refWords[i - 1] === hypWords[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[hypWords.length] / refWords.length;
}

const num = (v, d = 4) => (v === null || v === undefined || Number.isNaN(v) ? '' : Number(v.toFixed(d)).toString());

export function toCsv(rows) {
  const lines = [CSV_HEADER.join(',')];
  for (const r of rows) lines.push(CSV_HEADER.map((h) => r[h] ?? '').join(','));
  return `${lines.join('\n')}\n`;
}

export function loadManifest(path) {
  const m = JSON.parse(readFileSync(path, 'utf8'));
  const base = dirname(resolve(path));
  const clips = (m.clips || []).map((c) => {
    const clip = { ...c };
    if (clip.audio && !isAbsolute(clip.audio)) clip.audio = join(base, clip.audio);
    if (clip.reference === undefined && clip.referenceFile) {
      clip.reference = readFileSync(isAbsolute(clip.referenceFile) ? clip.referenceFile : join(base, clip.referenceFile), 'utf8');
    }
    return clip;
  });
  return { clips };
}

export function gitCommit() {
  try { return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return 'unknown'; }
}

/**
 * Run every model over every clip.
 * @returns {Promise<{rows: object[], summary: object[]}>} rows hold metrics only.
 */
export async function runEval({ manifest, models, transcribe, commit, now = () => performance.now() }) {
  const rows = [];
  for (const model of models) {
    for (const clip of manifest.clips) {
      const row = { model, clip: clip.id, status: 'ok', wer_norm: '', wer_strict: '', ref_words: '', seconds: '', rtf: '', commit };
      const t0 = now();
      let res = null;
      try { res = await transcribe({ model, clip }); } catch { row.status = 'error'; }
      const secs = (now() - t0) / 1000;
      row.seconds = num(secs, 3);
      if (row.status === 'ok') {
        if (!res || typeof res.text !== 'string') row.status = 'error';
        else {
          const ref = String(clip.reference ?? '');
          const rn = normalise(ref);
          row.ref_words = rn.length;
          row.wer_norm = num(wer(rn, normalise(res.text)));
          row.wer_strict = num(wer(strictWords(ref), strictWords(res.text)));
          if (clip.durationSec > 0) row.rtf = num(secs / clip.durationSec);
        }
      }
      rows.push(row);
    }
  }
  return { rows, summary: summarise(rows) };
}

export function summarise(rows) {
  const by = new Map();
  for (const r of rows) {
    const s = by.get(r.model) || { model: r.model, clips: 0, errors: 0, werSum: 0, werN: 0, secSum: 0 };
    s.clips++;
    if (r.status !== 'ok') s.errors++;
    else {
      if (r.wer_norm !== '') { s.werSum += Number(r.wer_norm); s.werN++; }
      s.secSum += Number(r.seconds);
    }
    by.set(r.model, s);
  }
  return [...by.values()].map((s) => ({
    model: s.model,
    clips: s.clips,
    errors: s.errors,
    mean_wer_norm: s.werN ? Number((s.werSum / s.werN).toFixed(4)) : null,
    mean_seconds: s.clips - s.errors ? Number((s.secSum / (s.clips - s.errors)).toFixed(3)) : null,
  }));
}

function summaryText(summary) {
  const lines = ['model | clips | errors | mean_wer_norm | mean_seconds'];
  for (const s of summary) lines.push(`${s.model} | ${s.clips} | ${s.errors} | ${s.mean_wer_norm ?? '-'} | ${s.mean_seconds ?? '-'}`);
  return `${lines.join('\n')}\n`;
}

/** Built-in check with a fake transcriber; touches no audio and no network. */
export async function selfTest(deps = {}) {
  const manifest = {
    clips: [
      { id: 'clip-a', reference: 'the quick brown fox', durationSec: 2 },
      { id: 'clip-b', reference: 'Hello, World!', durationSec: 1 },
    ],
  };
  // good model: exact; bad model: drops one word of the first clip.
  const fake = async ({ model, clip }) => {
    if (model === 'fake-bad' && clip.id === 'clip-a') return { text: 'the quick fox' };
    if (model === 'fake-throws') throw new Error(`secret ${clip.reference}`);
    return { text: clip.reference };
  };
  let t = 0;
  const { rows, summary } = await runEval({
    manifest, models: ['fake-good', 'fake-bad', 'fake-throws'], transcribe: fake, commit: 'selftest', now: () => (t += 500),
  });
  const csv = toCsv(rows);
  const problems = [];
  const get = (m, c) => rows.find((r) => r.model === m && r.clip === c);
  if (get('fake-good', 'clip-a').wer_norm !== '0') problems.push('exact transcript should score 0');
  if (get('fake-bad', 'clip-a').wer_norm !== '0.25') problems.push('one missing word of four should score 0.25');
  if (get('fake-throws', 'clip-a').status !== 'error') problems.push('a throwing transcriber should be recorded as error');
  if (get('fake-good', 'clip-b').wer_strict !== '0') problems.push('strict WER should be 0 for identical text');
  if (!summary.find((s) => s.model === 'fake-throws' && s.errors === 2)) problems.push('summary should count errors');
  for (const word of ['quick', 'Hello', 'secret', 'brown']) if (csv.includes(word)) problems.push(`CSV leaked text (${word})`);
  if (!csv.startsWith(CSV_HEADER.join(','))) problems.push('CSV header wrong');
  return { ok: problems.length === 0, problems, csv };
}

export async function main(argv, deps = {}) {
  const out = deps.out || ((s) => process.stdout.write(s));
  const err = deps.err || ((s) => process.stderr.write(s));
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') opt.selfTest = true;
    else if (['--manifest', '--transcriber', '--models', '--out', '--commit'].includes(a)) {
      if (argv[i + 1] === undefined) { err(`${a} needs a value\n`); return 2; }
      opt[a.slice(2)] = argv[++i];
    } else { err(`unknown argument ${a}\n`); return 2; }
  }
  if (opt.selfTest) {
    const r = await selfTest();
    if (!r.ok) { err(`self-test FAILED: ${r.problems.join('; ')}\n`); return 1; }
    out('self-test ok\n');
    return 0;
  }
  if (!opt.manifest || !opt.transcriber || !opt.models) {
    err('usage: eval-models --manifest <json> --transcriber <module.mjs> --models a,b [--out csv] [--commit sha] | --self-test\n');
    return 2;
  }
  try {
    const manifest = loadManifest(opt.manifest);
    const models = opt.models.split(',').map((s) => s.trim()).filter(Boolean);
    const ids = [...models, ...manifest.clips.map((c) => c.id)];
    if (!manifest.clips.length || !models.length || ids.some((id) => !ID_RE.test(String(id)))) {
      err('manifest needs clips, and every model and clip id must match [A-Za-z0-9_.-]\n');
      return 2;
    }
    const mod = await import(pathToFileURL(resolve(opt.transcriber)).href);
    if (typeof mod.default !== 'function') { err('transcriber module must default-export a function\n'); return 2; }
    const { rows, summary } = await runEval({ manifest, models, transcribe: mod.default, commit: opt.commit || gitCommit() });
    const csv = toCsv(rows);
    if (opt.out) writeFileSync(opt.out, csv); else out(csv);
    err(summaryText(summary));
    return rows.some((r) => r.status !== 'ok') ? 1 : 0;
  } catch (e) {
    // Message may come from user modules; report the class only so no text can leak.
    err(`eval failed (${e?.name || 'Error'})\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
