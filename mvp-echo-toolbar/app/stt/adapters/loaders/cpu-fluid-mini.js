/** fluid-mini-ort: Fluid Speech Mini (4 graphs) on ONNX Runtime Web's WASM CPU EP, resident in a worker. */
const { makeLoader } = require('./ort-wasm-cpu');

module.exports = makeLoader({
  name: 'fluid-mini-ort', kind: 'fluid-mini',
  roles: ['frontend', 'encoder', 'decoder', 'joint', 'tokens', 'config', 'mel-filters'],
});
