/**
 * Fluid Mini GPU, real path: the real fluid-mini.ts load(), the repo's pinned ORT-Web 1.30.0 `/webgpu`
 * bundle, the registry row's own file keys, a file:// page, in real Electron on a SOFTWARE WebGPU adapter
 * (SwiftShader). It is not a Windows GPU: it proves the EP split, the refusal and the WER, not speed.
 *
 * NOT part of `npm test` (about 11 minutes on a software adapter). Run: node --test test/realpath/fluid-mini.realpath.mjs
 * Nothing skips: a missing model, binary or bundle is a FAILURE. Model files come from the row's pinned source
 * through scripts/lib/test-models.mjs ensureModel (size + sha256 from the registry) into the test cache.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { cacheRoot, ensureModel, planFiles } from '../../scripts/lib/test-models.mjs';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROW_ID = 'webgpu-fluid-speech-mini';
const reg = require('../../app/stt/model-registry');
const ORT_DIR = path.join(REPO, 'node_modules/onnxruntime-web/dist');

test('Fluid Mini GPU row: real loader on real ORT-Web 1.30.0 (software adapter): EP webgpu, WER 0, silence 0 words', { timeout: 3_000_000 }, async () => {
  assert.equal(process.platform, 'linux', 'this rig is Linux + Electron + SwiftShader');
  const row = reg.get(ROW_ID);
  assert.ok(row, `registry row ${ROW_ID}`);
  const ortPkg = JSON.parse(fs.readFileSync(path.join(REPO, 'node_modules/onnxruntime-web/package.json'), 'utf8'));
  assert.equal(ortPkg.version, '1.30.0', 'the pinned ORT-Web');
  for (const p of [path.join(ORT_DIR, 'ort.webgpu.bundle.min.mjs'), path.join(REPO, 'node_modules/electron/dist/electron'), path.join(REPO, 'node_modules/.bin/esbuild')]) {
    assert.ok(fs.existsSync(p), `missing prerequisite ${p}: run npm install`);
  }

  const root = cacheRoot();
  const got = await ensureModel(row, { root });
  assert.equal(got.ok, true, `model files not obtainable: ${got.reason}`);
  const plan = planFiles(row, row.defaultVariant, root);
  const files = {};
  for (const f of reg.filesFor(ROW_ID, row.defaultVariant)) {
    if (!f.key) continue;
    const p = plan.files.find((x) => x.upstream === f.name);
    assert.ok(p && fs.existsSync(p.dest), `${f.name} present`);
    files[f.key] = p.dest;
  }
  assert.deepEqual(Object.keys(files).sort(), ['configUrl', 'decoderUrl', 'encoderDataUrl', 'encoderUrl', 'frontendUrl', 'jointUrl', 'melFiltersUrl', 'tokenizerUrl']);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-fm-realpath-bundle-'));
  try {
    const loader = path.join(work, 'fluid-mini-loader.mjs');
    const b = spawnSync(path.join(REPO, 'node_modules/.bin/esbuild'), ['app/renderer/app/webgpu/loaders/fluid-mini.ts', '--bundle', '--format=esm', '--external:onnxruntime-web', '--external:node:fs', '--external:node:path', `--outfile=${loader}`, '--log-level=error'], { cwd: REPO, encoding: 'utf8' });
    assert.equal(b.status, 0, `esbuild failed: ${b.stderr}`);
    const r = spawnSync(path.join(REPO, 'node_modules/electron/dist/electron'), [
      '--no-sandbox', '--disable-gpu-sandbox', '--ozone-platform=headless', '--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader',
      path.join(REPO, '_review/full-scan/probes/fluid-mini/realpath/main.js'),
    ], { encoding: 'utf8', timeout: 2_900_000, env: { ...process.env, REPO, ORT_DIR, LOADER: loader, FILES: JSON.stringify(files), CLIPS: 'ref,silence' } });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, `no RESULT line (exit ${r.status}, signal ${r.signal}, error ${r.error && r.error.message}); stderr tail: ${String(r.stderr).slice(-600)}; stdout tail: ${String(r.stdout).slice(-300)}`);
    const out = JSON.parse(line.slice(7));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.origin, 'file:', 'the page is a file:// page, as in the app');
    assert.equal(out.ortVersion, '1.30.0');
    assert.deepEqual(out.wasmRefusal, { ok: false, code: 'model-unavailable' });
    assert.equal(out.createsAfterRefusal, 0, 'the refusal created no session');
    assert.deepEqual(out.eps, ['webgpu', 'webgpu', 'wasm', 'wasm']);
    assert.equal(out.maxConcurrentCreates, 1);
    // ORT-Web 1.30.0 sets no ort.env.webgpu.device when handed one; the loader's warmup device-work proof made this load succeed.
    assert.deepEqual(out.modelEps, { frontend: 'webgpu', encoder: 'webgpu', decoder: 'wasm', joint: 'wasm' });
    assert.equal(out.clips.ref.encoderOnWebgpu, 1);
    assert.equal(out.clips.ref.wer, 0);
    assert.ok(out.clips.ref.words > 0);
    assert.equal(out.clips.silence.words, 0);
    console.log(`realpath (software adapter, not a GPU): load ${out.loadMs} ms, ref wer ${out.clips.ref.wer}, ref rtf ${out.clips.ref.rtf}, silence words ${out.clips.silence.words}`);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
