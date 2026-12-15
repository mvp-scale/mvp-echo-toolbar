/** WP1 — model registry: the shipped data validates, bad rows are rejected, lookups behave. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const reg = require('../app/stt/model-registry');
const DATA = require('../app/stt/model-registry.json');

const clone = (o) => JSON.parse(JSON.stringify(o));
const docWith = (mutate) => { const d = clone(DATA); mutate(d.models, d); return d; };
const row = (models, id) => models.find((m) => m.id === id);
const errorsOf = (doc) => reg.validate(doc).errors.join('\n');

const EXPECTED_IDS = [
  'local-fast', 'webgpu-parakeet-0.6b',
  'local-cohere-nano', 'webgpu-cohere-nano', 'local-fluid-speech-pro', 'webgpu-fluid-speech-pro',
  'local-parakeet-redux', 'webgpu-parakeet-redux', 'local-phonon-2.5-en', 'webgpu-phonon-2.5-en',
  'local-whistle', 'webgpu-whistle',
];

describe('shipped registry', () => {
  test('validates with no errors', () => {
    assert.deepStrictEqual(reg.validation.errors, []);
    assert.deepStrictEqual(reg.validate(DATA), { ok: true, errors: [] });
  });

  test('has a row for each control and each of the five models on CPU and WebGPU, and no remote row', () => {
    assert.deepStrictEqual(reg.list().map((r) => r.id).sort(), [...EXPECTED_IDS].sort());
    assert.ok(!reg.list().some((r) => /remote/.test(r.id) || r.loader === 'remote-http'));
  });

  test('ready rows are the controls plus the CPU rows with a real run; statuses say the true reason', () => {
    assert.deepStrictEqual(reg.list().filter((r) => r.status === 'ready').map((r) => r.id).sort(),
      ['local-fast', 'local-fluid-speech-pro', 'local-parakeet-redux', 'local-whistle', 'webgpu-parakeet-0.6b']);
    assert.strictEqual(reg.get('local-cohere-nano').status, 'unavailable');
    assert.match(reg.get('local-cohere-nano').statusReason, /newer than v2\.0\.4/);
    assert.strictEqual(reg.get('local-cohere-nano').blockerSource, 'https://github.com/k2-fsa/sherpa-onnx/pull/4481');
    assert.strictEqual(reg.get('webgpu-whistle').status, 'retired');
    assert.match(reg.get('webgpu-whistle').statusReason, /CPU only/);
    for (const r of reg.list()) assert.ok(!/experimental/i.test(r.statusReason || ''), r.id);
  });

  test('the seven wrong reasons are gone', () => {
    // Cohere GPU: the ONNX decoder is published; only the loader is missing.
    assert.doesNotMatch(reg.get('webgpu-cohere-nano').statusReason, /decoder, which this version does not include/);
    assert.match(reg.get('webgpu-cohere-nano').statusReason, /loader/);
    // Redux GPU: an ONNX export exists; the blocker is the ORT-web engine.
    assert.doesNotMatch(reg.get('webgpu-parakeet-redux').statusReason, /No WebGPU build exists/);
    assert.match(reg.get('webgpu-parakeet-redux').statusReason, /1\.30/);
    // Redux CPU: a build exists and runs (from the official k2-fsa archive).
    assert.strictEqual(reg.get('local-parakeet-redux').status, 'ready');
    // Phonon CPU: runs on ORT CPU; the blocker is conversion + hosting, not "no CPU build".
    assert.doesNotMatch(reg.get('local-phonon-2.5-en').statusReason, /No CPU build/);
    assert.match(reg.get('local-phonon-2.5-en').statusReason, /conversion/);
    // Whistle: CPU runs through Cactus; the GPU row is retired.
    assert.strictEqual(reg.get('local-whistle').status, 'ready');
    // Phonon GPU: the fp32 decoder, as the model card's demo uses.
    for (const v of ['fp16', 'fp32']) {
      assert.strictEqual(reg.filesFor('webgpu-phonon-2.5-en', v).find((f) => f.key === 'decoderUrl').name, 'decoder_joint-model.onnx');
    }
  });

  test('sherpa rows need sherpa-onnx 2.0.4 and say so; Cohere needs a later release', () => {
    for (const id of ['local-fast', 'local-fluid-speech-pro', 'local-parakeet-redux']) {
      assert.strictEqual(reg.get(id).requires.sherpaMin, '2.0.4', id);
      assert.strictEqual(reg.get(id).requires.line, 'bundled sherpa-onnx 2.0.4', id);
    }
    assert.strictEqual(reg.get('local-cohere-nano').requires.sherpaMin, '>2.0.4');
  });

  test('every ready CPU row carries a real-run evidence record', () => {
    for (const r of reg.list().filter((x) => x.engine === 'local' && x.status === 'ready')) {
      assert.ok(r.evidence && r.evidence.date && Number.isFinite(r.evidence.wer) && r.evidence.wer <= 0.3, r.id);
    }
  });

  test('the Redux row installs from the official k2-fsa archive, files and hashes recorded', () => {
    const r = reg.get('local-parakeet-redux');
    const a = r.variants.int8.archive;
    assert.strictEqual(a.url, 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-redux-int8.tar.bz2');
    assert.strictEqual(a.bytes, 327703955);
    assert.strictEqual(a.sha256, '6f76c0ff70de59cc4f23fa046a7449e6d7448ac6473496e923b2a65afe4dba32');
    assert.deepStrictEqual(r.variants.int8.files.map((f) => [f.name, f.arg, f.bytes]), [
      ['encoder.int8.onnx', '--encoder', 652282360], ['decoder.int8.onnx', '--decoder', 11845274],
      ['joiner.int8.onnx', '--joiner', 6355277], ['tokens.txt', '--tokens', 93939],
    ]);
  });

  test('every row has a licence with all four fields', () => {
    for (const r of reg.list()) {
      for (const f of ['spdx', 'attribution', 'url', 'notice']) assert.ok(r.licence[f], `${r.id} licence.${f}`);
    }
  });

  test('the v2 control keeps its legacy store names and today\'s byte counts', () => {
    assert.strictEqual(reg.storePath('webgpu-parakeet-0.6b', 'fp16', 'encoder-model.fp16.onnx'), 'encoder-model.fp16.onnx');
    const fp16 = reg.filesFor('webgpu-parakeet-0.6b', 'fp16');
    assert.deepStrictEqual(fp16.map((f) => [f.name, f.bytes, f.key]), [
      ['encoder-model.fp16.onnx', 1238960452, 'encoderUrl'],
      ['decoder_joint-model.int8.onnx', 8998286, 'decoderUrl'],
      ['vocab.txt', 10409, 'tokenizerUrl'],
    ]);
    const data = reg.filesFor('webgpu-parakeet-0.6b', 'fp32').find((f) => f.name === 'encoder-model.onnx.data');
    assert.strictEqual(data.bytes, 2435420160);
    assert.deepStrictEqual(data.parts, ['encoder-model.onnx.data.part0', 'encoder-model.onnx.data.part1']);
  });

  test('new GPU models get a prefixed flat name, CPU models their own folder, bundled has none', () => {
    assert.strictEqual(reg.storePath('webgpu-phonon-2.5-en', 'fp16', 'vocab.txt'), 'phonon25__vocab.txt');
    assert.strictEqual(reg.storePath('local-fluid-speech-pro', 'int8', 'vocab.txt'), path.join('cpu', 'fluidpro', 'vocab.txt'));
    assert.strictEqual(reg.storePath('local-fast', 'int8', 'model.int8.onnx'), null);
    assert.strictEqual(reg.storePath('local-fast', 'nope', 'model.int8.onnx'), null);
    assert.strictEqual(reg.storePath('nope', 'fp16', 'x'), null);
  });

  test('v2 vocab.txt and Phonon vocab.txt cannot collide in the flat served folder', () => {
    assert.notStrictEqual(reg.storePath('webgpu-parakeet-0.6b', 'fp16', 'vocab.txt'),
      reg.storePath('webgpu-phonon-2.5-en', 'fp16', 'vocab.txt'));
  });
});

describe('lookups', () => {
  test('get returns the row or null; list and forEngine filter', () => {
    assert.strictEqual(reg.get('local-fast').engine, 'local');
    assert.strictEqual(reg.get('missing'), null);
    assert.ok(reg.forEngine('local').every((r) => r.id.startsWith('local-')));
    assert.ok(reg.forEngine('webgpu').every((r) => r.id.startsWith('webgpu-')));
    assert.strictEqual(reg.forEngine('local').length + reg.forEngine('webgpu').length, reg.list().length);
    assert.deepStrictEqual(reg.forEngine('remote'), []);
  });

  test('filesFor gives each file its store path and null for an unknown variant', () => {
    const files = reg.filesFor('webgpu-phonon-2.5-en', 'fp16');
    assert.deepStrictEqual(files.map((f) => f.store), ['phonon25__encoder-model.fp16.onnx', 'phonon25__decoder_joint-model.onnx', 'phonon25__vocab.txt']);
    assert.strictEqual(reg.filesFor('webgpu-phonon-2.5-en', 'int4'), null);
  });

  test('rows are frozen, so a caller cannot edit the shipped registry', () => {
    assert.throws(() => { 'use strict'; reg.get('local-fast').status = 'retired'; }, TypeError);
  });
});

describe('LOADERS and loadability', () => {
  test('every loader a row names is known, and runtime:false rows are unavailable', () => {
    for (const r of reg.list()) {
      const l = reg.LOADERS[r.loader];
      assert.ok(l, `${r.id} loader ${r.loader}`);
      assert.strictEqual(l.engine, r.engine);
      if (!l.runtime) assert.ok(['unavailable', 'retired'].includes(r.status), r.id);
    }
  });

  test('the controls and runnable experimental rows are not blocked by their loader', () => {
    assert.deepStrictEqual(reg.loadability(reg.get('local-fast'), null), { ok: true });
    const rec = { files: [] };
    assert.deepStrictEqual(reg.loadability(reg.get('webgpu-phonon-2.5-en'), rec, { ok: true }), { ok: true });
  });

  test('codes: model-unavailable, loader-unavailable, not-installed, damaged', () => {
    assert.strictEqual(reg.loadability(null, null).code, 'model-unavailable');
    const cohere = reg.loadability(reg.get('local-cohere-nano'), null);
    assert.strictEqual(cohere.code, 'model-unavailable');
    assert.strictEqual(cohere.reason, reg.get('local-cohere-nano').statusReason);
    // A saved id whose row was demoted to experimental on a loader with no runtime: the loader is the blocker.
    const demoted = { ...clone(reg.get('local-cohere-nano')), status: 'experimental' };
    assert.strictEqual(reg.loadability(demoted, null).code, 'loader-unavailable');
    assert.strictEqual(reg.loadability(reg.get('webgpu-phonon-2.5-en'), null).code, 'not-installed');
    assert.strictEqual(reg.loadability(reg.get('webgpu-phonon-2.5-en'), { damaged: true }).code, 'damaged');
    assert.strictEqual(reg.loadability(reg.get('webgpu-phonon-2.5-en'), {}, { ok: false, code: 'damaged' }).code, 'damaged');
  });
});

describe('validator rejects bad rows', () => {
  test('wrong prefix for the engine', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fast').id = 'webgpu-fast'; })), /id must start with local-/);
  });
  test('duplicate id', () => {
    assert.match(errorsOf(docWith((m) => { m.push(clone(row(m, 'local-fast'))); })), /duplicate id/);
  });
  test('duplicate storeKey', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'local-whistle').storeKey = 'fluidpro'; })), /duplicate storeKey fluidpro/);
  });
  test('empty storeKey on a row that is neither bundled nor legacy', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'local-whistle').storeKey = ''; })), /empty storeKey/);
  });
  test('missing or incomplete licence', () => {
    assert.match(errorsOf(docWith((m) => { delete row(m, 'local-fast').licence; })), /licence needs/);
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fast').licence.notice = ''; })), /licence needs/);
  });
  test('unknown loader', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fast').loader = 'nope'; })), /unknown loader nope/);
  });
  test('loader of the wrong engine', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fast').loader = 'parakeet-js'; })), /belongs to engine webgpu/);
  });
  test('a loader with no runtime cannot back an experimental row', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'webgpu-whistle').status = 'experimental'; })), /no runtime/);
  });
  test('shortReason is optional text of at most 30 characters', () => {
    assert.strictEqual(errorsOf(docWith((m) => { row(m, 'local-whistle').shortReason = 'needs the Cactus engine'; })), '');
    assert.match(errorsOf(docWith((m) => { row(m, 'local-whistle').shortReason = 'x'.repeat(31); })), /shortReason/);
    assert.match(errorsOf(docWith((m) => { row(m, 'local-whistle').shortReason = 7; })), /shortReason/);
  });
  test('every shipped unavailable row has a hand-written shortReason', () => {
    for (const r of reg.list().filter((x) => x.status === 'unavailable')) {
      assert.ok(typeof r.shortReason === 'string' && r.shortReason.length <= 30, r.id);
    }
  });
  test('invalid status', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fast').status = 'beta'; })), /invalid status/);
  });
  test('unavailable and experimental rows need a reason', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'local-cohere-nano').statusReason = null; })), /need a statusReason/);
  });
  test('non-numeric, zero and fractional sizes', () => {
    for (const bad of ['12', 0, -5, 1.5, undefined]) {
      assert.match(errorsOf(docWith((m) => { row(m, 'local-fast').variants.int8.files[0].bytes = bad; })), /bytes/, String(bad));
    }
  });
  test('null bytes needs a note, and a ready row may not have it', () => {
    assert.match(errorsOf(docWith((m) => {
      const f = row(m, 'local-fast').variants.int8.files[0]; f.bytes = null; f.note = 'x';
    })), /ready row needs exact bytes/);
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fluid-speech-pro').variants.int8.files[0].bytes = null; })), /null bytes needs a note/);
  });
  test('every row needs a compact `short` name', () => {
    assert.match(errorsOf(docWith((m) => { delete row(m, 'local-fast').short; })), /short missing/);
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fast').short = ''; })), /short missing/);
  });
  test('bad sha256', () => {
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fast').variants.int8.files[0].sha256 = 'abc'; })), /sha256/);
    assert.deepStrictEqual(reg.validate(docWith((m) => { row(m, 'local-fast').variants.int8.files[0].sha256 = 'a'.repeat(64); })).errors, []);
  });
  test('two rows storing the same file', () => {
    assert.match(errorsOf(docWith((m) => {
      const phonon = row(m, 'webgpu-phonon-2.5-en');
      phonon.storeKey = '';
      phonon.legacyNames = true;
      row(m, 'webgpu-parakeet-0.6b').legacyNames = true;
    })), /second empty storeKey|also used by/);
  });
  test('file without key, arg or sidecarOf; missing variants on an installable row', () => {
    assert.match(errorsOf(docWith((m) => { delete row(m, 'local-fast').variants.int8.files[0].arg; })), /needs key, arg or sidecarOf/);
    assert.match(errorsOf(docWith((m) => { row(m, 'local-fluid-speech-pro').variants = {}; })), /has no variants/);
  });
  test('a sidecar must sit in the same folder as its parent file (R1)', () => {
    const files = (m) => row(m, 'local-fluid-speech-pro').variants.int8.files;
    assert.strictEqual(reg.validate(DATA).ok, true);
    assert.match(errorsOf(docWith((m) => {
      files(m).find((f) => f.sidecarOf === 'encoder-model.int8.onnx').name = 'weights/encoder-model.int8.onnx.data';
    })), /sidecar must be in the same folder as encoder-model\.int8\.onnx/);
    assert.match(errorsOf(docWith((m) => {
      files(m).find((f) => f.sidecarOf === 'joiner.int8.onnx').sidecarOf = 'missing.onnx';
    })), /sidecarOf missing\.onnx is not a file of this variant/);
    // A parent and sidecar that share a subfolder are fine.
    assert.strictEqual(reg.validate(docWith((m) => {
      for (const f of files(m)) if (f.name.startsWith('decoder.int8')) { f.name = `sub/${f.name}`; if (f.sidecarOf) f.sidecarOf = `sub/${f.sidecarOf}`; }
    })).ok, true);
  });
  test('a document without models', () => {
    assert.strictEqual(reg.validate({}).ok, false);
    assert.strictEqual(reg.validate(null).ok, false);
  });
});

describe('compact names and pinned sources (picker v2)', () => {
  test('the compact names are the ones the picker shows', () => {
    const shorts = Object.fromEntries(reg.list().map((r) => [r.id, r.short]));
    assert.deepStrictEqual(shorts, {
      'local-fast': 'Parakeet 110m', 'webgpu-parakeet-0.6b': 'Parakeet v2',
      'local-cohere-nano': 'Cohere Nano 2', 'webgpu-cohere-nano': 'Cohere Nano 2',
      'local-fluid-speech-pro': 'Fluid Pro', 'webgpu-fluid-speech-pro': 'Fluid Pro',
      'local-parakeet-redux': 'Redux', 'webgpu-parakeet-redux': 'Redux',
      'local-phonon-2.5-en': 'Phonon 2.5', 'webgpu-phonon-2.5-en': 'Phonon 2.5',
      'local-whistle': 'Whistle', 'webgpu-whistle': 'Whistle',
    });
  });

  test('every installable row is pinned: a 40-hex revision, exact bytes and a sha256 for every file', () => {
    for (const r of reg.list().filter((x) => ['ready', 'experimental'].includes(x.status) && !x.bundled && !x.mirror)) {
      assert.match(r.upstream.revision, /^[0-9a-f]{40}$/, `${r.id} revision`);
      for (const [v, spec] of Object.entries(r.variants)) {
        for (const f of spec.files) {
          assert.ok(Number.isInteger(f.bytes) && f.bytes > 0, `${r.id}/${v}/${f.name} bytes`);
          assert.match(f.sha256, /^[0-9a-f]{64}$/, `${r.id}/${v}/${f.name} sha256`);
        }
      }
    }
  });

  test('a row with no usable files stays unavailable, with its real reason and its source', () => {
    for (const id of ['local-phonon-2.5-en', 'webgpu-parakeet-redux', 'local-cohere-nano', 'webgpu-cohere-nano']) {
      const r = reg.get(id);
      assert.strictEqual(r.status, 'unavailable', id);
      assert.deepStrictEqual(r.variants, {}, id);
      assert.strictEqual(r.blocked, true, id);
      assert.match(r.blockerSource, /^https:\/\//, id);
    }
    assert.match(reg.get('local-phonon-2.5-en').statusReason, /conversion/);
  });

  test('Fluid lists the sidecar .data files of every graph, and the GPU row maps the decoder .data to decoderDataUrl', () => {
    const cpu = reg.filesFor('local-fluid-speech-pro', 'int8').map((f) => f.name);
    for (const g of ['encoder-model.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx']) {
      assert.ok(cpu.includes(g) && cpu.includes(`${g}.data`), g);
    }
    const gpu = reg.filesFor('webgpu-fluid-speech-pro', 'fp32');
    assert.strictEqual(gpu.find((f) => f.key === 'decoderDataUrl').name, `${gpu.find((f) => f.key === 'decoderUrl').name}.data`);
  });
});
