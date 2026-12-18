/**
 * CPU loaders by name (the registry's `loader` field for `engine: 'local'`).
 * A test checks these keys equal the CPU names in the registry's LOADERS table.
 *
 * The one speech gate of the main process sits here, so recorded and live pass through it alike: a row with
 * `speechGate` never sees audio without speech. The load proof (`ctx.loadProof`) still reads the model.
 */
const fs = require('fs');
const { log } = require('../../../main/logger');
const { gateSpeech, readWavPcm16, NO_SPEECH_REASON } = require('../../speech-gate');

/** Patched in place, so `require('./cactus')` and `getLoader('cactus')` stay the same object. */
function gate(loader) {
  const run = loader.transcribe.bind(loader);
  loader.transcribe = async (audioPath, ctx = {}) => {
    if (loader.runtime && ctx.row && ctx.row.speechGate === true && !ctx.loadProof) {
      let wav = null;
      try { wav = readWavPcm16(fs.readFileSync(audioPath)); } catch (_e) { wav = null; }
      const g = wav && gateSpeech(wav.pcm, wav.sampleRate);
      if (g && !g.speech) {
        log(`${loader.name}: speech gate: ${NO_SPEECH_REASON} (frames=${g.frames}); decode skipped`);
        return { success: true, text: '', reason: NO_SPEECH_REASON, processingTime: 0 };
      }
    }
    return run(audioPath, ctx);
  };
}

const loaders = {
  'sherpa-nemo-ctc': require('./sherpa-nemo-ctc'),
  'sherpa-transducer': require('./sherpa-transducer'),
  'sherpa-cohere': require('./sherpa-cohere'),
  'fluid-mini-ort': require('./cpu-fluid-mini'),
  'cohere-ort': require('./cpu-cohere'),
  cactus: require('./cactus'),
};
for (const loader of Object.values(loaders)) gate(loader);

/** @returns {object|null} the loader, or null for a name this build does not know. */
function getLoader(name) {
  return Object.prototype.hasOwnProperty.call(loaders, name) ? loaders[name] : null;
}

module.exports = { loaders, getLoader };
