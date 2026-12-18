/**
 * Pure helpers for the persistent CPU host: the sherpa offline-websocket-server
 * wire format and the command line it needs. No I/O except `serverPathFor`'s
 * existence check (injectable).
 *
 * Wire format (V, 2.0.4 Linux server and the Windows exe under Wine): one binary
 * message = int32 LE sample rate, int32 LE byte count, float32 LE samples; the
 * reply is a text message holding one JSON object with a `text` field; the
 * client then sends the text "Done" and closes.
 */
const fs = require('fs');
const path = require('path');

const SERVER_BASE = 'sherpa-onnx-offline-websocket-server';

/** 16-bit mono PCM WAV bytes -> float samples. Throws on anything else. */
function decodeWav16(buf) {
  if (!buf || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a wav file');
  }
  let off = 12; let fmt = null; let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') fmt = { tag: buf.readUInt16LE(body), ch: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    else if (id === 'data') { data = buf.subarray(body, Math.min(body + size, buf.length)); break; }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('wav has no fmt or data chunk');
  if (fmt.tag !== 1 || fmt.bits !== 16 || fmt.ch !== 1) throw new Error('wav must be 16-bit mono PCM');
  const n = Math.floor(data.length / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = data.readInt16LE(i * 2) / 32768;
  return { samples, sampleRate: fmt.rate };
}

function buildFrame(samples, sampleRate) {
  const bytes = samples.length * 4;
  const out = Buffer.alloc(8 + bytes);
  out.writeInt32LE(sampleRate, 0);
  out.writeInt32LE(bytes, 4);
  for (let i = 0; i < samples.length; i++) out.writeFloatLE(samples[i], 8 + i * 4);
  return out;
}

/**
 * The loader's one-shot argument list (`[...flags, wav]`) -> the server's: wav
 * dropped, `--num-threads` renamed, a port and a silent log file added (the
 * server's default log file is ./log.txt in the working directory).
 */
function serverArgs(loaderArgs, { port, logFile }) {
  const flags = loaderArgs.slice(0, -1).map((a) => (a.startsWith('--num-threads=') ? a.replace('--num-threads=', '--num-work-threads=') : a));
  return [...flags, `--port=${port}`, `--log-file=${logFile}`];
}

/** The websocket server beside the sherpa executable, or null when the build does not ship it. */
function serverPathFor(binaryPath, _platform = process.platform, exists = fs.existsSync) {
  if (!binaryPath) return null;
  const dir = path.dirname(path.resolve(binaryPath));
  for (const name of [`${SERVER_BASE}.exe`, SERVER_BASE]) {
    const p = path.join(dir, name);
    if (exists(p)) return p;
  }
  return null;
}

module.exports = { SERVER_BASE, decodeWav16, buildFrame, serverArgs, serverPathFor };
