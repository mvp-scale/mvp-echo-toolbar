/**
 * The sherpa-onnx-offline subprocess: argument formatting, spawn, timeout and
 * result parsing. This is the code that used to live inside
 * LocalSidecarAdapter.transcribe, moved unchanged in behaviour so every CPU
 * loader that drives the same executable shares one tested implementation.
 *
 * Nothing here throws: a failed run resolves `{success:false, error, code}`.
 */
const path = require('path');
const { spawn } = require('child_process');
const { log } = require('../../../main/logger');
const { trackChild } = require('../../../main/child-registry');

const SIDECAR_TIMEOUT_MS = 120000;
const DEFAULT_THREADS = 4;

/**
 * Sherpa CPU default: half the logical cores, clamped to 2..8. Lab measure: speed plateaus at
 * 6-8 threads and turns erratic at 12-16. (Wave 4, lane S.)
 */
function defaultSherpaThreads(logicalCores) {
  const c = Number.isInteger(logicalCores) && logicalCores > 0 ? logicalCores : 4;
  return Math.min(8, Math.max(2, Math.floor(c / 2)));
}

function logicalCores() {
  const os = require('os');
  return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
}

/**
 * Thread count for one run. Order: engine-config override (`numThreads` in local-sidecar-config.json),
 * then a registry row's own `loaderOptions.numThreads` (a pin), then, for sherpa rows only, the
 * core-based default; other loaders keep DEFAULT_THREADS. A bad override is logged and ignored.
 */
function resolveThreads({ override, rowValue, sherpa, cores, warn = log }) {
  if (override !== undefined && override !== null) {
    if (Number.isInteger(override) && override >= 1 && override <= 64) return override;
    warn(`numThreads override ${JSON.stringify(override)} in local-sidecar-config.json is not an integer 1-64; ignored`);
  }
  if (Number.isInteger(rowValue) && rowValue > 0) return rowValue;
  return sherpa ? defaultSherpaThreads(cores === undefined ? logicalCores() : cores) : DEFAULT_THREADS;
}

/**
 * What is safe to log from a failed run. The sidecar writes its result, which is
 * the dictated text, to the same stream as its errors, so result lines are
 * dropped (EN-10).
 */
function diagnosticTail(stderr) {
  return stderr.split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('{') && !line.includes('"text"'))
    .join('\n')
    .slice(-500);
}

/** Why a run that did not exit 0 ended. */
function describeExit(code, signal, elapsedMs, timeoutMs) {
  if (code === null) {
    return elapsedMs >= timeoutMs - 50
      ? `timed out after ${Math.round(timeoutMs / 1000)}s`
      : `was stopped (${signal})`;
  }
  // NTSTATUS error range: a crash, a missing DLL or a blocked executable.
  if (code >= 0xC0000000) return `crashed or could not start (Windows status 0x${code.toString(16)})`;
  return `exited with code ${code}`;
}

/**
 * Parse sherpa-onnx-offline output. All output goes to stderr on some builds
 * and stdout on others; the result is a JSON line like
 *   {"lang":"","text":"Hello world","timestamps":[],...}
 * @returns {string|null} null when there is no result line at all.
 */
function parseOutput(stdout, stderr) {
  const raw = (stdout + '\n' + stderr).trim();
  for (const line of raw.split('\n')) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(l);
      if (typeof parsed.text === 'string') return parsed.text;
    } catch (_e) {
      // Not valid JSON, skip
    }
  }
  return null;
}

/** `--name=value` flag from a row's `arg`, which may be written with or without dashes. */
function flag(arg, value) {
  return `--${String(arg).replace(/^-+/, '')}=${value}`;
}

/**
 * Build `[...modelFlags, ...fixed, --num-threads=N, audio]` from the resolved
 * files `[{arg, path}]`. A required flag with no file is a structured refusal,
 * so an incomplete row can never reach spawn with a half-built command line.
 *
 * @param {{required: string[], fixed?: string[], files: Array<{arg: string, path: string}>,
 *          audioPath: string, numThreads?: number}} o
 * @returns {{ok: true, args: string[]} | {ok: false, code: string, error: string}}
 */
function buildSherpaArgs({ required, fixed = [], files, audioPath, numThreads = DEFAULT_THREADS }) {
  const byArg = new Map();
  for (const f of files || []) {
    if (f && f.arg && f.path) byArg.set(String(f.arg).replace(/^-+/, ''), f.path);
  }
  const missing = required.filter((r) => !byArg.has(r));
  if (missing.length) {
    return {
      ok: false,
      code: 'not-installed',
      error: `model files missing for: ${missing.map((m) => '--' + m).join(', ')}`,
    };
  }
  return {
    ok: true,
    args: [
      ...required.map((r) => flag(r, byArg.get(r))),
      ...fixed,
      `--num-threads=${numThreads}`,
      audioPath,
    ],
  };
}

/** Are all required flags backed by a resolved file? (No filesystem access.) */
function hasRequiredFiles(required, files) {
  const have = new Set((files || []).filter((f) => f && f.arg && f.path).map((f) => String(f.arg).replace(/^-+/, '')));
  return required.every((r) => have.has(r));
}

/**
 * Run the executable once.
 *
 * `cwd` is the MODEL folder. sherpa never tells ONNX Runtime where a graph's
 * external-data file lives, so ORT resolves its relative name against the
 * process working directory; with cwd = the executable's folder a model that
 * keeps weights in `<graph>.data` crashed at "Creating recognizer"
 * (switching-plan R1, reproduced with sherpa-onnx 1.12.23). The executable's
 * folder stays reachable through an absolute exe path and PATH (its DLLs).
 * With no `cwd` the old behaviour (the executable's folder) is kept.
 *
 * @returns {Promise<{success: true, text: string, processingTime: number}
 *   | {success: false, text: '', error: string, code: 'run-failed', processingTime: number}>}
 */
function runSherpa({ binaryPath, args, timeoutMs = SIDECAR_TIMEOUT_MS, spawnImpl = spawn, cwd }) {
  const startTime = Date.now();
  return new Promise((resolve) => {
    const fail = (error) => resolve({
      success: false, text: '', error, code: 'run-failed', processingTime: Date.now() - startTime,
    });

    log(`LocalSidecarAdapter: spawning ${binaryPath} ${args.join(' ')}`);

    const exePath = path.resolve(binaryPath); // absolute: the working directory is not the exe's folder
    const binDir = path.dirname(exePath);
    const env = { ...process.env };
    env.PATH = binDir + path.delimiter + (env.PATH || '');

    let child;
    try {
      child = trackChild(spawnImpl(exePath, args, { env, cwd: cwd || binDir, windowsHide: true }));
    } catch (err) {
      fail(`sherpa-onnx spawn error: ${err.message}`);
      return;
    }
    // Not spawn's `timeout`: Node clears that one only on 'exit', which a
    // failed spawn never emits, so it held the process open for the full term.
    const killTimer = setTimeout(() => child.kill(), timeoutMs);
    child.once('exit', () => clearTimeout(killTimer));

    let stdout = '';
    let stderr = '';
    // Decode across chunk boundaries, or a split multi-byte character is mangled.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      if (!child.pid) clearTimeout(killTimer);
      fail(`sherpa-onnx spawn error: ${err.message}`);
    });

    child.on('close', (code, signal) => {
      clearTimeout(killTimer);
      const processingTime = Date.now() - startTime;
      // Sizes only: either stream can carry the dictated text.
      log(`LocalSidecarAdapter: sherpa-onnx exited code=${code}, time=${processingTime}ms, ` +
          `stdout=${stdout.length} chars, stderr=${stderr.length} chars`);

      if (code !== 0) {
        fail(`sherpa-onnx ${describeExit(code, signal, processingTime, timeoutMs)}: ${diagnosticTail(stderr)}`);
        return;
      }

      const text = parseOutput(stdout, stderr);
      if (text === null) {
        // Not "no speech": we could not read the answer at all (EN-13).
        fail('sherpa-onnx finished but its output was unreadable (no result line)');
        return;
      }
      log(`LocalSidecarAdapter: parsed ${text.length} chars`);
      resolve({ success: true, text, processingTime });
    });
  });
}

module.exports = {
  SIDECAR_TIMEOUT_MS, DEFAULT_THREADS, defaultSherpaThreads, resolveThreads,
  diagnosticTail, describeExit, parseOutput, buildSherpaArgs, hasRequiredFiles, runSherpa,
};
