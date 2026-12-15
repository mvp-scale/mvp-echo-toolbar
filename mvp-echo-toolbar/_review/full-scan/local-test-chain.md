# Local test chain

Goal: reproduce Windows behaviour on the Linux dev box so a bug is found in
minutes, not after a GitHub build.

## Layer 2: Wine CPU conformance check

```
npm run wine-check                      # every CPU row that is not unavailable
npm run wine-check -- --row <id>        # one row
npm run wine-check -- --seed-dir <dir>  # reuse a folder of already-downloaded files
```

Options: `--max-wer 0.3`, `--timeout-ms 240000`, `--no-control`.
Needs `wine` on PATH. Prefix: `$HOME/.cache/mvp-echo-wine` (`MVP_WINE_PREFIX` to
change; Wine refuses `/tmp`), `WINEDEBUG=-all`, `WINEARCH=win64`. Model cache:
`$HOME/.cache/mvp-echo-test-models` (`MVP_TEST_MODELS_DIR`), never inside the repo.

### What it does, per row

1. Ensures the row's files are in the cache: downloads each missing file from the
   row's pinned source (the app's own `sourceFor`/`downloadFile`), checking size
   and sha256 from the registry. A row with no source, or a file with no sha256,
   is refused and the line says so. `--seed-dir` copies a local file only when its
   sha256 matches. Bundled rows use the repo's `sherpa_onnx_models`.
2. Load proof: 1 s of silence through the real Windows
   `sherpa-onnx-bin/MVP-Echo CPU Engine (sherpa-onnx).exe` under Wine.
3. Real dictation on `test/fixtures/wine-ref/ref.wav` (LibriSpeech, CC-BY-4.0, see
   `ATTRIBUTION.txt`), then word error rate against `ref.txt` (lower-case,
   punctuation stripped).
4. Sidecar rows (a file marked `sidecarOf`) also run the load proof once with the
   WRONG cwd (the bin folder). That must fail; if it passes, the harness is blind
   to the Windows bug and the run fails.

Output: one line per row, `PASS|FAIL <id> load=<ms> rtf=<x> wer=<x> words=<n>
reason=<short>`, `CONTROL...` lines, a `SUMMARY` line, and a non-zero exit on any
FAIL. Only word counts and WER are printed; transcripts are never printed or logged.

### Why it cannot drift from the app

The arguments come from the loader (`app/stt/adapters/loaders/*.buildArgs`), the
files and working directory from `LocalModelManager` (`getModelFiles`, `getRunDir`),
the process run, timeout and output parsing from the loader's own `transcribe`
(`sherpa-process.runSherpa`). The one translation is the path syntax
(`/abs` to `Z:/abs`, `mapArgs`), and the process is `wine <exe> ...`. Unit tests:
`test/wine-check.test.mjs` (they run in `npm run gate` without Wine or network).

### What it proves

- The shipped Windows sherpa exe loads each CPU row from the cwd the app uses, and
  fails from the wrong one (the 0xc0000409 / ".data" bug class).
- The row's pinned files have the registry's size and sha256, and the loader's
  flags are accepted by that exe version.
- The model transcribes real speech with sane accuracy.

### What it cannot prove

- Anything about Electron, the UI, IPC, installer, antivirus, or Windows paths
  with spaces/Unicode/long names (Wine paths are Linux-shaped, `Z:`).
- GPU/WebGPU rows (no GPU here) and server rows.
- Real Windows speed: `load` and `rtf` include Wine start-up and are only
  comparable run to run on this machine. `rtf` is one cold process per dictation,
  as the app runs it.
- Windows-only failure modes (DLL search order, `PATH` length, SmartScreen).
