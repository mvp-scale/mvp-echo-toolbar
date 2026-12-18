/**
 * CPU loaders by name (the registry's `loader` field for `engine: 'local'`).
 * A test checks these keys equal the CPU names in the registry's LOADERS table.
 */
const loaders = {
  'sherpa-nemo-ctc': require('./sherpa-nemo-ctc'),
  'sherpa-transducer': require('./sherpa-transducer'),
  'sherpa-cohere': require('./sherpa-cohere'),
  'fluid-mini-ort': require('./cpu-fluid-mini'),
  'cohere-ort': require('./cpu-cohere'),
  cactus: require('./cactus'),
};

/** @returns {object|null} the loader, or null for a name this build does not know. */
function getLoader(name) {
  return Object.prototype.hasOwnProperty.call(loaders, name) ? loaders[name] : null;
}

module.exports = { loaders, getLoader };
