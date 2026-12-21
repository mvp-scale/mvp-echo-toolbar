// Deterministic Whistle GPU model files for tests and the rig. No ~/.cache, no silent skip.
// Files come from the shipped registry row `webgpu-whistle-gpu` (pinned HF revision, size and
// sha256 from the registry) into an OS-temp cache; a missing file that cannot be fetched THROWS.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ensureModel, planFiles } from '../scripts/lib/test-models.mjs';

const require = createRequire(import.meta.url);
export const ROW_ID = 'webgpu-whistle-gpu';
// One folder per test process: the test runner starts each file in its own process, and two writers to one
// folder delete each other's .part files (seen on the Windows runner). MVP_WHISTLE_TEST_CACHE still wins.
export const CACHE = process.env.MVP_WHISTLE_TEST_CACHE || path.join(os.tmpdir(), `mvp-echo-whistle-gpu-models-${process.pid}`);
// The per-process folder is ours alone: remove it when the process ends. An explicit MVP_WHISTLE_TEST_CACHE is the caller's.
if (!process.env.MVP_WHISTLE_TEST_CACHE) process.on('exit', () => { try { fs.rmSync(CACHE, { recursive: true, force: true }); } catch { /* best effort */ } });

export function registryRow() {
  const row = require('../app/stt/model-registry').get(ROW_ID);
  if (!row) throw new Error(`registry has no row ${ROW_ID}`);
  return row;
}

/** Returns {dir, files: {packUrl, encoderUrl, decoderUrl -> absolute path}, names}. Throws if anything is missing. */
export async function whistleFiles(variant = 'fp32', log = () => {}) {
  const row = registryRow();
  const got = await ensureModel(row, { root: CACHE, variant, log });
  if (!got.ok) throw new Error(`whistle test files unavailable (${ROW_ID}/${variant}): ${got.reason}`);
  const plan = planFiles(row, variant, CACHE);
  const files = {};
  for (const f of row.variants[variant].files) {
    const p = plan.files.find((x) => x.upstream === f.name);
    files[f.key] = p.dest;
  }
  return { dir: CACHE, files, row };
}

// Published .onnx.data files (test reference only; the app never downloads them). sha256 from the
// HF API at the pinned revision (V 2026-12-17). Fetched into CACHE, verified, FAIL when unobtainable.
import crypto from 'node:crypto';
const REV = '14fc92cb09ad5c271fe9a4ec4be70274790050d2';
const DATA = {
  'encoder.onnx.data': ['8fd06fd50ef2972808ec1a15e206a2b9fd2a73e3a2f9c1fa3f137b163c4f332f', 72119172],
  'decoder.onnx.data': ['222af8eda1e19756d38bbd5edd469630ffa67a4dd4ea4df6526e001bc032415d', 73005472],
  'encoder_fp16.onnx.data': ['91cf8c404c500e4e36e0c2ed9bb617e1d201875f7fe2eeb908bc81c0b9ff43ff', 36063682],
};
export async function publishedData(name) {
  const [sha, bytes] = DATA[name] || [];
  if (!sha) throw new Error(`no pinned hash for ${name}`);
  const dest = path.join(CACHE, `published__${name}`);
  const ok = () => { try { return fs.statSync(dest).size === bytes && crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex') === sha; } catch { return false; } };
  if (ok()) return dest;
  fs.mkdirSync(CACHE, { recursive: true });
  const res = await fetch(`https://huggingface.co/mrfakename/whistle-ONNX/resolve/${REV}/onnx/${name}`);
  if (!res.ok) throw new Error(`published ${name}: HTTP ${res.status}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  if (!ok()) throw new Error(`published ${name}: sha256/size mismatch after download`);
  return dest;
}
