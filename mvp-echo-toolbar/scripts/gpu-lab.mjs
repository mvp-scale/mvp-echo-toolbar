#!/usr/bin/env node
/**
 * `npm run gpu-lab -- [options]`: the first-real-GPU ladder (a4.md section E5), one command.
 * Bundles app/renderer/app/webgpu/gpu-lab.ts, then runs scripts/gpu-lab-rig/main.js (-> app/main/gpu-lab.js) in Electron. Prints ONE markdown table
 * and writes one JSON + one .md under <userData>/gpu-lab (or --out). Paste the printed table back.
 *
 *   --ort-control-dir <dir>   a dist dir of a known-good ORT-Web (e.g. 1.24.1) for the step-2 control; omitted = "control not run"
 *   --models-dir <dir>        where the model files are (default: MVP_TEST_MODELS_DIR or ~/.cache/mvp-echo-test-models)
 *   --rows redux,whistle-fp16,whistle-fp32,fluid-mini,cohere   subset of step 5
 *   --cycles N  --cycle-row key   step 6 (default 10)
 *   --no-v2                   skip steps 2-4 (v2 takes tens of minutes on a software adapter)
 *   --software                SwiftShader software adapter (own tests only; the report is labelled software)
 *   --no-force-gpu            do not pass --force_high_performance_gpu (documented for Electron, untested for WebGPU)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function electronFlags({ software, forceGpu }) {
  const base = ['--no-sandbox'];
  if (software) return [...base, '--disable-gpu-sandbox', '--ozone-platform=headless', '--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];
  return forceGpu ? [...base, '--force_high_performance_gpu'] : base;
}

export function main(argv = process.argv.slice(2)) {
  const software = argv.includes('--software');
  const forceGpu = !argv.includes('--no-force-gpu');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-gpu-lab-bundle-'));
  try {
    const esbuild = path.join(REPO, 'node_modules/.bin/esbuild');
    const electron = path.join(REPO, 'node_modules/electron/dist/electron');
    const bundle = path.join(work, 'gpu-lab.mjs');
    const b = spawnSync(esbuild, [path.join(REPO, 'app/renderer/app/webgpu/gpu-lab.ts'), '--bundle', '--format=esm', '--external:onnxruntime-web', '--external:node:*', `--outfile=${bundle}`, '--log-level=error'], { encoding: 'utf8' });
    if (b.status !== 0) { console.error(`gpu-lab: esbuild failed: ${String(b.stderr).slice(0, 400)}`); return 2; }
    const r = spawnSync(electron, [...electronFlags({ software, forceGpu }), path.join(REPO, 'scripts/gpu-lab-rig/main.js'), '--gpu-lab', ...argv],
      { stdio: 'inherit', env: { ...process.env, MVP_GPU_LAB_BUNDLE: bundle } });
    return r.status ?? 1;
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
