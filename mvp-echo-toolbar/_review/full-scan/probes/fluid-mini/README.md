# Fluid Mini probe (lane C)
Cache (outside repo): ~/.cache/mvp-echo-probes/fluid-mini/{model (mosiah rev 4c63803), venv (numpy + onnxruntime 1.30.0), nodeort (onnxruntime-node/web 1.30.0), out}
1. `venv/bin/python -I dump_ref.py <model> <out> name=<wav>...`  reference dump (fm_reference.py = transcribe.py with a stdlib wav reader)
2. `node long-clip.mjs ref.wav long.wav 9`  65 s clip (exercises the split)
3. `node compare.mjs <cache> <name> <wav> [truth.txt]`  JS port (onnxruntime-node) vs reference: counts, WER, timings
4. `node ortweb-wasm.mjs <cache> <wav>`  same port on onnxruntime-web (wasm EP)
Test: `node --import ./testkit/register-ts.mjs --test test/fluid-mini.test.mjs`
