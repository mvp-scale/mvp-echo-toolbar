/**
 * sherpa-nemo-ctc: NeMo CTC models through the bundled sherpa-onnx-offline.
 *
 * Command line is byte-identical to the one the adapter always built:
 *   --nemo-ctc-model=<model> --tokens=<tokens> --num-threads=4 <wav>
 */
const sp = require('./sherpa-process');

const REQUIRED = ['nemo-ctc-model', 'tokens'];

function buildArgs({ files, audioPath, numThreads }) {
  return sp.buildSherpaArgs({ required: REQUIRED, files, audioPath, numThreads });
}

module.exports = {
  name: 'sherpa-nemo-ctc',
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
