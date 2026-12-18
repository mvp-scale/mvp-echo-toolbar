/**
 * ONNX Runtime's wasm is served from the build, not a CDN. These pin the config
 * helper: which package the files come from (the one parakeet.js nests, the same
 * build as the JS), where they land, and where the worker looks for them.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { findOrtPackage, ortCopyPlan, copyOrtAssets, ortAlias, pinnedOrtVersion } = await import('../vite-ort-assets.ts');
const { ORT_ASSET_DIR, ORT_WASM_FILES, ortWasmPaths, applyOrtWasmPaths, isLocalOrtUrl, requireLocalOrtWasmPaths, assertOrtWasmPathsLocal } = await import('../app/renderer/app/webgpu/ort-wasm.ts');

// npm may nest ORT under parakeet.js or hoist it (CI's unpinned install hoists): use whichever the code finds.
const NESTED = findOrtPackage(ROOT).dir;
const nestedPkg = JSON.parse(fs.readFileSync(path.join(NESTED, 'package.json'), 'utf8'));

const PIN = '1.30.0';
function fakeRoot(topVersion, nestedVersion, pin = PIN) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ort-root-'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pin === null ? {} : { overrides: { 'onnxruntime-web': pin } }));
  const put = (dir, version) => {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
    for (const f of ORT_WASM_FILES) fs.writeFileSync(path.join(dir, 'dist', f), `${version}:${f}`);
  };
  if (topVersion) put(path.join(root, 'node_modules', 'onnxruntime-web'), topVersion);
  if (nestedVersion) put(path.join(root, 'node_modules', 'parakeet.js', 'node_modules', 'onnxruntime-web'), nestedVersion);
  return root;
}

describe('which package the files come from: only the pinned version', () => {
  test('the pin is read from package.json overrides and must be one exact version', () => {
    assert.strictEqual(pinnedOrtVersion(fakeRoot(PIN, null)), PIN);
    assert.throws(() => pinnedOrtVersion(fakeRoot(PIN, null, '^1.30.0')), /exact version/);
    assert.throws(() => pinnedOrtVersion(fakeRoot(PIN, null, null)), /exact version/);
  });

  test('a stale nested copy is NOT preferred: the pinned top-level copy wins', () => {
    const root = fakeRoot(PIN, '1.24.1');
    assert.strictEqual(findOrtPackage(root).version, PIN);
    assert.ok(ortCopyPlan(root).files.every((f) => !f.from.includes('parakeet.js')));
  });

  test('the nested copy is used when it is the pinned one', () => {
    const root = fakeRoot(null, PIN);
    assert.ok(ortCopyPlan(root).files.every((f) => f.from.includes(path.join('parakeet.js', 'node_modules'))));
  });

  test('a copy at any other version is an error naming what was found, never a quiet fallback', () => {
    assert.throws(() => findOrtPackage(fakeRoot('1.31.1', null)), /1\.30\.0 is pinned but not installed .*1\.31\.1/);
    assert.throws(() => findOrtPackage(fakeRoot('1.31.1', '1.24.1')), /pinned but not installed/);
  });

  test('no package is an error that names where it looked', () => {
    assert.throws(() => findOrtPackage(fakeRoot(null, null)), /onnxruntime-web 1\.30\.0 not found \(looked in: .*parakeet\.js/);
  });

  test('a package missing one of the files fails the plan, naming it', () => {
    const root = fakeRoot(null, PIN);
    fs.rmSync(path.join(root, 'node_modules', 'parakeet.js', 'node_modules', 'onnxruntime-web', 'dist', ORT_WASM_FILES[1]));
    assert.throws(() => ortCopyPlan(root), new RegExp(ORT_WASM_FILES[1].replace(/\./g, '\\.')));
  });
});

describe('the real install', () => {
  test('the installed copy is exactly the pin in package.json', () => {
    assert.strictEqual(nestedPkg.version, pinnedOrtVersion(ROOT));
  });

  test('the copy source is the nested package, and its version is the one parakeet.js imports', () => {
    const pkg = findOrtPackage(ROOT);
    assert.strictEqual(pkg.dir, NESTED);
    assert.strictEqual(ortCopyPlan(ROOT).version, nestedPkg.version);
    // The JS bundle the app runs is this package's, so its wasm must be too.
    const bundle = fs.readFileSync(pkg.entry, 'utf8');
    assert.ok(bundle.includes(`"${nestedPkg.version}"`), 'the bundle carries the package version');
  });

  test('the alias sends onnxruntime-web to that same package entry, and the entry exists', () => {
    const alias = ortAlias(ROOT);
    assert.ok(alias.find.test('onnxruntime-web'));
    assert.ok(!alias.find.test('onnxruntime-web/webgpu'));
    // VERDICT-3.2.3 s2: the native WebGPU EP (Asyncify build), not the JSEP default bundle.
    assert.strictEqual(alias.replacement, path.join(NESTED, 'dist', 'ort.webgpu.bundle.min.mjs'));
    assert.ok(fs.existsSync(alias.replacement));
  });

  test('the files the bundle asks for are in the copy list', () => {
    const bundle = fs.readFileSync(findOrtPackage(ROOT).entry, 'utf8');
    assert.ok(path.basename(findOrtPackage(ROOT).entry).startsWith('ort.webgpu.'), 'the entry is the /webgpu one');
    const asked = new Set(bundle.match(/ort-wasm-simd-threaded[a-z.]*\.(?:wasm|mjs)/g));
    for (const f of ORT_WASM_FILES) assert.ok(asked.has(f), `${f} is named by the bundle`);
    assert.ok(ORT_WASM_FILES.some((f) => f.endsWith('.wasm')));
  });

  test('the file names are the Asyncify pair, never the JSEP one', () => {
    assert.deepStrictEqual([...ORT_WASM_FILES], [
      'ort-wasm-simd-threaded.asyncify.mjs',
      'ort-wasm-simd-threaded.asyncify.wasm',
    ]);
    assert.ok(!ORT_WASM_FILES.some((f) => f.includes('jsep')));
  });

  test('copyOrtAssets writes byte-identical files under assets/ort', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ort-out-'));
    const written = copyOrtAssets(ROOT, out);
    assert.strictEqual(written.length, ORT_WASM_FILES.length);
    for (const name of ORT_WASM_FILES) {
      const dest = path.join(out, ORT_ASSET_DIR, name);
      assert.strictEqual(fs.statSync(dest).size, fs.statSync(path.join(NESTED, 'dist', name)).size);
    }
    const wasm = ORT_WASM_FILES.find((f) => f.endsWith('.wasm'));
    const a = fs.readFileSync(path.join(out, ORT_ASSET_DIR, wasm));
    const b = fs.readFileSync(path.join(NESTED, 'dist', wasm));
    assert.ok(a.equals(b));
  });
});

describe('where the worker looks', () => {
  test('built: a sibling ort/ folder of the worker chunk, under file:// or http', () => {
    assert.strictEqual(ortWasmPaths('file:///C:/app/dist/renderer/assets/inference-worker-abc.js'),
      'file:///C:/app/dist/renderer/assets/ort/');
    assert.strictEqual(ortWasmPaths('http://localhost:5175/assets/inference-worker-abc.js'),
      'http://localhost:5175/assets/ort/');
  });

  test('dev: the origin-root folder the vite plugin serves', () => {
    assert.strictEqual(ortWasmPaths('http://localhost:5175/app/webgpu/inference-worker.ts?worker_file&type=module'),
      `http://localhost:5175/${ORT_ASSET_DIR}/`);
  });

  test('ends with a slash (ORT appends the file name) and never names a CDN', () => {
    for (const href of ['file:///x/assets/w.js', 'http://localhost:5175/src/w.ts']) {
      const p = ortWasmPaths(href);
      assert.ok(p.endsWith('/'));
      assert.ok(!/jsdelivr|cdn|https:/.test(p));
    }
  });

  test('an unknown or bad worker url yields nothing, and nothing is applied', () => {
    assert.strictEqual(ortWasmPaths(undefined), undefined);
    assert.strictEqual(ortWasmPaths('not a url'), undefined);
    const ort = { env: { wasm: { wasmPaths: 'x' } } };
    assert.strictEqual(applyOrtWasmPaths(ort, undefined), undefined);
    assert.strictEqual(ort.env.wasm.wasmPaths, 'x');
    assert.strictEqual(applyOrtWasmPaths(null, 'y/'), undefined);
  });

  test('applyOrtWasmPaths overwrites whatever was set (parakeet.js only fills in when empty)', () => {
    const ort = { env: { wasm: { wasmPaths: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1/dist/' } } };
    assert.strictEqual(applyOrtWasmPaths(ort, 'file:///a/assets/ort/'), 'file:///a/assets/ort/');
    assert.strictEqual(ort.env.wasm.wasmPaths, 'file:///a/assets/ort/');
  });
});

describe('the build is wired to it', () => {
  const config = fs.readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
  test('vite.config.ts registers the plugin and the alias', () => {
    assert.match(config, /ortAssetsPlugin\(__dirname\)/);
    assert.match(config, /ortAlias\(__dirname\)/);
  });
  test('vite emits the one wasm copy where wasmPaths points, not a hashed second one', () => {
    assert.match(config, /endsWith\('\.wasm'\)\s*\?\s*`\$\{ORT_ASSET_DIR\}\/\[name\]\[extname\]`/);
    assert.strictEqual(config.match(/assetFileNames: pinOrtWasm/g).length, 2, 'main build and worker build');
  });
  test('the worker sets the path before loading, from the helper', () => {
    const worker = fs.readFileSync(path.join(ROOT, 'app/renderer/app/webgpu/inference-worker.ts'), 'utf8');
    assert.match(worker, /await pointOrtAtLocalWasm\(\);\s+const loss/);
    assert.match(worker, /requireLocalOrtWasmPaths\(/);
  });
});

describe('no CDN, ever', () => {
  test('isLocalOrtUrl: file and loopback only', () => {
    for (const ok of ['file:///C:/app/assets/ort/', 'http://localhost:5175/assets/ort/', 'http://127.0.0.1:9/x/']) assert.ok(isLocalOrtUrl(ok), ok);
    for (const bad of ['https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/', 'https://example.com/', 'http://192.168.1.4/x/', '', undefined, 'not a url']) assert.ok(!isLocalOrtUrl(bad), String(bad));
  });

  test('requireLocalOrtWasmPaths sets the local folder, and throws instead of carrying on', () => {
    const ort = { env: { wasm: {} } };
    assert.strictEqual(requireLocalOrtWasmPaths(ort, 'file:///a/assets/w.js'), 'file:///a/assets/ort/');
    assert.strictEqual(ort.env.wasm.wasmPaths, 'file:///a/assets/ort/');
    assert.throws(() => requireLocalOrtWasmPaths({ env: { wasm: {} } }, undefined), /no CDN fallback/);
    assert.throws(() => requireLocalOrtWasmPaths({ env: { wasm: {} } }, 'not a url'), /no CDN fallback/);
    assert.throws(() => requireLocalOrtWasmPaths({ env: { wasm: {} } }, 'https://cdn.jsdelivr.net/assets/w.js'), /not local/);
    assert.throws(() => requireLocalOrtWasmPaths({}, 'file:///a/assets/w.js'), /no env\.wasm/);
    assert.throws(() => requireLocalOrtWasmPaths(null, 'file:///a/assets/w.js'), /no env\.wasm/);
  });

  test('assertOrtWasmPathsLocal catches the parakeet.js jsdelivr default (and an unset folder)', () => {
    assert.throws(() => assertOrtWasmPathsLocal({ env: { wasm: { wasmPaths: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.24.1/dist/' } } }), /jsdelivr/);
    assert.throws(() => assertOrtWasmPathsLocal({ env: { wasm: {} } }), /unset/);
    assert.doesNotThrow(() => assertOrtWasmPathsLocal({ env: { wasm: { wasmPaths: 'file:///a/assets/ort/' } } }));
  });

  test('the worker uses the loud helper, never the quiet one, and parakeet-js.ts re-checks after the load', () => {
    const worker = fs.readFileSync(path.join(ROOT, 'app/renderer/app/webgpu/inference-worker.ts'), 'utf8');
    assert.match(worker, /requireLocalOrtWasmPaths\(/);
    assert.doesNotMatch(worker, /could not set the local ORT wasm path/);
    const loader = fs.readFileSync(path.join(ROOT, 'app/renderer/app/webgpu/loaders/parakeet-js.ts'), 'utf8');
    assert.match(loader, /assertOrtWasmPathsLocal\(/);
  });
});
