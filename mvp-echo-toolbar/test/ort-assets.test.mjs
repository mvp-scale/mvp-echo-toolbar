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
const { findOrtPackage, ortCopyPlan, copyOrtAssets, ortAlias } = await import('../vite-ort-assets.ts');
const { ORT_ASSET_DIR, ORT_WASM_FILES, ortWasmPaths, applyOrtWasmPaths } = await import('../app/renderer/app/webgpu/ort-wasm.ts');

// npm may nest ORT under parakeet.js or hoist it (CI's unpinned install hoists): use whichever the code finds.
const NESTED = findOrtPackage(ROOT).dir;
const nestedPkg = JSON.parse(fs.readFileSync(path.join(NESTED, 'package.json'), 'utf8'));

function fakeRoot(withTop, withNested) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ort-root-'));
  const put = (dir, version) => {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
    for (const f of ORT_WASM_FILES) fs.writeFileSync(path.join(dir, 'dist', f), `${version}:${f}`);
  };
  if (withTop) put(path.join(root, 'node_modules', 'onnxruntime-web'), 'top');
  if (withNested) put(path.join(root, 'node_modules', 'parakeet.js', 'node_modules', 'onnxruntime-web'), 'nested');
  return root;
}

describe('which package the files come from', () => {
  test('the one nested under parakeet.js wins over a top-level copy', () => {
    const root = fakeRoot(true, true);
    assert.strictEqual(findOrtPackage(root).version, 'nested');
    assert.ok(ortCopyPlan(root).files.every((f) => f.from.includes(path.join('parakeet.js', 'node_modules'))));
  });

  test('a top-level copy is used when nothing is nested', () => {
    assert.strictEqual(findOrtPackage(fakeRoot(true, false)).version, 'top');
  });

  test('no package is an error that names where it looked', () => {
    assert.throws(() => findOrtPackage(fakeRoot(false, false)), /onnxruntime-web not found \(looked in: .*parakeet\.js/);
  });

  test('a package missing one of the files fails the plan, naming it', () => {
    const root = fakeRoot(false, true);
    fs.rmSync(path.join(root, 'node_modules', 'parakeet.js', 'node_modules', 'onnxruntime-web', 'dist', ORT_WASM_FILES[1]));
    assert.throws(() => ortCopyPlan(root), new RegExp(ORT_WASM_FILES[1].replace(/\./g, '\\.')));
  });
});

describe('the real install', () => {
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
    assert.strictEqual(alias.replacement, path.join(NESTED, 'dist', 'ort.bundle.min.mjs'));
    assert.ok(fs.existsSync(alias.replacement));
  });

  test('the files the bundle asks for are in the copy list', () => {
    const bundle = fs.readFileSync(findOrtPackage(ROOT).entry, 'utf8');
    const asked = new Set(bundle.match(/ort-wasm-simd-threaded[a-z.]*\.(?:wasm|mjs)/g));
    for (const f of ORT_WASM_FILES) assert.ok(asked.has(f), `${f} is named by the bundle`);
    assert.ok(ORT_WASM_FILES.some((f) => f.endsWith('.wasm')));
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
    assert.match(worker, /ortWasmPaths\(/);
  });
});
