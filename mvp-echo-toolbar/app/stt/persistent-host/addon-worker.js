/**
 * Worker thread that owns one sherpa-onnx-node OfflineRecognizer, so the model
 * load and every decode run off the Electron main thread. Messages in:
 *   {type:'init', config}                      -> {type:'ready'} | {type:'error', error}
 *   {type:'decode', id, samples, sampleRate}   -> {type:'result', id, text} | {type:'error', id, error}
 * Never logs or echoes audio or text.
 */
const { parentPort, workerData } = require('worker_threads');

let recognizer = null;

parentPort.on('message', (m) => {
  try {
    if (m.type === 'init') {
      const sherpa = require(workerData.addonPath || 'sherpa-onnx-node');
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
