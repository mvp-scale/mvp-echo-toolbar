# Off switches (TODO 12)

Table in code: `app/main/switches.js`. Everything is ON by default.

Use the flag on the app's command line, or set the env var to any non-empty value (`0` also turns it off).
Set it before launch: a second launch does not change the running instance.
Startup logs one line: `Automatic behaviour switches: all on` or `... OFF: <names>`.
The capture window also logs `CaptureApp: switches off in this window: <names|none>`. It must match main's line
(`none` = `all on`); `unknown` or a mismatch means the switches did not reach the window, so do not trust a renderer switch.

| Switch | Flag | Env var | What off does |
|---|---|---|---|
| `captureRecovery` | `--no-capture-recovery` | `MVP_NO_CAPTURE_RECOVERY` | A lost capture window is not rebuilt; the tray says recording is unavailable. |
| `quitWatchdog` | `--no-quit-watchdog` | `MVP_NO_QUIT_WATCHDOG` | A stalled quit is not forced. |
| `failedState` | `--no-failed-state` | `MVP_NO_FAILED_STATE` | A failed model load or download reads as 'loading'. |
| `initRetryTimer` | `--no-init-retry-timer` | `MVP_NO_INIT_RETRY_TIMER` | No timer retries a failed model load. A later state update or hotkey press still can. |
| `strikeReset` | `--no-strike-reset` | `MVP_NO_STRIKE_RESET` | Five quiet minutes do not forgive failed loads. A new selection (and the hotkey re-grant) still does. |
| `hotkeyRegrant` | `--no-hotkey-regrant` | `MVP_NO_HOTKEY_REGRANT` | Once load retries are used up, a hotkey press grants no further attempt. |
| `gpuLossReload` | `--no-gpu-loss-reload` | `MVP_NO_GPU_LOSS_RELOAD` | A lost loaded model is reported, not reloaded, until a hotkey press or a new selection. |
| `modelPrune` | `--no-model-prune` | `MVP_NO_MODEL_PRUNE` | Superseded model files are kept, on disk and in the renderer cache. |
| `transcribeTeardown` | `--no-transcribe-teardown` | `MVP_NO_TRANSCRIBE_TEARDOWN` | Repeated transcription timeouts or device errors do not tear the GPU worker down. |
| `micSalvage` | `--no-mic-salvage` | `MVP_NO_MIC_SALVAGE` | After a mic loss the audio is held for "Retry last recording"; nothing is transcribed or copied unasked. |
| `downloadStallAbort` | `--no-download-stall-abort` | `MVP_NO_DOWNLOAD_STALL_ABORT` | Main's model download is not aborted for going silent. |
| `quitKillChildren` | `--no-quit-kill-children` | `MVP_NO_QUIT_KILL_CHILDREN` | Quit does not end child processes. |
| `quitAbortDownloads` | `--no-quit-abort-downloads` | `MVP_NO_QUIT_ABORT_DOWNLOADS` | Quit does not abort downloads or remove their .part files. |
| `forceHighPerformanceGpu` | `--no-force-high-performance-gpu` | `MVP_NO_FORCE_HIGH_PERFORMANCE_GPU` | Chromium's own GPU choice stands; on a hybrid laptop the integrated GPU may be picked (documented switch, untested for WebGPU in Electron 43). |
| `pressWarning` | `--no-press-warning` | `MVP_NO_PRESS_WARNING` | No warning when the capture window does not confirm a hotkey press (MP-05). |
| `panelNoFocus` | `--no-panel-no-focus` | `MVP_NO_PANEL_NO_FOCUS` | The live panel is an ordinary window: a click on it takes the focus, and typing waits until you click back into your app. |
| master | `--no-automatic` | `MVP_NO_AUTOMATIC` | Every switch above is off. Opt-ins are not turned on or off by it. |

## Off is not always harmless
- `initRetryTimer`, `strikeReset`, `hotkeyRegrant`: a GPU model can stay unloaded until a new selection or restart. With `hotkeyRegrant` off, once the load retries are used up, the tray, a refused press and a tray retry say to select GPU again in Settings; the popup says so after any failed load.
- `downloadStallAbort`: a dead download waits with no limit and holds the model's download lock.
- `quitKillChildren`: a child process can outlive the app. `quitAbortDownloads`: a `.part` file can remain.
- `transcribeTeardown`: a hung worker stays "ready". With `gpuLossReload` off, a teardown that does happen is not reloaded by itself.
- `micSalvage`: recordings of 2 s or less are still dropped, as with it on. The held recording follows the usual rules (memory only, one, 15 minutes).

## Not switched
| Behaviour | Why |
|---|---|
| Atomic config writes, config restore from backup | Safety fix; off could corrupt or lose settings. |
| Secret scrubbing, token and URL redaction, no dictated text in logs | Safety fix; off would leak. |
| Never-prune rules (fp16 kept; prune only after a load) | Safety fix; `modelPrune` can only delete less. |
| Deadlines on init, IPC, probe, audio graph, remote, start, stop and processing | Only turn "forever" into "unknown". Stop and processing expiry reset the recorder; processing expiry keeps the audio and aborts the GPU worker, which then reloads. |
| Retry and loss-reload limits | Off would allow unbounded reloads. |
| Kept recording and "Retry last recording" | Retry is user-started; off would lose audio. |
| fp16 failure rule and fp32 session fallback | Fixes destructive behaviour and a reproduced regression; no safe no-op. |
| fp16-loaded marker (blocks the fp32 switch; retired on the 3rd condemning occasion, each at least 12 h apart) | Only narrows an existing download; off would restore the false-verdict risk. |
| Per-range download byte check; Chromium network timeouts count as timeouts | Download integrity and error classification. |
| After 2 download timeouts in a row with no answer and no bytes, the failure is no longer transient, so the hub is tried | Without it a blocked model host never reaches the hub. Changes only where the next fetch goes; deletes nothing. |
| Mute silences only the done sound and the countdown warning (if the countdown popup cannot open, a warning sounds anyway); volume takes the other cues no lower than 25% | Safety fix; those cues can be the only sign that the mic is live or that something failed. |
| fp16-only prefetch gate | Only narrows an existing download. `--no-model-store` stops the prefetch. |
| Deferred worker release | Safety fix; protects a recording or download in progress. |
| Shortcut fallback, hotkey re-registration on resume and second launch | Only restores the app's own hotkey. Unproven on Windows: add a switch if wanted. |
| Health check after resume | Its rebuild is covered by `captureRecovery`. |
| Remote URL rewrite and validation, sidecar output error | Input handling and error reporting, not automatic recovery. |
| Temp audio sweep | Privacy rule. |
| Download `.part` cleanup after a failed or restarted download | Download hygiene; never a completed file. |

## Already opt-in (unchanged)
- Mic stall recovery and engine rebuild: `localStorage` `mvp-echo:capture-recovery` = `on`.
- Forced recovery of an unresponsive window: `--recover-unresponsive` / `MVP_RECOVER_UNRESPONSIVE`. `captureRecovery` off blocks it for the capture window.

## Separate older flags (not covered by the master)
`--no-model-store`, `--coi`.
