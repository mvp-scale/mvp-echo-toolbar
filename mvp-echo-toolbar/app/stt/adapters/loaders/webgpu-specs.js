/**
 * Main-side load-spec builders for the WebGPU loaders.
 *
 * The loaders themselves run in the renderer's worker (WP5). Main only turns a
 * registry row into the spec the worker's `init` receives:
 *   { modelId, loader, variant, urls: {<key>: url}, filenames, loaderOptions }
 * and refuses, honestly, for loaders whose runtime is not in this build. Nothing
 * here fetches, reads a file or throws.
 *
 * `files` are the variant's file entries as `registry.filesFor` returns them
 * (`{name, key?, ...}`); `urlFor(file)` maps one to the URL the worker fetches.
 */
const { makeUnavailableLoader, unavailableMessage } = require('./unavailable');

function refusal(row, reason) {
  return { ok: false, code: 'loader-unavailable', error: unavailableMessage(row, reason) };
}

const parakeetJs = {
  name: 'parakeet-js',
  runtime: true,
  build(row, variant, files, urlFor) {
    const urls = {};
    for (const f of files) {
      if (f && f.key) urls[f.key] = urlFor(f);
    }
    if (!urls.encoderUrl || !urls.decoderUrl || !urls.tokenizerUrl) {
      return { ok: false, code: 'not-installed', error: 'model files missing for: encoder, decoder or tokenizer' };
    }
    const { filenames: declared, ...loaderOptions } = row.loaderOptions || {};
    // parakeet.js keys external data on the upstream graph names, which can
    // differ from where the store keeps the file, so they travel with the spec.
    const nameOf = (key) => (files.find((f) => f.key === key) || {}).name;
    const filenames = declared || { encoder: nameOf('encoderUrl'), decoder: nameOf('decoderUrl') };
    return {
      ok: true,
      spec: { modelId: row.id, loader: 'parakeet-js', variant, urls, filenames, loaderOptions },
    };
  },
};

function stub(name, reason) {
  const base = makeUnavailableLoader(name, reason);
  return { ...base, build: (row) => refusal(row, reason) };
}

const SPEC_LOADERS = {
  'parakeet-js': parakeetJs,
  earshot: stub('earshot', 'Needs the Earshot WebGPU decoder, which this version does not include.'),
  'whistle-js': stub('whistle-js', 'Needs the Whistle WebGPU runtime, which this version does not include.'),
};

/**
 * @returns {{ok: true, spec: object} | {ok: false, code: string, error: string}}
 */
function buildLoadSpec(row, variant, files, urlFor) {
  if (!row) return { ok: false, code: 'model-unavailable', error: 'unavailable: this model is not in the registry' };
  const loader = Object.prototype.hasOwnProperty.call(SPEC_LOADERS, row.loader) ? SPEC_LOADERS[row.loader] : null;
  if (!loader) return refusal(row, 'this version has no runtime for this model');
  if (!loader.runtime) return loader.build(row);
  if (typeof urlFor !== 'function') return { ok: false, code: 'not-installed', error: 'no model source to load from' };
  return loader.build(row, variant, files || [], urlFor);
}

module.exports = { SPEC_LOADERS, buildLoadSpec };
