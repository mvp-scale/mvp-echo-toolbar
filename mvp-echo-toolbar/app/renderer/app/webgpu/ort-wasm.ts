/**
 * Where ONNX Runtime's wasm files come from: this build, never a CDN.
 *
 * parakeet.js (backend.js initOrt) sets `ort.env.wasm.wasmPaths` to a jsdelivr
 * URL when nothing has set it first, so a cold launch with no network could not
 * start the GPU engine. The build copies the runtime next to the worker chunk
 * (vite-ort-assets.ts), and the worker sets `wasmPaths` to that folder before
 * parakeet.js creates a session.
 *
 * Pure: shared by the worker, the vite plugin and the tests. No fs, no DOM.
 */

/** Folder, relative to the build output, that holds the runtime files. */
export const ORT_ASSET_DIR = 'assets/ort';

/**
 * The runtime files the app's ORT bundle asks for. The `onnxruntime-web/webgpu`
 * entry (ort.webgpu.bundle.min.mjs, native WebGPU EP, Asyncify build) names
 * exactly this pair; the one build serves both the WebGPU and the wasm-only
 * backends. (The JSEP pair of the default entry is no longer used.)
 */
export const ORT_WASM_FILES: readonly string[] = [
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
];

/**
 * The folder URL (with a trailing slash) the worker hands to ORT.
 *
 * Built: the worker chunk is emitted in `assets/`, so the runtime is the sibling
 * `ort/` folder, whatever origin or file:// root the app was loaded from.
 * Dev: the worker is served from its source path, and the vite server serves the
 * same folder from the origin root.
 * Returns undefined when the worker's own URL is unknown (no location).
 */
export function ortWasmPaths(workerHref: string | undefined): string | undefined {
  if (!workerHref) return undefined;
  try {
    const url = new URL(workerHref);
    const built = /\/assets\/[^/]+$/.test(url.pathname);
    return new URL(built ? './ort/' : `/${ORT_ASSET_DIR}/`, url).href;
  } catch {
    return undefined;
  }
}

/** The one place the setting is written. Returns the value now in force. */
export function applyOrtWasmPaths(
  ort: { env?: { wasm?: { wasmPaths?: unknown } } } | null | undefined,
  paths: string | undefined,
): string | undefined {
  if (!paths || !ort?.env?.wasm) return undefined;
  ort.env.wasm.wasmPaths = paths;
  return paths;
}

/** True for a URL that stays on this machine: file:, or http(s) on a loopback host. Never a CDN. */
export function isLocalOrtUrl(href: unknown): boolean {
  if (typeof href !== 'string' || !href) return false;
  try {
    const u = new URL(href);
    if (u.protocol === 'file:') return true;
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]' || u.hostname === '::1';
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * The loud version of applyOrtWasmPaths: no folder, a non-local folder, or an ORT
 * without `env.wasm` is an error, never a quiet carry-on. parakeet.js would
 * otherwise fill in a cdn.jsdelivr.net path, and an offline machine would hang or 404.
 */
export function requireLocalOrtWasmPaths(
  ort: { env?: { wasm?: { wasmPaths?: unknown } } } | null | undefined,
  workerHref: string | undefined,
): string {
  const paths = ortWasmPaths(workerHref);
  if (!paths) throw new Error('ORT wasm folder unknown: the worker has no location, so the bundled runtime cannot be found (no CDN fallback)');
  if (!isLocalOrtUrl(paths)) throw new Error(`ORT wasm folder is not local (${paths}); refusing to use a network location`);
  if (!applyOrtWasmPaths(ort, paths)) throw new Error('ONNX Runtime has no env.wasm to point at the bundled runtime');
  return paths;
}

/** After a load: wasmPaths must still be a local folder (parakeet.js writes a CDN url when it is empty). */
export function assertOrtWasmPathsLocal(
  ort: { env?: { wasm?: { wasmPaths?: unknown } } } | null | undefined,
): void {
  const now = ort?.env?.wasm?.wasmPaths;
  if (typeof now !== 'string' || !isLocalOrtUrl(now)) {
    throw new Error(`ORT wasm folder is ${typeof now === 'string' ? now : 'unset'} after load; only the bundled local runtime is allowed`);
  }
}
