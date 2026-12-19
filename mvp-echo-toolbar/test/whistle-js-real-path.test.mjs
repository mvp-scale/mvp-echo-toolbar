/**
 * The shipped whistle-js load() on the real path, on a SOFTWARE WebGPU adapter (SwiftShader): the same
 * loader source, the ORT-Web /webgpu bundle from node_modules (must be 1.30.0), a file:// page, the
 * app's loopback model server, and the load spec the app builds from the registry row
 * webgpu-whistle-gpu. Asserts the encoder really ran on webgpu, WER on the reference clip, 0 words on
 * silence, fp16 refused without shader-f16. Fails (never skips) when Electron, SwiftShader or the model
 * files are unavailable. Not a Windows GPU. Never prints transcript text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { whistleFiles } from '../testkit/whistle-models.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON = path.join(REPO, 'node_modules/electron/dist/electron');
const ESBUILD = path.join(REPO, 'node_modules/.bin/esbuild');

test('shipped loader on the file:// + loopback + ORT 1.30.0 /webgpu path (SwiftShader, software)', { timeout: 900000, skip: process.platform !== 'linux' || !fs.existsSync(path.join(REPO, '_review/full-scan/probes/whistle-gpu/real-path/main.js')) }, async () => {
  assert.ok(fs.existsSync(ELECTRON), `electron binary missing: ${ELECTRON} (npm install)`);
  assert.ok(fs.existsSync(ESBUILD), `esbuild missing: ${ESBUILD} (npm install)`);
  const { dir } = await whistleFiles('fp32'); // fails when the files cannot be fetched and verified
  await whistleFiles('fp16');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-whistle-rig-'));
  try {
    const loader = path.join(work, 'whistle-loader.mjs');
    const b = spawnSync(ESBUILD, [path.join(REPO, 'app/renderer/app/webgpu/loaders/whistle-js.ts'), '--bundle', '--format=esm', '--external:onnxruntime-web', `--outfile=${loader}`, '--log-level=error'], { encoding: 'utf8' });
    assert.equal(b.status, 0, `esbuild failed: ${b.stderr}`);
    const rig = path.join(REPO, '_review/full-scan/probes/whistle-gpu/real-path/main.js');
    const r = spawnSync(ELECTRON, ['--no-sandbox', '--disable-gpu-sandbox', '--ozone-platform=headless', '--enable-unsafe-webgpu',
      '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader', rig],
      { encoding: 'utf8', timeout: 800000, env: { ...process.env, MVP_RIG_LOADER: loader, MVP_RIG_CACHE: dir, MVP_RIG_OUT: path.join(work, 'page') } });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, `rig printed no RESULT (exit ${r.status}, signal ${r.signal})`);
    const o = JSON.parse(line.slice(7));
    assert.equal(o.ok, true, `rig failed: ${o.err || JSON.stringify(o.refusal)}`);
    assert.equal(o.origin, 'file:', 'page origin');
    assert.equal(o.ortVersion, '1.30.0', 'the pinned ORT-Web version');
    assert.deepEqual(o.eps, ['webgpu', 'wasm'], 'execution providers asked, in order (fp16 was refused before any session)');
    assert.deepEqual(o.executionProviders, { encoder: 'webgpu', decoder: 'wasm' });
    // ORT-Web 1.30.0 sets no ort.env.webgpu.device when handed one (observed false here); the loader's own warmup proof
    // (assertSessionOnDevice: the helper device saw buffers and submits) is what made this load succeed.
    assert.equal(o.encoderPrecision, 'fp32');
    assert.equal(o.fp16.ok, false);
    assert.equal(o.fp16.code, 'model-unavailable', 'no shader-f16 on SwiftShader');
    assert.ok(o.wer <= 0.16, `WER on the reference clip ${o.wer} (lane D measured 0 on this clip, 0.160 pooled)`);
    assert.ok(o.words > 0);
    assert.equal(o.silenceWords, 0, 'words on silence');
    assert.deepEqual([o.diff.ran, o.diff.same], [true, true], 'differential canary: default vs adapter-max limits give the same text (software adapter)');
    console.log(`# real-path (SwiftShader, software): loadMs=${o.loadMs} wer=${o.wer} words=${o.words} silenceWords=${o.silenceWords} rtf=${o.rtf}`);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
