/** sherpa-cohere: stub. The runtime is merged upstream but not in any released sherpa-onnx. */
const { makeUnavailableLoader } = require('./unavailable');

module.exports = makeUnavailableLoader(
  'sherpa-cohere',
  'Needs a sherpa-onnx release newer than v2.0.4. Cohere support is merged upstream but not yet released.',
);
