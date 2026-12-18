/**
 * cactus: Whistle (and any other speech-only `.cact`) through the bundled Cactus
 * runner, `cactus-bin/cactus.exe` (Cactus 4.0.0, Apache-2.0).
 *
 * One process per dictation, same contract as the sherpa loaders:
 *   cactus.exe --model <file.cact> --audio <wav> --audio-language <lang> --threads <n>
 * and it prints one JSON line on stdout: {"text","language","ttft_ms","decode_tps"}.
 * A failure exits 1 with one line on stderr ("cannot load <file>: unreadable" /
 * "invalid .cact model" / "cannot read <wav> (RIFF WAV)"), so a bad model file
 * fails the load proof (silence) too: the model is read before the audio.
 *
 * The runner is NOT the sherpa executable: ctx.binaryPath (the sherpa exe the
 * sidecar adapter hands every loader) is ignored; this loader finds its own.
 * Nothing here throws, and no transcript text is ever logged (sizes only).
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { log } = require('../../../main/logger');
const { trackChild } = require('../../../main/child-registry');
const { diagnosticTail, describeExit } = require('./sherpa-process');
const { gateSpeech, readWavPcm16, NO_SPEECH_REASON } = require('../../speech-gate');

const NAME = 'cactus';
const REQUIRED = ['model'];
const RUNNER_TIMEOUT_MS = 120000;
const DEFAULT_THREADS = 4;
const DEFAULT_LANGUAGE = 'en';
const BIN_DIR = 'cactus-bin';
const WIN_EXE = 'cactus.exe';

/** The runner is only bundled for Windows; MVP_CACTUS_BIN points a dev box at another build. */
function binaryName(platform = process.platform) {
  return platform === 'win32' ? WIN_EXE : 'cactus';
}

/**
 * Where the runner lives: extraResources (installed app), then the project tree
 * (dev), after an explicit override. Pure apart from the injected `exists`.
 * @returns {string|null}
 */
function resolveBinary({
  env = process.env, resourcesPath = process.resourcesPath || '', platform = process.platform,
  exists = fs.existsSync, dir = __dirname,
} = {}) {
  const name = binaryName(platform);
  const candidates = [
    env.MVP_CACTUS_BIN,
    resourcesPath ? path.join(resourcesPath, BIN_DIR, name) : null,
    path.join(dir, '../../../..', BIN_DIR, name),
  ].filter(Boolean);
  return candidates.find((p) => exists(p)) || null;
}

/** The `.cact` file of the resolved files (`arg` may be written with or without dashes). */
function modelPath(files) {
  for (const f of files || []) {
    if (f && f.path && String(f.arg || '').replace(/^-+/, '') === 'model') return f.path;
  }
  return null;
}

const hasRequiredFiles = (files) => !!modelPath(files);

/** Language code from the row's loaderOptions; anything that is not 2-3 letters falls back to English. */
function languageOf(row) {
  const l = row && row.loaderOptions && row.loaderOptions.language;
  return typeof l === 'string' && /^[a-z]{2,3}$/.test(l) ? l : DEFAULT_LANGUAGE;
}

/**
 * @param {{files: Array<{arg: string, path: string}>, audioPath: string, numThreads?: number, language?: string}} o
 * @returns {{ok: true, args: string[]} | {ok: false, code: string, error: string}}
 */
function buildArgs({ files, audioPath, numThreads = DEFAULT_THREADS, language = DEFAULT_LANGUAGE } = {}) {
  const model = modelPath(files);
  if (!model) return { ok: false, code: 'not-installed', error: 'model files missing for: --model' };
  if (!audioPath) return { ok: false, code: 'run-failed', error: 'no audio file to transcribe' };
  const threads = Number.isInteger(numThreads) && numThreads > 0 ? numThreads : DEFAULT_THREADS;
  return {
    ok: true,
    args: ['--model', model, '--audio', audioPath, '--audio-language', language, '--threads', String(threads)],
  };
}

/** The result line: `{"text": "...", ...}` on stdout (or, defensively, stderr). null = no readable result. */
function parseOutput(stdout, stderr) {
  for (const line of `${stdout}\n${stderr}`.split('\n')) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(l);
      if (parsed && typeof parsed.text === 'string') return parsed.text.trim();
    } catch (_e) { /* not the result line */ }
  }
  return null;
}

/** Run the runner once. Resolves, never throws. */
function runCactus({ binaryPath, args, timeoutMs = RUNNER_TIMEOUT_MS, spawnImpl = spawn, cwd }) {
  const startTime = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => { if (!settled) { settled = true; resolve({ ...r, processingTime: Date.now() - startTime }); } };
    const fail = (error) => finish({ success: false, text: '', error, code: 'run-failed' });

    if (!binaryPath) { fail('cactus runner not found'); return; }
    const exePath = path.resolve(binaryPath);
    const env = { ...process.env, PATH: path.dirname(exePath) + path.delimiter + (process.env.PATH || '') };
    // Sizes and the model/audio file names only; the transcript is never logged.
    log(`CactusLoader: spawning ${exePath} (${args.length} args)`);

    let child;
    try {
      child = trackChild(spawnImpl(exePath, args, { env, cwd: cwd || path.dirname(exePath), windowsHide: true }));
    } catch (err) {
      fail(`cactus spawn error: ${err.message}`);
      return;
    }
    const killTimer = setTimeout(() => { try { child.kill(); } catch (_e) { /* gone */ } }, timeoutMs);
    child.once('exit', () => clearTimeout(killTimer));

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });

    child.on('error', (err) => {
      if (!child.pid) clearTimeout(killTimer);
      fail(`cactus spawn error: ${err.message}`);
    });
    child.on('close', (code, signal) => {
      clearTimeout(killTimer);
      const ms = Date.now() - startTime;
      log(`CactusLoader: exited code=${code}, time=${ms}ms, stdout=${stdout.length} chars, stderr=${stderr.length} chars`);
      if (code !== 0) {
        fail(`cactus ${describeExit(code, signal, ms, timeoutMs)}: ${diagnosticTail(stderr)}`);
        return;
      }
      const text = parseOutput(stdout, stderr);
      if (text === null) { fail('cactus finished but its output was unreadable (no result line)'); return; }
      log(`CactusLoader: parsed ${text.length} chars`);
      finish({ success: true, text });
    });
  });
}

/** Runner path for a ctx: an explicit `cactusPath` (tests, wine-check), else the bundled one. */
const runnerFor = (ctx) => ctx.cactusPath || resolveBinary(ctx.resolveOpts);

module.exports = {
  name: NAME,
  runtime: true,
  requiredArgs: REQUIRED,
  RUNNER_TIMEOUT_MS,
  binaryName,
  resolveBinary,
  parseOutput,
  buildArgs,

  /** ctx: {row, files:[{arg,path}], cactusPath?, timeoutMs?, numThreads?, spawnImpl?, cwd?} (binaryPath is the sherpa exe: ignored) */
  async transcribe(audioPath, ctx = {}) {
    try {
      const built = buildArgs({
        files: ctx.files, audioPath, numThreads: ctx.numThreads, language: languageOf(ctx.row),
      });
      if (!built.ok) return { success: false, text: '', error: built.error, code: built.code };
      // Whistle speaks on non-speech (lab: 4 words on synthetic noise through an RMS gate). Gate first: no frame of
      // 100 ms above RMS 0.006 means no decode. The load proof passes ctx.loadProof so it still reads the model.
      if (!ctx.loadProof) {
        let wav = null;
        try { wav = readWavPcm16(fs.readFileSync(audioPath)); } catch (_e) { wav = null; }
        if (wav) {
          const g = gateSpeech(wav.pcm, wav.sampleRate);
          if (!g.speech) {
            log(`CactusLoader: speech gate: ${NO_SPEECH_REASON} (frames=${g.frames}); decode skipped`);
            return { success: true, text: '', reason: NO_SPEECH_REASON, processingTime: 0 };
          }
        }
      }
      return await runCactus({
        binaryPath: runnerFor(ctx), args: built.args, timeoutMs: ctx.timeoutMs, spawnImpl: ctx.spawnImpl, cwd: ctx.cwd,
      });
    } catch (err) {
      return { success: false, text: '', error: `cactus error: ${err.message}`, code: 'run-failed' };
    }
  },

  async isAvailable(ctx = {}) {
    return !!runnerFor(ctx) && hasRequiredFiles(ctx.files);
  },

  async getHealth(ctx = {}) {
    const hasRunner = !!runnerFor(ctx);
    const ok = hasRunner && hasRequiredFiles(ctx.files);
    return {
      gpu: null,
      model: (ctx.row && ctx.row.id) || null,
      status: ok ? 'ready' : 'missing',
      reason: hasRunner ? null : 'the Cactus runner (cactus-bin) was not found',
    };
  },
};
