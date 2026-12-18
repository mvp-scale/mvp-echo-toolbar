# Lane F handoff (captain)

Code is wired. The addon is NOT yet a dependency, so until you add it the host declines and every dictation uses spawn-per-call (safe, tested).

Needed in `mvp-echo-toolbar/package.json` (not edited by lane F):
- `dependencies`: `"sherpa-onnx-node": "2.0.4"` (V: npm 2.0.4, Apache-2.0, same version as the pinned exe). Platform binary is the optional package `sherpa-onnx-win-x64` (A: same version; on Linux the probe pulled `sherpa-onnx-linux-x64`). Confirm CI `npm install` pulls it (not run on Windows).
- electron-builder `asarUnpack`: `node_modules/sherpa-onnx-node/**` and `node_modules/sherpa-onnx-win-x64/**` (native files cannot load from the asar). `addon-backend.js` rewrites `app.asar/` to `app.asar.unpacked/` for the worker path (A: unverified in a packaged exe).
- Probes: `probes/persistent-addon/{probe,pool-probe}.cjs`, run against a scratch `npm i sherpa-onnx-node` (/tmp/laneF-addon).

Outside lane F: `test/persist-after-proof.test.js` test 4 fails because it installs `local-fluid-speech-pro`, now unavailable (captain's demotion). Point it at another row.
