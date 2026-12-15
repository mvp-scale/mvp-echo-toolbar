/**
 * sherpa-transducer: NeMo transducer (encoder / decoder / joiner) models through
 * sherpa-onnx-offline.
 *
 *   --encoder=<f> --decoder=<f> --joiner=<f> --tokens=<f>
 *   --model-type=nemo_transducer --num-threads=4 <wav>
 *
 * Whether the bundled executable accepts these flags is not yet verified on
 * Windows (plan P0); the rows using this loader are `experimental` until it is.
 */
const sp = require('./sherpa-process');

const REQUIRED = ['encoder', 'decoder', 'joiner', 'tokens'];
const FIXED = ['--model-type=nemo_transducer'];

function buildArgs({ files, audioPath, numThreads }) {
  return sp.buildSherpaArgs({ required: REQUIRED, fixed: FIXED, files, audioPath, numThreads });
}

module.exports = {
  name: 'sherpa-transducer',
  runtime: true,
  requiredArgs: REQUIRED,
  buildArgs,

  /** ctx: {row, binaryPath, files:[{arg,path}], timeoutMs?, numThreads?, spawnImpl?, cwd?} */
  async transcribe(audioPath, ctx = {}) {
    const built = buildArgs({ files: ctx.files, audioPath, numThreads: ctx.numThreads });
    if (!built.ok) return { success: false, text: '', error: built.error, code: built.code };
    return sp.runSherpa({
      binaryPath: ctx.binaryPath, args: built.args, timeoutMs: ctx.timeoutMs, spawnImpl: ctx.spawnImpl, cwd: ctx.cwd,
    });
  },

  async isAvailable(ctx = {}) {
    return !!ctx.binaryPath && sp.hasRequiredFiles(REQUIRED, ctx.files);
  },

  async getHealth(ctx = {}) {
    const ok = !!ctx.binaryPath && sp.hasRequiredFiles(REQUIRED, ctx.files);
    return { gpu: null, model: (ctx.row && ctx.row.id) || null, status: ok ? 'ready' : 'missing', reason: null };
  },
};
