// usage: node long-clip.mjs <in.wav 16k mono s16> <out.wav> <repeat>  (silence gap of 0.6 s between repeats)
import fs from 'node:fs';
const [inp, out, rep] = process.argv.slice(2);
const b = fs.readFileSync(inp); const pcm = b.subarray(44); const gap = Buffer.alloc(19200);
const parts = []; for (let i = 0; i < +rep; i++) { parts.push(pcm, gap); }
const data = Buffer.concat(parts); const h = Buffer.from(b.subarray(0, 44));
h.writeUInt32LE(36 + data.length, 4); h.writeUInt32LE(data.length, 40);
fs.writeFileSync(out, Buffer.concat([h, data]));
