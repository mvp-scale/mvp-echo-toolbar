/**
 * wine-check support for the `cactus` loader (W3).
 *
 * The cactus loader runs its OWN bundled runner (cactus-bin/cactus.exe), not the
 * sherpa executable that wine-check passes as `binaryPath`. On Linux the loader
 * looks for a native `cactus`, so point it at the Windows exe; wine-check's
 * spawnImpl then runs it under Wine like the sherpa exe. Nothing else in
 * wine-check changes: the loader is generic ({files}, {spawnImpl}, {cwd}), the
 * model cache and the WER step are shared, and there is no external-data file
 * so the wrong-cwd control is skipped by decideControl.
 *
 * In scripts/wine-check.mjs add, once, in main() before the rows run:
 *   import { useBundledCactusExe } from './lib/wine-cactus.mjs';
 *   ...
 *   useBundledCactusExe(REPO);
 */
import fs from 'node:fs';
import path from 'node:path';

export const CACTUS_EXE = 'cactus.exe';

/** Absolute path of the bundled runner under a repo root. */
export const cactusExePath = (repo) => path.join(repo, 'cactus-bin', CACTUS_EXE);

/**
 * Set MVP_CACTUS_BIN to the bundled Windows runner unless it is already set.
 * @returns {{ok: boolean, path: string, reason?: string}} ok=false when the exe is missing
 */
export function useBundledCactusExe(repo, env = process.env) {
  const p = env.MVP_CACTUS_BIN || cactusExePath(repo);
  if (!fs.existsSync(p)) return { ok: false, path: p, reason: `Cactus runner missing: ${p}` };
  env.MVP_CACTUS_BIN = p;
  return { ok: true, path: p };
}
