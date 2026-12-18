/**
 * Build-time half of "ORT wasm served locally" (runtime half: app/renderer/app/webgpu/ort-wasm.ts).
 *
 * ONE package supplies both ORT's JS and its wasm. parakeet.js nests its own
 * onnxruntime-web (the top-level node_modules has none), and ORT's JS and wasm
 * must come from the same build or init fails on mismatched minified names. So:
 *   - findOrtPackage() takes only the copy at the pinned version (package.json overrides),
 *   - the plugin copies the wasm files from THAT package,
 *   - the alias points `import 'onnxruntime-web'` (the worker's, and parakeet.js's
 *     own) at that same package, so there is exactly one ORT instance and the
 *     worker can set `ort.env.wasm.wasmPaths` on the instance parakeet.js uses.
 */
import fs from 'fs';
import path from 'path';
import type { Plugin } from 'vite';
import { ORT_ASSET_DIR, ORT_WASM_FILES } from './app/renderer/app/webgpu/ort-wasm';

const NESTED = ['node_modules', 'parakeet.js', 'node_modules', 'onnxruntime-web'];
const TOP = ['node_modules', 'onnxruntime-web'];

/** The exact ORT version the app is pinned to: `overrides["onnxruntime-web"]` in package.json (no range allowed). */
export function pinnedOrtVersion(root: string): string {
  const pkgFile = path.join(root, 'package.json');
  if (!fs.existsSync(pkgFile)) throw new Error(`no package.json in ${root}: cannot read the onnxruntime-web pin`);
  const pin = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))?.overrides?.['onnxruntime-web'];
  if (typeof pin !== 'string' || !/^\d+\.\d+\.\d+$/.test(pin)) {
    throw new Error(`package.json overrides["onnxruntime-web"] must be one exact version, got ${JSON.stringify(pin)}`);
  }
  return pin;
}

/**
 * The ORT package parakeet.js imports: ONLY a copy at the pinned version. A copy at any other version
 * (a stale nested one, an unpinned hoist) is an error, never a quiet fallback. Throws naming what it found.
 */
export function findOrtPackage(root: string): { dir: string; version: string; entry: string } {
  const pin = pinnedOrtVersion(root);
  const candidates = [path.join(root, ...NESTED), path.join(root, ...TOP)];
  const found: string[] = [];
  for (const dir of candidates) {
    const pkgFile = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgFile)) continue;
    const version = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version as string;
    if (version !== pin) { found.push(`${dir} is ${version}`); continue; }
    // The file package.json's `exports["."].import.default` names; the runtime imports this one.
    return { dir, version, entry: path.join(dir, 'dist', 'ort.webgpu.bundle.min.mjs') };
  }
  if (found.length) throw new Error(`onnxruntime-web ${pin} is pinned but not installed (found: ${found.join('; ')})`);
  throw new Error(`onnxruntime-web ${pin} not found (looked in: ${candidates.join(', ')})`);
}

export interface OrtCopyPlan {
  version: string;
  /** Where each file lands under the build output, and where it comes from. */
  files: Array<{ from: string; to: string }>;
}

/** What to copy. Throws if a file the runtime needs is missing from the package. */
export function ortCopyPlan(root: string): OrtCopyPlan {
  const pkg = findOrtPackage(root);
  const files = ORT_WASM_FILES.map((name) => ({
    from: path.join(pkg.dir, 'dist', name),
    to: `${ORT_ASSET_DIR}/${name}`,
  }));
  const missing = files.filter((f) => !fs.existsSync(f.from));
  if (missing.length) {
    throw new Error(`onnxruntime-web ${pkg.version} lacks: ${missing.map((f) => path.basename(f.from)).join(', ')}`);
  }
  return { version: pkg.version, files };
}

/** Copy the plan under `outDir`. Returns the written paths. */
export function copyOrtAssets(root: string, outDir: string): string[] {
  const written: string[] = [];
  for (const f of ortCopyPlan(root).files) {
    const dest = path.join(outDir, f.to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.from, dest);
    written.push(dest);
  }
  return written;
}

/** vite `resolve.alias` entry: one ORT, the one next to the wasm files we copy. */
export function ortAlias(root: string): { find: RegExp; replacement: string } {
  return { find: /^onnxruntime-web$/, replacement: findOrtPackage(root).entry };
}

const MIME: Record<string, string> = { '.mjs': 'text/javascript', '.wasm': 'application/wasm' };

export function ortAssetsPlugin(root: string): Plugin {
  let outDir = path.resolve(root, 'dist/renderer');
  return {
    name: 'ort-assets',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    // Build: written after the bundle, so emptyOutDir cannot remove them.
    writeBundle() {
      copyOrtAssets(root, outDir);
    },
    // Dev: the worker asks the origin root for /assets/ort/<file>.
    configureServer(server) {
      const plan = ortCopyPlan(root);
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0];
        const hit = plan.files.find((f) => `/${f.to}` === url);
        if (!hit) { next(); return; }
        res.setHeader('Content-Type', MIME[path.extname(hit.from)] ?? 'application/octet-stream');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        fs.createReadStream(hit.from).pipe(res);
      });
    },
  };
}
