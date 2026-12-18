#!/usr/bin/env node
/**
 * Headless check of the `--gpu-lab` path on the SwiftShader rig: SOFTWARE adapter, proves the code path and the report
 * shape, NOT a real GPU. Runs the ladder with --software --no-v2 over the given rows (default whistle-fp32), 3 cycles of whistle-fp32,
 * then checks: the RESULT line, the JSON schema, the software label, and that the report holds no transcript text.
 *   node scripts/gpu-lab-check.mjs [--rows a,b] [--cycles N]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

export function checkReport(rep, refText) {
  const problems = [];
  if (rep.schema !== 'mvp-gpu-lab/1') problems.push('schema missing');
  if (!rep.software || !/SOFTWARE/.test(rep.label)) problems.push('report is not labelled software');
  for (const k of ['1-probe', '2-control', '3-v2-ort130', '4-differential', '5-rows', '6-cycles']) if (!rep.steps[k]) problems.push(`step ${k} missing`);
  const blob = JSON.stringify(rep).toLowerCase();
  const words = String(refText).toLowerCase().split(/\s+/).filter(Boolean);
  for (let i = 0; i + 5 <= words.length; i++) if (blob.includes(words.slice(i, i + 5).join(' '))) { problems.push('report contains 5 consecutive reference words (transcript text)'); break; }
  return problems;
}

export function main(argv = process.argv.slice(2)) {
  const get = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-gpu-lab-check-'));
  const r = spawnSync(process.execPath, [path.join(HERE, 'gpu-lab.mjs'), '--software', '--no-v2', '--rows', get('--rows', 'whistle-fp32'), '--cycles', get('--cycles', '3'), '--cycle-row', get('--cycle-row', 'whistle-fp32'), '--out', out],
    { encoding: 'utf8', timeout: 3 * 3600 * 1000, maxBuffer: 1 << 26 });
  process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) { console.error(`gpu-lab-check: no RESULT line (exit ${r.status})`); return 1; }
  const { jsonPath } = JSON.parse(line.slice(7));
  const rep = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const problems = checkReport(rep, fs.readFileSync(path.join(REPO, 'test/fixtures/wine-ref/ref.txt'), 'utf8'));
  for (const p of problems) console.error(`gpu-lab-check: ${p}`);
  console.log(problems.length ? 'gpu-lab-check: FAIL' : `gpu-lab-check: report shape OK (software adapter; step results as printed above, ladder exit ${r.status})`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
