#!/usr/bin/env node
/**
 * Probe: does Fluid Speech Pro (CPU) really run through the sherpa-onnx loader
 * the way the registry says? Reproduces the "Probe results" table in
 * _review/full-scan/switching-plan.md. Exit 0 = every fact matches, 1 = a
 * mismatch, 2 = a prerequisite is missing (nothing was proven either way).
 *
 * It builds the command line with the REAL loader (app/stt/adapters/loaders/
 * sherpa-transducer.js) from the REAL registry row, then runs a Linux sherpa-
 * onnx of the same version as the bundled Windows exe.
 *
 *   node scripts/probe-models.mjs \
 *     --sherpa-dir /tmp/probe-sherpa/sherpa-onnx-v1.12.23-linux-x64-shared-no-tts \
 *     --model-dir  /tmp/probe-fluid   (the 7 int8 files of the pinned commit)
 *     --wav <16 kHz speech wav> --ref "<the words spoken>"
 *
 * Nothing here downloads or writes inside the repo. Spoken text is only ever
 * compared, never printed (word counts and WER only).
 */
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROW_ID = 'local-fluid-speech-pro';
const EXPECT_VERSION = '1.12.23';
const MAX_WER = 0.2;

function argv(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

// ---- minimal protobuf reader: ModelProto.metadata_props (field 14) -------------
function readVarint(buf, pos) {
  let result = 0n; let shift = 0n;
  for (;;) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7n;
  }
  return [result, pos];
}

/** @returns {Record<string,string>} the model's metadata_props. */
export function readOnnxMetadata(file) {
  const buf = fs.readFileSync(file);
  const props = {};
  let pos = 0;
  while (pos < buf.length) {
    let tag; [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n); const wire = Number(tag & 7n);
    if (wire === 0) { [, pos] = readVarint(buf, pos); continue; }
    if (wire === 1) { pos += 8; continue; }
    if (wire === 5) { pos += 4; continue; }
    if (wire !== 2) throw new Error(`unexpected protobuf wire type ${wire}`);
    let len; [len, pos] = readVarint(buf, pos);
    const end = pos + Number(len);
    if (field === 14) { // StringStringEntryProto {1: key, 2: value}
      let p = pos; let key = ''; let val = '';
      while (p < end) {
        let t; [t, p] = readVarint(buf, p);
        let l; [l, p] = readVarint(buf, p);
        const s = buf.toString('utf8', p, p + Number(l));
        if (Number(t >> 3n) === 1) key = s; else val = s;
        p += Number(l);
      }
      props[key] = val;
    }
    pos = end;
  }
  return props;
}

function words(s) { return s.toLowerCase().replace(/[^a-z' ]+/g, ' ').split(/\s+/).filter(Boolean); }
function wer(ref, hyp) {
  const r = words(ref); const h = words(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 0; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) {
    for (let j = 1; j <= h.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    }
  }
  return r.length ? d[r.length][h.length] / r.length : 1;
}

const sherpaDir = argv('sherpa-dir', '/tmp/probe-sherpa/sherpa-onnx-v1.12.23-linux-x64-shared-no-tts');
const modelDir = argv('model-dir', '/tmp/probe-fluid');
const wav = argv('wav', '/tmp/probe-wav/sherpa-onnx-nemo-ctc-en-conformer-small/test_wavs/0.wav');
const ref = argv('ref', 'AFTER EARLY NIGHTFALL THE YELLOW LAMPS WOULD LIGHT UP HERE AND THERE THE SQUALID QUARTER OF THE BROTHELS');
const exe = path.join(sherpaDir, 'bin', 'sherpa-onnx-offline');
const verExe = path.join(sherpaDir, 'bin', 'sherpa-onnx-version');

// ---- the registry row and the args the loader builds -----------------------------
const registry = require(path.join(root, 'app/stt/model-registry.js'));
const row = registry.get(ROW_ID);
const loader = require(path.join(root, 'app/stt/adapters/loaders/sherpa-transducer.js'));
const variant = row.variants[row.defaultVariant];
const files = variant.files.filter((f) => f.arg).map((f) => ({ arg: f.arg, path: path.join(modelDir, f.name) }));
const built = loader.buildArgs({ files, audioPath: wav });

const missing = [exe, verExe, wav, ...variant.files.map((f) => path.join(modelDir, f.name))].filter((p) => !fs.existsSync(p));
if (missing.length || !built.ok) {
  console.error(`probe: prerequisites missing: ${missing.join(', ') || built.error}`);
  process.exit(2);
}

const results = [];
function check(id, what, ok, detail) { results.push({ id, what, ok, detail }); }
const env = { ...process.env, LD_LIBRARY_PATH: path.join(sherpaDir, 'lib') };
const run = (cwd) => spawnSync(exe, built.args, { cwd, env, encoding: 'utf8', timeout: 180000, maxBuffer: 1 << 26 });

// 0. version, and that every pinned file is on disk at the registry size
const version = spawnSync(verExe, [], { env, encoding: 'utf8' }).stdout || '';
check('P0', `sherpa-onnx is ${EXPECT_VERSION} (same as the bundled exe)`, version.includes(`version : ${EXPECT_VERSION}`), version.split('\n')[0]);
const badSize = variant.files.filter((f) => fs.statSync(path.join(modelDir, f.name)).size !== f.bytes).map((f) => f.name);
check('P1', 'model files match the registry byte sizes', badSize.length === 0, badSize.join(',') || `${variant.files.length} files`);

// (a) cwd = the model folder vs an unrelated folder
const unrelated = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-cwd-'));
const inModel = run(modelDir);
const sidecar = variant.files.find((f) => f.sidecarOf && f.sidecarOf === variant.files.find((x) => x.arg === '--encoder').name);
check('A1', 'cwd = model folder: sherpa finds the .data sidecar and exits 0', inModel.status === 0, `exit ${inModel.status}`);
const elsewhere = run(unrelated);
fs.rmSync(unrelated, { recursive: true, force: true });
check('A2', 'cwd = unrelated folder: sherpa fails naming the .data sidecar (R1)',
  elsewhere.status !== 0 && (elsewhere.stderr || '').includes(`[${sidecar.name}]`),
  elsewhere.status === null ? `killed by ${elsewhere.signal}` : `exit ${elsewhere.status}`);

// (b) it loads as a TDT transducer and transcribes real speech
let hyp = '';
for (const l of `${inModel.stdout}\n${inModel.stderr}`.split('\n')) {
  if (!l.startsWith('{')) continue;
  try { const j = JSON.parse(l); if (typeof j.text === 'string') hyp = j.text; } catch { /* not the result line */ }
}
const e = wer(ref, hyp);
check('B1', `real speech transcribed (WER <= ${MAX_WER})`, hyp.length > 0 && e <= MAX_WER,
  `words ${words(hyp).length}/${words(ref).length} wer=${e.toFixed(2)}`);

// (c) encoder metadata: the url field carries 'tdt'
const meta = readOnnxMetadata(path.join(modelDir, variant.files.find((f) => f.arg === '--encoder').name));
check('C1', "encoder metadata `url` contains 'tdt'", /tdt/i.test(meta.url || ''), `url=${meta.url || '(none)'} model_type=${meta.model_type || '-'} feat_dim=${meta.feat_dim || '-'} vocab_size=${meta.vocab_size || '-'}`);

let bad = 0;
for (const r of results) {
  if (!r.ok) bad++;
  console.log(`${r.ok ? 'MATCH   ' : 'MISMATCH'} ${r.id} ${r.what} -- ${r.detail}`);
}
console.log(bad ? `probe: ${bad} mismatch(es)` : 'probe: all facts match');
process.exit(bad ? 1 : 0);
