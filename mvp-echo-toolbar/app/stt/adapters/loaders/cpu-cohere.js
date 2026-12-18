/** cohere-ort: Cohere Transcribe 2 Nano (q4) on ONNX Runtime Web's WASM CPU EP, resident in a worker. */
const { makeLoader } = require('./ort-wasm-cpu');

module.exports = makeLoader({ name: 'cohere-ort', kind: 'cohere', roles: ['encoder', 'decoder', 'tokens'] });
