#!/usr/bin/env node
/**
 * `npm run app-check`: chain layer 3. Launches the REAL Electron app headless on this
 * Linux box and drives its real popup DOM (test/app-e2e/app-e2e.test.mjs).
 *
 *   --no-build   do not rebuild dist/ even when renderer sources are newer
 *   --no-shots   do not write _review/full-scan/mockups/app-*.png
 *
 * Needs: node_modules/electron, a built dist/renderer (built here when stale), and for
 * real CPU transcription the Linux sherpa-onnx release (MVP_SHERPA_LINUX_DIR, default the
 * probe copy under /tmp/probe-sherpa) + /usr/bin/ffmpeg. Never touches your desktop (no X).
 * Not part of `npm run gate`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, prerequisites } from './app-check-lib.mjs';

const args = new Set(process.argv.slice(2));
const newest = (dir) => {
  let t = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return t;
};

const popup = path.join(ROOT, 'dist/renderer/popup.html');
const stale = !fs.existsSync(popup) || fs.statSync(popup).mtimeMs < newest(path.join(ROOT, 'app/renderer'));
if (stale && !args.has('--no-build')) {
  console.log('dist/renderer is missing or older than app/renderer: running `npx vite build`');
  const b = spawnSync('npx', ['vite', 'build'], { cwd: ROOT, stdio: 'inherit' });
  if (b.status !== 0) process.exit(b.status || 1);
}
const missing = prerequisites();
if (missing.length) { console.error(`app-check cannot run: ${missing.join(', ')}`); process.exit(2); }

const report = path.join(os.tmpdir(), `mvp-app-check-report-${process.pid}.json`);
const run = spawnSync(process.execPath, ['--test', '--test-reporter=spec', path.join(ROOT, 'test/app-e2e/app-e2e.test.mjs'), path.join(ROOT, 'test/app-e2e/drills.test.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, MVP_APPCHECK_REPORT: report, MVP_APPCHECK_SHOTS: args.has('--no-shots') ? '0' : '1' },
});

try {
  const r = JSON.parse(fs.readFileSync(report, 'utf8'));
  const f = (n) => (typeof n === 'number' ? `${n.toFixed(1)} ms` : String(n));
  console.log('\n== real timings (headless, loopback, scaled model files) ==');
  const t = r.timings;
  console.log(`IPC round trip (median)          ${f(t.ipcRoundTripMs?.median)}`);
  console.log(`model:catalog (median / max)     ${f(t.catalogMs?.median)} / ${f(t.catalogMs?.max)}`);
  console.log(`Settings click -> full list      ${(t.settingsOpenToFullListMs || []).map(f).join(', ')}`);
  console.log(`GPU probes per Settings open     ${t.gpuProbesPerSettingsOpen}   (webgpu:check-availability, ${f(t.gpuProbeIpcMs)} here)`);
  console.log(`list behind an unresponsive saved server   ${f(t.listWithUnresponsiveServerMs)}`);
  console.log(`CPU transcription of the sample  ${f(t.cpuTranscribeMs)}, word overlap ${t.cpuWordOverlap}`);
  console.log('\n== row clicks (start -> row => outcome, one-line status) ==');
  for (const m of r.matrix || []) console.log(`${m.start.padEnd(7)}${m.row.padEnd(26)}${m.outcome.padEnd(15)}${String(m.ms).padStart(5)} ms  ${m.line}`);
  console.log(`\nGPU: ${JSON.stringify(r.gpu)}`);
  if (!args.has('--no-shots')) console.log('screenshots: _review/full-scan/mockups/app-*.png');
} catch { /* the test run failed before writing a report */ }
fs.rmSync(report, { force: true });
process.exit(run.status ?? 1);
