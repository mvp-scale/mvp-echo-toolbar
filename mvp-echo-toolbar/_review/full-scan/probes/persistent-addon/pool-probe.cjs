// Probe (Linux native, not Wine/Windows): real PersistentHostPool + real worker thread + real sherpa-onnx-node 2.0.4 + 110M CTC row.
// usage: node pool-probe.cjs <dir with node_modules/sherpa-onnx-node> <model dir> <wav>
const path = require('path');
const ab = require('../../../../app/stt/persistent-host/addon-backend');
const { PersistentHostPool } = require('../../../../app/stt/persistent-host');
const [, , nm, dir, wav] = process.argv;
const pool = new PersistentHostPool({
  createAddonHost: ({ config }) => ab.createWorkerHost({ config, addonPath: path.join(nm, 'node_modules/sherpa-onnx-node') }),
  log: () => {},
});
const ctx = { modelId: 'local-fast', loaderName: 'sherpa-nemo-ctc', args: [`--nemo-ctc-model=${dir}/model.int8.onnx`, `--tokens=${dir}/tokens.txt`, '--num-threads=2', wav] };
(async () => {
  const cold = await pool.transcribe(wav, ctx);
  const warm = await pool.transcribe(wav, ctx);
  await pool.dispose();
  console.log(JSON.stringify({ coldOk: cold.success, coldMs: cold.processingTime, warmOk: warm.success, warmMs: warm.processingTime, sameText: cold.text === warm.text, chars: warm.text && warm.text.length }));
  process.exit(0);
})();
