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
 * The runtime files the app's ORT bundle asks for. The default export of
 * onnxruntime-web (ort.bundle.min.mjs) names exactly this pair: the one build
 * serves both the WebGPU and the wasm-only backends.
 */
export const ORT_WASM_FILES: readonly string[] = [
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm',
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
