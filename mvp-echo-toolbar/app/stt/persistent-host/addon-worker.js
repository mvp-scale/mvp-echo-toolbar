/**
 * Utility process that owns one sherpa-onnx-node OfflineRecognizer, so the model
 * load and every decode run outside the Electron main process. Messages in:
 *   {type:'init', config, addonPath?}          -> {type:'ready'} | {type:'error', error}
 *   {type:'decode', id, samples, sampleRate}   -> {type:'result', id, text} | {type:'error', id, error}
 * Never logs or echoes audio or text.
 */
const { parentPort } = process;

let recognizer = null;

parentPort.on('message', ({ data: m }) => {
  try {
    if (m.type === 'init') {
      const sherpa = require(m.addonPath || 'sherpa-onnx-node');
      recognizer = new sherpa.OfflineRecognizer(m.config);
      parentPort.postMessage({ type: 'ready' });
    } else if (m.type === 'decode') {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples: m.samples, sampleRate: m.sampleRate });
      recognizer.decode(stream);
      const text = String((recognizer.getResult(stream) || {}).text || '').trim();
      parentPort.postMessage({ type: 'result', id: m.id, text });
    }
  } catch (err) {
    parentPort.postMessage({ type: 'error', id: m.id, error: err && err.message ? err.message : String(err) });
  }
});
