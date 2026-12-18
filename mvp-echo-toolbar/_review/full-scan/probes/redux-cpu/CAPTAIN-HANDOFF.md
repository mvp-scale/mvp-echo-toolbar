# Redux 4-bit encoder on the ORT CPU EP (lane E probe)

Tags: V = run now, R = from the cited doc, A = my arithmetic/assumption. Runs are **Linux native CPU** (not Windows, not Wine).

## Result (V, `probe.mjs`, onnxruntime-node 1.30.0, parakeet.js 1.4.4 with injected ort, JS mel)
Files: mrfakename/parakeet-redux-ONNX rev 0f1264f: `encoder-model.onnx` (4-bit MatMulNBits) + `decoder_joint-model.int8.onnx` + `vocab.txt`.

| set | pooled WER | per clip (ref / a / b) | load | RTF (4 thr) | silence words |
|---|---|---|---|---|---|
| this probe, ORT CPU EP, 4 threads | **0.074** | 0 / 0.048 / 0.119 | 1.7-2.3 s | 0.11-0.17 | 0 |
| same, 8 threads | 0.074 | same | 1.9 s | 0.08-0.12 | 0 |
| same, clip b split at the quietest point (SPLIT=1) | 0.074 | same | - | 0.13-0.16 | 0 |
| ORT-Web wasm EP in Electron (ort-ab, A-redux-wasm.json) | 0.074 | 0 / 0.048 / 0.119 | 5.3 s | 0.29-0.77 | 0 |
| k2 int8 archive via sherpa (all-models-plan P18, R) | 0.074 | - | - | - | - |
| sherpa 4-bit split (our own split files, P18, R) | 0.062 | - | - | 0.099 warm | - |

Eval set = ref clip + 2 FLEURS en clips, 81 words (the P18 set). One word is 0.012.

## Verdict
- The 4-bit encoder **runs on the ORT CPU EP and gives the same WER as the k2 int8 archive on this set (0.074 = 0.074)**. So it is **not shown better** here. I could not reproduce the archive's FLEURS 13.86 % vs 7.62 %: the HF datasets-server refuses `google/fleurs` (scan limit), and 81 words cannot separate the two. UNKNOWN until a >= 500-word set runs both.
- Faster than the archive route on paper (4-bit encoder 344 MB vs 482 MB archive), but this route needs an ORT runtime in the app that does not exist today (`onnxruntime-node` is NOT in package.json; only `onnxruntime-web`) and a combined-decoder TDT loop (parakeet.js has it, MIT).
- **Recommendation: leave `local-parakeet-redux` as it is (unavailable, with the measured reason).** Measured reason text: "ORT CPU EP with the 4-bit encoder gives WER 0.074 on the 81-word eval set, equal to the int8 archive (0.074); the archive's FLEURS table (13.86 % vs 7.62 % fp32) could not be reproduced here." The better CPU route is the sherpa 4-bit split (0.062, P6/P18) once our files are published (decision D3), with no loader change.
- I did **not** build `redux-ort.*` (no pass-with-margin, no runtime to host it). `probe.mjs` is the reproducible check.

## Commands
`node probe.mjs <dir with node_modules/onnxruntime-node 1.30.0> <dir with the 3 files> 4` (`SPLIT=1` splits clips over 18 s).
Needs `/tmp/probe-evalset/*` (2 FLEURS clips + .txt) and `test/fixtures/wine-ref/ref.*`.

## Registry rows to change: none.
