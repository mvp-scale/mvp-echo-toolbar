/**
 * Audio recording functionality (renderer process)
 * Extracted from App.tsx for use in hidden capture window
 */
import { dlog, ilog, shortHash } from '../diag';
import {
  withDeadline, DeadlineError,
  MIC_OPEN_DEADLINE_MS, AUDIO_GRAPH_DEADLINE_MS, AUDIO_INTERRUPTED_RESUME_DEADLINE_MS,
  RECORDER_STOP_DEADLINE_MS, RESAMPLE_DEADLINE_MS,
} from '../deadlines';

const RAW_PCM_SAMPLE_RATE = 16000;
// Gate high-frequency per-chunk logging. Each line round-trips IPC to the main
// process and appends to the debug log; left on, a long recording emits hundreds
// of lines. Flip to true only when debugging the capture path.
const DEBUG_AUDIO = false;

/**
 * THE switch for capture-stall recovery (abort a start that delivers no frames,
 * and the bounded engine rebuild). Off by default because it is unproven. To
 * turn it on, in the capture window:
 *   localStorage.setItem('mvp-echo:capture-recovery', 'on')
 */
export const CAPTURE_RECOVERY_KEY = 'mvp-echo:capture-recovery';

export function captureRecoveryOptedIn(storage: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage.getItem(CAPTURE_RECOVERY_KEY) === 'on';
  } catch {
    return false;
  }
}

/** Only reached if OfflineAudioContext hangs or fails: the audio must survive. */
function interpolate(input: Float32Array, from: number, to: number): Float32Array {
  const out = new Float32Array(Math.ceil((input.length * to) / from));
  const step = from / to;
  for (let i = 0; i < out.length; i++) {
    const at = i * step;
    const left = Math.min(input.length - 1, Math.floor(at));
    const right = Math.min(input.length - 1, left + 1);
    out[i] = input[left] + (input[right] - input[left]) * (at - left);
  }
  return out;
}

/** The system holds the audio context: no recording can start on it. */
export class AudioInterruptedError extends Error {
  constructor() {
    super('the audio context is interrupted');
    this.name = 'AudioInterruptedError';
  }
}

/**
 * Bring raw capture to 16 kHz: only when the context did NOT honour 16 kHz.
 * Shared by the stop path and live transcribe, so both resample identically.
 */
export async function resampleTo16k(rawPcm: Float32Array, rate: number): Promise<Float32Array> {
  let pcm: Float32Array;
  if (rate !== RAW_PCM_SAMPLE_RATE && rawPcm.length > 0) {
    dlog(`[AudioCapture] Resampling ${rate}Hz → ${RAW_PCM_SAMPLE_RATE}Hz...`);
    const duration = rawPcm.length / rate;
    const outputLength = Math.ceil(duration * RAW_PCM_SAMPLE_RATE);
    try {
      // Inside the try: these allocate in proportion to the recording.
      const sourceBuffer = new AudioBuffer({
        length: rawPcm.length,
        numberOfChannels: 1,
        sampleRate: rate,
      });
      sourceBuffer.getChannelData(0).set(rawPcm);
      const offlineCtx = new OfflineAudioContext(1, outputLength, RAW_PCM_SAMPLE_RATE);
      const source = offlineCtx.createBufferSource();
      source.buffer = sourceBuffer;
      source.connect(offlineCtx.destination);
      source.start();
      const rendered = await withDeadline<AudioBuffer>(
        offlineCtx.startRendering(), RESAMPLE_DEADLINE_MS, 'resample',
      );
      pcm = rendered.getChannelData(0);
    } catch (err) {
      console.warn(`[AudioCapture] resample ${err instanceof DeadlineError ? 'timed out' : 'failed'}; interpolating instead:`, err);
      pcm = interpolate(rawPcm, rate, RAW_PCM_SAMPLE_RATE);
    }
    dlog(`[AudioCapture] Resampled: ${pcm.length} samples`);
  } else {
    pcm = rawPcm;
  }
  return pcm;
}

export class AudioCapture {
  private mediaRecorder?: MediaRecorder;
  private audioChunks: Blob[] = [];
  private stream?: MediaStream;
  private audioContext?: AudioContext;
  private analyser?: AnalyserNode;
  private dataArray?: Uint8Array<ArrayBuffer>;
  private onAudioLevel?: (level: number) => void;
  private animationId?: ReturnType<typeof setTimeout>;
  private sourceNode?: MediaStreamAudioSourceNode;

  // AudioWorklet PCM capture (WebGPU path)
  private pcmChunks: Float32Array[] = [];
  private workletNode?: AudioWorkletNode;

  // ── Persistent raw-PCM engine (WebGPU path) ──
  // Reusing ONE AudioContext + worklet module + a silent keep-alive source across
  // recordings avoids the per-cycle create/close churn that wedges the Windows
  // audio pipeline into "running but silent" capture. The mic stream is now also
  // kept warm across recordings (released after IDLE_RELEASE_MS of silence) to
  // eliminate the ~1-2s OS device cold-open that was paid on every press.
  // The context is SUSPENDED between recordings, not closed. A staleness
  // freshen-up rebuilds the engine after long uptime.
  private rawContext?: AudioContext;
  private rawContextRate: number = RAW_PCM_SAMPLE_RATE;
  private keepAliveNode?: ConstantSourceNode;
  private rawSink?: GainNode; // zero-gain sink: gives the capture worklet a path to destination
  private rawSource?: MediaStreamAudioSourceNode;
  private rawWorklet?: AudioWorkletNode;
  private rawStream?: MediaStream;
  private rawEngineStartedAt = 0;
  private lastStopAt = 0; // ms timestamp of the previous recording's stop — for idle-gap diagnostics
  private lastDeviceHash = '';            // device fingerprint of the previous recording (detect Windows device swaps)
  private workletMsgCount = 0;            // worklet quanta received this recording (detect dropped quanta)
  private startDiag: Record<string, any> = {}; // device/settings snapshot captured at start (track is live then)
  /** Optional hook fired on async source events (mute/unmute/ended). Set by CaptureApp. */
  onTrackEvent?: (kind: string) => void;

  /**
   * Fired ONCE per recording when capture is confirmed live — real frames are
   * flowing AND the track is unmuted (the headset has finished its auto-unmute).
   * The arg is ms since startRawRecording began (≈ keypress→live latency). Set by
   * CaptureApp to play the authoritative "talk now" cue, instead of cueing on
   * keypress — which fires before the device has actually engaged and is the
   * window where early speech gets lost (captured frames but no voice).
   */
  onCaptureReady?: (latencyMs: number) => void;
  /**
   * Timing mark only. 'worklet' = first PCM frame arrived. MediaRecorder gives
   * no frame until stop, so that path can only report 'recorder-start'.
   */
  onFirstFrame?: (via: 'worklet' | 'recorder-start') => void;

  /**
   * Fired when the mic being recorded from dies mid-capture. What was captured
   * up to then is still held (see capturedSeconds); the caller decides whether
   * to transcribe it, and must say the recording ended early.
   */
  onCaptureLost?: (reason: string) => void;

  /**
   * Fired when a start produced NO worklet frames at all by the cold deadline:
   * the graph is dead. No "talk now" cue is played for it.
   */
  onCaptureStalled?: () => void;

  /** The "talk now" cue is due but the mic is muted. Fired once per recording; the cue follows the unmute. */
  onCaptureMuted?: () => void;

  /**
   * Live transcribe tap: seconds captured so far, at most every PCM_PROGRESS_MS.
   * Read-only: the samples are neither copied nor altered. Unset, nothing runs.
   */
  onPcmProgress?: (capturedS: number) => void;
  private static readonly PCM_PROGRESS_MS = 100;
  private pcmSamples = 0;
  private pcmProgressAt = 0;

  // ── Dead-engine recovery (CW-03) ──
  // Opt-in (see CAPTURE_RECOVERY_KEY). Off: the fallback always cues and nothing
  // is rebuilt; a start with no frames is only logged.
  recoveryEnabled = false;
  private static readonly REBUILD_MAX = 3;
  private static readonly REBUILD_WINDOW_MS = 10 * 60 * 1000;
  private rebuildTimes: number[] = [];
  private engineStaleReason?: string;
  private awaitingFirstFrame = false;

  // ── Time the track spent muted during the current recording (CW-09) ──
  private muteMetering = false;
  private mutedSince?: number;
  private mutedTotalMs = 0;
  /** Muted milliseconds in the most recently stopped recording. */
  lastMutedMs = 0;

  private recorderDone?: Promise<void>;
  private deviceChangeHandler?: () => void;

  private captureReadyFired = false;
  private captureReadySamples = 0;  // frames received WHILE UNMUTED (counts toward the ready threshold)
  private captureStartTs = 0;       // ms timestamp at start of this recording (≈ keypress)
  private captureReadyTimer?: ReturnType<typeof setTimeout>;
  /** What the gate heard while waiting, logged with the cue so its limits can be tuned from real mics. */
  private gateHeard = { peakRms: 0, firstSoundMs: -1 };
  private readyTrack?: MediaStreamTrack;  // the mic of the current recording
  private readyHeldMuted = false;         // cue due, waiting for the unmute
  private mutedNoticeSent = false;
  private levelPollTimer?: ReturnType<typeof setTimeout>; // CPU / server path only
  private rawGraphAt = 0;                 // when the capture worklet was connected
  private static readonly LEVEL_POLL_MS = 50;

  // ── Warm-mic idle release ──
  // After stopRawRecording() the mic stream is kept open so the next recording
  // can skip the OS device cold-open (saves ~1-2s). After IDLE_RELEASE_MS of
  // inactivity the stream is released so the OS mic indicator turns off.
  private idleReleaseTimer?: ReturnType<typeof setTimeout>;
  private static readonly IDLE_RELEASE_MS = 30000; // 30s idle before releasing mic (default)
  private idleReleaseMs: number = AudioCapture.IDLE_RELEASE_MS; // instance-configurable duration
  private deviceChangeListenerAdded = false;        // guard: add listener only once
  /** A mic release was requested mid-recording and is waiting for the stop. */
  private micReleasePending = false;

  // ── Mic release mode ──
  // 'keep-ready'   → warm stream, instant repeat recordings, auto-release after idleReleaseMs (default)
  // 'release-each' → release mic immediately after every recording (OS indicator off between uses)
  private micReleaseMode: 'keep-ready' | 'release-each' = 'keep-ready';

  /** Update the mic release mode. Takes effect on the next stopRawRecording(). */
  setMicReleaseMode(mode: 'keep-ready' | 'release-each'): void {
    this.micReleaseMode = mode;
    dlog(`[AudioCapture] micReleaseMode set to '${mode}'`);
  }

  /**
   * Set how long the mic stream is held warm before auto-releasing in 'keep-ready' mode.
   * Takes effect on the next stopRawRecording(). Ignored if ms is non-finite or <= 0.
   */
  setIdleReleaseMs(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.idleReleaseMs = Math.max(5000, ms);
    dlog(`[AudioCapture] idleReleaseMs set to ${this.idleReleaseMs}ms`);
  }

  private static readonly WORKLET_CODE = `
    class PcmCaptureProcessor extends AudioWorkletProcessor {
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch && ch.length > 0) {
          const copy = new Float32Array(ch);
          this.port.postMessage(copy, [copy.buffer]); // transfer, avoid clone
        }
        return true;
      }
    }
    registerProcessor('pcm-capture', PcmCaptureProcessor);
  `;

  // Readiness gate energy floor: a captured chunk must carry RMS above this to
  // count as "the mic is delivering real audio". Below it = the device's
  // unmute/AGC cold-ramp (near-digital-silence quanta) that previously tripped
  // the frame-COUNT gate and fired the "talk now" cue into the dead window —
  // the user then spoke into nothing (empty result, voice lost). Conservative
  // starting value; TUNE from the logged `capture-ready via energy ... rms=`
  // distribution per device. The fallback timer guarantees a cue if energy
  // never crosses (e.g. a very quiet room), so over-waiting is the safe failure.
  private static readonly READY_ENERGY_FLOOR = 0.005;
  // Last-resort cue if the energy gate never resolves. ~2s comfortably exceeds a
  // typical headset unmute ramp, so even the fallback lands on a live device.
  private static readonly READY_FALLBACK_MS = 2000;

  // ── Warm-path readiness ──
  // A reused ("warm") stream used to fire the cue INSTANTLY with no checks at
  // all — no mute check, no confirmation that a single frame had arrived. That
  // reproduced the dead-window bug the cold gate exists to prevent, for the
  // path that is actually the default (micReleaseMode 'keep-ready', holdable
  // up to an hour). A device that power-saved during that hold is exactly the
  // case that breaks.
  //
  // Warm still gets a gate, just a much cheaper one: the device is already
  // open, so it only has to prove it is delivering audio *now*.
  private static readonly READY_SECONDS_COLD = 0.25;
  private static readonly READY_SECONDS_WARM = 0.05;
  private static readonly READY_FALLBACK_WARM_MS = 150;

  /**
   * Frames of contiguous above-floor audio required before the "talk now" cue.
   * Exposed (static, pure) so the thresholds are unit-testable.
   */
  static readySamplesFor(sampleRate: number, wasWarm: boolean): number {
    return Math.round(
      sampleRate * (wasWarm ? AudioCapture.READY_SECONDS_WARM : AudioCapture.READY_SECONDS_COLD),
    );
  }


  getStream(): MediaStream | undefined {
    return this.stream;
  }

  // ── Abandoned starts ──
  // Bumped by every start and every reset. A start that resumes after either must
  // not touch the engine: it may belong to the recording that replaced it.
  private startEpoch = 0;

  private assertStartCurrent(epoch: number): void {
    if (epoch !== this.startEpoch) throw new Error('capture start superseded');
  }

  /** getUserMedia that settles, and never leaves an unwanted stream live. */
  private async openMic(constraints: MediaStreamConstraints, epoch: number): Promise<MediaStream> {
    const request = navigator.mediaDevices.getUserMedia(constraints);
    const close = (s: MediaStream) => s.getTracks().forEach((t) => t.stop());
    let abandoned = false;
    request.then((s) => { if (abandoned) close(s); }, () => {});
    let stream: MediaStream;
    try {
      stream = await withDeadline<MediaStream>(request, MIC_OPEN_DEADLINE_MS, 'getUserMedia');
    } catch (err) {
      abandoned = true;
      throw err;
    }
    if (epoch !== this.startEpoch) close(stream);
    this.assertStartCurrent(epoch);
    return stream;
  }

  async startRecording(onAudioLevel?: (level: number) => void): Promise<void> {
    const epoch = ++this.startEpoch;
    this.onAudioLevel = onAudioLevel;
    this.endReadyGate();

    if (this.idleReleaseTimer) { clearTimeout(this.idleReleaseTimer); this.idleReleaseTimer = undefined; }

    // The same warm mic as raw capture: opening the device costs 1-2s every time.
    const wasWarm = await this.ensureMicStream(epoch);
    this.stream = this.rawStream!;
    const tracks = this.stream.getAudioTracks();
    this.beginMuteMeter(!!tracks[0]?.muted);
    this.captureStartTs = Date.now();

    this.mediaRecorder = new MediaRecorder(this.stream);
    console.log(`[AudioCapture] MediaRecorder created, mimeType: ${this.mediaRecorder.mimeType}`);
    // Each recording's own array: a late event must not land in the next one's.
    const chunks: Blob[] = [];
    this.audioChunks = chunks;

    // Set up Web Audio API for real-time audio level detection
    this.audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
    if (this.audioContext.state === 'suspended') {
      console.log('[AudioCapture] AudioContext suspended on create — resuming');
      await withDeadline(this.audioContext.resume(), AUDIO_GRAPH_DEADLINE_MS, 'AudioContext.resume');
      this.assertStartCurrent(epoch);
    }
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 256;
    this.dataArray = new Uint8Array(this.analyser.frequencyBinCount);

    this.sourceNode = this.audioContext.createMediaStreamSource(this.stream);
    this.sourceNode.connect(this.analyser);

    this.mediaRecorder.ondataavailable = (event) => {
      chunks.push(event.data);
      if (DEBUG_AUDIO) console.log(`[AudioCapture] Chunk received: ${event.data.size} bytes (total chunks: ${chunks.length})`);
    };

    this.mediaRecorder.onerror = (event) => {
      console.error('[AudioCapture] MediaRecorder error:', event);
    };

    // A recorder whose track ends stops BY ITSELF, before anyone asks.
    const recorder = this.mediaRecorder;
    this.recorderDone = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); });

    this.mediaRecorder.onstart = () => this.onFirstFrame?.('recorder-start');
    this.mediaRecorder.start();
    this.monitorAudioLevel(); // after start(): it runs only while the recorder does
    console.log('[AudioCapture] Recording started');

    this.captureReadyFired = false;
    this.readyTrack = tracks[0];
    this.armReadyFallback(wasWarm ? AudioCapture.READY_FALLBACK_WARM_MS : AudioCapture.READY_FALLBACK_MS);
    this.pollReadyLevel(this.analyser, 0, wasWarm ? AudioCapture.READY_SECONDS_WARM : AudioCapture.READY_SECONDS_COLD);
  }

  /**
   * "Talk now" for the MediaRecorder path: contiguous energy on the level
   * analyser. A timer, not rAF, which does not run in a hidden window.
   */
  private pollReadyLevel(analyser: AnalyserNode, loudMs: number, neededS: number): void {
    this.levelPollTimer = setTimeout(() => {
      if (this.captureReadyFired) return;
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      let sumSq = 0;
      for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
      const rms = Math.sqrt(sumSq / samples.length);
      this.noteGateLevel(rms);
      const live = !this.readyTrack?.muted && rms >= AudioCapture.READY_ENERGY_FLOOR;
      const total = live ? loudMs + AudioCapture.LEVEL_POLL_MS : 0;
      if (total >= neededS * 1000) this.fireCaptureReady('energy', rms);
      else this.pollReadyLevel(analyser, total, neededS);
    }, AudioCapture.LEVEL_POLL_MS);
  }

  private noteGateLevel(rms: number): void {
    if (this.captureReadyFired) return;
    if (rms > this.gateHeard.peakRms) this.gateHeard.peakRms = rms;
    if (rms > 0 && this.gateHeard.firstSoundMs < 0) this.gateHeard.firstSoundMs = Date.now() - this.captureStartTs;
  }

  private trackMuted(muted: boolean): void {
    this.noteMuted(muted);
    if (!muted && this.readyHeldMuted) {
      // A full fallback from the unmute, so the headset's ramp is not cued into.
      this.readyHeldMuted = false;
      if (this.captureReadyTimer) clearTimeout(this.captureReadyTimer);
      this.captureReadySamples = 0;
      this.armReadyFallback(AudioCapture.READY_FALLBACK_MS);
    }
    this.onTrackEvent?.(muted ? 'mute' : 'unmute');
  }

  /** The recording is over: nothing may cue after this. */
  private endReadyGate(): void {
    if (this.captureReadyTimer) { clearTimeout(this.captureReadyTimer); this.captureReadyTimer = undefined; }
    if (this.levelPollTimer) { clearTimeout(this.levelPollTimer); this.levelPollTimer = undefined; }
    this.captureReadyFired = true; // the next start re-opens the gate
    this.gateHeard = { peakRms: 0, firstSoundMs: -1 };
    this.readyHeldMuted = false;
    this.mutedNoticeSent = false;
  }

  /** A graph that has had time to deliver and delivered nothing. It reads "running" but is dead. */
  private rawGraphIsDead(): boolean {
    return !!this.rawWorklet && this.workletMsgCount === 0
      && Date.now() - this.rawGraphAt >= AudioCapture.READY_FALLBACK_MS;
  }

  private dropDeadRawEngine(): void {
    console.warn(`[AudioCapture] no audio frames (ctx=${this.rawContext?.state}); dropping the capture engine`);
    void this.teardownRawEngine(); // releases everything before its first await
  }

  private monitorAudioLevel(): void {
    if (!this.analyser || !this.dataArray) return;

    const updateLevel = () => {
      if (!this.analyser || !this.dataArray || !this.onAudioLevel) return;

      this.analyser.getByteFrequencyData(this.dataArray);

      // Calculate RMS (Root Mean Square) for audio level
      let sum = 0;
      for (let i = 0; i < this.dataArray.length; i++) {
        sum += this.dataArray[i] * this.dataArray[i];
      }
      const rms = Math.sqrt(sum / this.dataArray.length);
      const level = rms / 255; // Normalize to 0-1

      this.onAudioLevel(level);

      if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
        // A timer, not animation frames: this window is never shown.
        this.animationId = setTimeout(updateLevel, 100);
      }
    };

    updateLevel();
  }

  async stopRecording(): Promise<ArrayBuffer> {
    return new Promise((resolve) => {
      if (!this.mediaRecorder) {
        console.warn('[AudioCapture] stopRecording called but no MediaRecorder exists');
        this.cleanup();
        resolve(new ArrayBuffer(0));
        return;
      }

      console.log(`[AudioCapture] Stopping recording (state: ${this.mediaRecorder.state}, chunks so far: ${this.audioChunks.length})`);

      this.lastMutedMs = this.endMuteMeter();
      this.endReadyGate();

      const recorder = this.mediaRecorder;
      const chunks = this.audioChunks;
      let finished = false;
      let stopDeadline: ReturnType<typeof setTimeout> | undefined;
      const finish = async () => {
        if (finished) return;
        finished = true;
        clearTimeout(stopDeadline);
        const blob = new Blob(chunks, { type: 'audio/webm' });
        const arrayBuffer = await blob.arrayBuffer();
        console.log(`[AudioCapture] Recording stopped. ${chunks.length} chunks, ${arrayBuffer.byteLength} bytes total`);
        // A stop that ends after a reset must not tear down what came next.
        if (this.mediaRecorder === recorder) this.endRecorder();
        resolve(arrayBuffer);
      };

      if (this.mediaRecorder.state === 'inactive') {
        // stop() on an inactive recorder fires nothing, so waiting on a new
        // onstop would hang until the safety timeout threw the audio away.
        const done = this.recorderDone ?? Promise.resolve();
        let fallback: ReturnType<typeof setTimeout>;
        Promise.race([done, new Promise<void>((r) => { fallback = setTimeout(r, 500); })])
          .then(() => { clearTimeout(fallback); return finish(); });
        return;
      }

      recorder.onstop = finish;
      stopDeadline = setTimeout(() => {
        console.warn(`[AudioCapture] no stop event after ${RECORDER_STOP_DEADLINE_MS}ms (${chunks.length} chunks)`);
        if (chunks.length > 0) void finish();
      }, RECORDER_STOP_DEADLINE_MS);
      recorder.stop();
    });
  }

  /** Drop one recorder's own parts and leave the mic warm, as stopRawRecording does. */
  private endRecorder(): void {
    this.recorderDone = undefined;
    if (this.animationId !== undefined) { clearTimeout(this.animationId); this.animationId = undefined; }
    if (this.sourceNode) { this.sourceNode.disconnect(); this.sourceNode = undefined; }
    if (this.audioContext && this.audioContext.state !== 'closed') this.audioContext.close().catch(() => {});
    this.audioContext = undefined;
    this.mediaRecorder = undefined;
    this.analyser = undefined;
    this.dataArray = undefined;
    this.onAudioLevel = undefined;
    this.audioChunks = [];
    this.stream = undefined;
    this.lastStopAt = Date.now();
    this.settleMic();
  }

  /** After a recording: a deferred release, release-each, or stay warm for the standby time. */
  private settleMic(): void {
    if (this.micReleasePending) this.applyPendingMicRelease();
    else if (this.micReleaseMode === 'release-each') this.releaseMicStream();
    else this.scheduleIdleRelease();
  }

  /** Age of the persistent raw engine in ms (0 if not built). */
  rawEngineAgeMs(): number {
    return this.rawContext ? Date.now() - this.rawEngineStartedAt : 0;
  }

  /**
   * Ensure the persistent raw-PCM engine exists (context + worklet module +
   * silent keep-alive source). Rebuilds it if stale (freshen-up) or closed.
   */
  private async ensureRawEngine(): Promise<void> {
    // Reuse the warm engine whenever it's alive. No periodic "freshen-up"
    // rebuild — rebuilding resets the engine to a cold state, which captures
    // worse, not better. Only a real error/cleanup tears it down.
    if (this.rawContext && this.rawContext.state !== 'closed') return;

    // Capture in a 16kHz context (browser auto-resamples the mic). UNDER
    // INVESTIGATION: whether this real-time resample degrades speech vs the
    // offline resample — the min/max/rms signal stats logged at stop will tell
    // us, rather than guessing. Falls back to native rate if 16kHz isn't honored.
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: RAW_PCM_SAMPLE_RATE });
    } catch {
      ctx = new AudioContext();
    }
    this.rawContext = ctx;
    this.rawContextRate = ctx.sampleRate;
    ctx.onstatechange = () => {
      if (this.rawContext !== ctx) return; // our own teardown, or a superseded engine
      const state = ctx.state as string; // 'interrupted' is not in the DOM types
      dlog(`[AudioCapture] raw context statechange -> ${state}`);
      if (state !== 'interrupted') return;
      this.markEngineStale('audio context interrupted');
      // Mid-recording no more audio is coming: salvage what there is.
      if (this.rawWorklet) {
        try { this.onCaptureLost?.('audio-interrupted'); } catch { /* ok */ }
      }
    };
    dlog(`[AudioCapture] Raw engine created: requested ${RAW_PCM_SAMPLE_RATE}Hz, got ${ctx.sampleRate}Hz, state=${ctx.state}`);

    // Register the worklet module ONCE per context (re-adding throws).
    const epoch = this.startEpoch;
    const url = URL.createObjectURL(new Blob([AudioCapture.WORKLET_CODE], { type: 'application/javascript' }));
    try {
      await withDeadline(ctx.audioWorklet.addModule(url), AUDIO_GRAPH_DEADLINE_MS, 'audioWorklet.addModule');
    } catch (err) {
      // A context without the module must not be reused by the next start.
      if (this.rawContext === ctx) {
        this.rawContext = undefined;
        ctx.close().catch(() => {});
      }
      throw err;
    } finally {
      URL.revokeObjectURL(url);
    }
    this.assertStartCurrent(epoch);

    // Silent keep-alive: a zero-gain ConstantSourceNode keeps the audio graph
    // active so Chromium can't throttle/sleep the pipeline into silent capture.
    try {
      const keep = ctx.createConstantSource();
      const g = ctx.createGain();
      g.gain.value = 0;
      keep.connect(g).connect(ctx.destination);
      keep.start();
      this.keepAliveNode = keep;
    } catch (e) {
      console.warn('[AudioCapture] keep-alive source failed (non-fatal):', e);
    }

    // Silent sink for the capture worklet. ROOT-CAUSE FIX: a capture worklet
    // whose output reaches NOTHING is an "island" — Web Audio is pull-based from
    // the destination, so the graph doesn't reliably render the mic into it, and
    // process() receives intermittent frames of zeros (full-length buffer, but
    // near-zero RMS with the odd real spike = the blank/low-energy captures).
    // Routing worklet → zero-gain Gain → destination puts the mic→worklet branch
    // on an active path so it's pulled every quantum, while staying inaudible.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    this.rawSink = sink;

    this.rawEngineStartedAt = Date.now();
  }

  /**
   * Ensure the mic stream is open and live. Reuses the existing stream if the
   * track is still live (warm-mic path — no OS round-trip). Acquires a fresh
   * stream otherwise (first acquisition, or after an idle release / device change).
   *
   * Returns true  → stream was already warm (device is delivering audio now).
   * Returns false → fresh acquisition (cold start; energy-gate readiness applies).
   *
   * Also registers the device-change listener the first time (once per instance).
   */
  private async ensureMicStream(epoch: number): Promise<boolean> {
    // Reuse the warm stream if its audio track is still live.
    if (this.rawStream) {
      const existingTrack = this.rawStream.getAudioTracks()[0];
      if (existingTrack && existingTrack.readyState === 'live') {
        dlog('[AudioCapture] Mic stream reused (warm)');
        return true; // wasWarm
      }
      // Track ended unexpectedly — fall through to re-acquire.
      dlog('[AudioCapture] Warm stream track ended; re-acquiring mic');
      this.rawStream.getTracks().forEach(t => t.stop());
      this.rawStream = undefined;
    }

    // ── Cold acquire ──
    dlog('[AudioCapture] Requesting mic (raw PCM via AudioWorklet)...');
    try {
      this.rawStream = await this.openMic({
        audio: {
          channelCount: 1,
          echoCancellation: false,  // off: alters speech content (bad for ASR)
          noiseSuppression: false,  // off: alters speech content (bad for ASR)
          // AutoGain ON. This is the real fix for the intermittent blanks: with it
          // OFF we captured the device's raw level, which drifts and is often far
          // too quiet for Parakeet (rms ~0.006 = blank). AGC is *gain* (volume)
          // normalization, NOT a content filter — it keeps the level in Parakeet's
          // hearable range. A/B-proven: AGC off rms~0.006 → AGC on rms~0.05.
          autoGainControl: true,
        }
      }, epoch);
    } catch (err) {
      console.error('[AudioCapture] getUserMedia FAILED (raw PCM):', err);
      throw err;
    }

    // ── Diagnostics: device fingerprint + settings captured at START ──
    const track = this.rawStream.getAudioTracks()[0];
    const st: MediaTrackSettings = track ? track.getSettings() : {};
    const idStr = `${st.deviceId || ''}|${(st as any).groupId || ''}|${track?.label || ''}`;
    const hash = shortHash(idStr);
    const deviceChanged = !!this.lastDeviceHash && hash !== this.lastDeviceHash;
    this.lastDeviceHash = hash;
    const idleGapMs = this.lastStopAt ? Date.now() - this.lastStopAt : -1;
    this.startDiag = {
      dev: (track?.label || 'unknown').slice(0, 18),
      hash,
      chg: deviceChanged,
      gapS: idleGapMs < 0 ? -1 : Math.round(idleGapMs / 1000),
      ageS: Math.round(this.rawEngineAgeMs() / 1000),
      rate: st.sampleRate,
      ch: st.channelCount,
      agc: (st as any).autoGainControl,
      ns: (st as any).noiseSuppression,
      ec: st.echoCancellation,
    };
    if (track) {
      track.onmute = () => this.trackMuted(true);
      track.onunmute = () => this.trackMuted(false);
      track.onended = () => {
        this.onTrackEvent?.('ended');
        // 'ended' on the ACTIVE track means the device we are recording FROM
        // is gone — unplugged, disabled, or seized. Unlike `devicechange`
        // (which carries no device identity and fires for any device in the
        // system) this is tied to the mic actually in use, so it is the only
        // reliable "your recording just died" signal. Without it the worklet
        // simply stops receiving frames and the user gets a silent truncation.
        if (this.rawWorklet || this.mediaRecorder) {
          dlog('[AudioCapture] active mic track ended mid-recording — capture lost');
          try { this.onCaptureLost?.('mic-disconnected'); } catch { /* ok */ }
        }
      };
    }
    dlog(`[AudioCapture] Mic granted: dev=${this.startDiag.dev}·${hash}${deviceChanged ? ' CHANGED' : ''} gap=${this.startDiag.gapS}s age=${this.startDiag.ageS}s rate=${st.sampleRate} agc=${(st as any).autoGainControl}`);

    // Register the device-change listener exactly once per instance.
    // On a device change we release the warm stream so the next recording
    // re-acquires the (possibly new default) device.
    if (!this.deviceChangeListenerAdded) {
      this.deviceChangeListenerAdded = true;
      try {
        this.deviceChangeHandler = () => {
          try { this.requestMicRelease('devicechange'); } catch { /* ok */ }
        };
        navigator.mediaDevices.addEventListener('devicechange', this.deviceChangeHandler);
      } catch (e) {
        console.warn('[AudioCapture] Could not add devicechange listener (non-fatal):', e);
      }
    }

    return false; // wasWarm
  }

  /**
   * Release the warm mic — but never out from under a live recording.
   *
   * `devicechange` fires for ANY system audio device arriving or leaving:
   * headphones, a Bluetooth reconnect, a USB dock. It used to release
   * unconditionally, which stopped the very track the active worklet graph was
   * reading from. Nothing throws in that case — the worklet simply stops
   * receiving frames, so the recording ends up truncated or empty and the user
   * only sees "no speech".
   *
   * The release is deferred rather than dropped: after the recording ends we
   * still want the next one to cold-acquire the (possibly new default) device,
   * which is also what re-arms the full cold readiness gate.
   */
  requestMicRelease(reason: string): void {
    if (this.rawWorklet || this.mediaRecorder) {
      this.micReleasePending = true;
      dlog(`[AudioCapture] ${reason} during recording — deferring mic release until stop`);
      return;
    }
    dlog(`[AudioCapture] ${reason} — releasing warm mic stream`);
    this.releaseMicStream();
  }

  /** Flush a release deferred by {@link requestMicRelease}. Called after a stop. */
  applyPendingMicRelease(): void {
    if (!this.micReleasePending) return;
    this.micReleasePending = false;
    dlog('[AudioCapture] applying deferred mic release');
    this.releaseMicStream();
  }

  /**
   * Stop all tracks on the warm mic stream and clear it so the OS mic
   * indicator turns off. Called by the idle-release timer and on device change.
   */
  private releaseMicStream(): void {
    if (this.idleReleaseTimer) {
      clearTimeout(this.idleReleaseTimer);
      this.idleReleaseTimer = undefined;
    }
    if (this.rawStream) {
      this.rawStream.getTracks().forEach(t => t.stop());
      this.rawStream = undefined;
      dlog('[AudioCapture] mic released after idle');
    }
  }

  /**
   * Schedule the mic stream to be released after IDLE_RELEASE_MS of inactivity.
   * Clears any existing timer first so repeated calls reset the countdown.
   */
  private scheduleIdleRelease(): void {
    if (this.idleReleaseTimer) {
      clearTimeout(this.idleReleaseTimer);
      this.idleReleaseTimer = undefined;
    }
    this.idleReleaseTimer = setTimeout(() => {
      this.idleReleaseTimer = undefined;
      this.releaseMicStream();
    }, this.idleReleaseMs);
    dlog(`[AudioCapture] idle-release timer set (${this.idleReleaseMs / 1000}s)`);
  }

  /** Fully tear down the persistent raw engine (recovery / unmount). */
  async teardownRawEngine(): Promise<void> {
    if (this.idleReleaseTimer) { clearTimeout(this.idleReleaseTimer); this.idleReleaseTimer = undefined; }
    if (this.rawWorklet) { this.rawWorklet.port.onmessage = null; try { this.rawWorklet.disconnect(); } catch { /* ok */ } this.rawWorklet = undefined; }
    if (this.rawSource) { try { this.rawSource.disconnect(); } catch { /* ok */ } this.rawSource = undefined; }
    if (this.keepAliveNode) { try { this.keepAliveNode.stop(); this.keepAliveNode.disconnect(); } catch { /* ok */ } this.keepAliveNode = undefined; }
    if (this.rawSink) { try { this.rawSink.disconnect(); } catch { /* ok */ } this.rawSink = undefined; }
    if (this.rawStream) { this.rawStream.getTracks().forEach(t => t.stop()); this.rawStream = undefined; }
    const ctx = this.rawContext;
    this.rawContext = undefined; // first: its closing statechange is ours, and a rebuild must not reuse it
    this.pcmChunks = [];
    this.pcmSamples = 0;
    // The stream is already gone, so a deferred release has nothing left to do.
    // Leaving the flag set would leak it into the NEXT recording and force a
    // spurious release there, silently defeating keep-ready for that cycle.
    this.micReleasePending = false;
    this.engineStaleReason = undefined;
    if (ctx && ctx.state !== 'closed') {
      // Bounded: this is the context that may be wedged.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([ctx.close(), new Promise<void>((r) => { timer = setTimeout(r, 1000); })]);
      } catch { /* ok */ }
      clearTimeout(timer);
    }
    dlog('[AudioCapture] Raw engine torn down');
  }

  /**
   * resume() before a recording. An interrupted context (device taken, machine
   * asleep) may never resume, so it gets far less time than a slow one, counted
   * from when it reads 'interrupted', and the failure says so. A context that is
   * never interrupted is waited for as before.
   */
  private async resumeForStart(ctx: AudioContext): Promise<void> {
    const interrupted = () => (ctx.state as string) === 'interrupted';
    let sawInterrupted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watch = () => {};
    const stuck = new Promise<never>((_resolve, reject) => {
      watch = () => {
        if (!interrupted() || timer !== undefined) return;
        sawInterrupted = true;
        timer = setTimeout(() => reject(new AudioInterruptedError()), AUDIO_INTERRUPTED_RESUME_DEADLINE_MS);
      };
    });
    ctx.addEventListener?.('statechange', watch);
    watch();
    try {
      await withDeadline(Promise.race([ctx.resume(), stuck]), AUDIO_GRAPH_DEADLINE_MS, 'AudioContext.resume');
    } catch (err) {
      throw sawInterrupted || interrupted() ? new AudioInterruptedError() : err;
    } finally {
      clearTimeout(timer);
      ctx.removeEventListener?.('statechange', watch);
    }
  }

  /**
   * Start recording raw PCM via AudioWorklet on the persistent engine.
   * The context+worklet+keep-alive persist across recordings (suspended between);
   * the mic stream is now ALSO kept warm between recordings (released after
   * IDLE_RELEASE_MS idle). Both warm and cold acquisitions gate the capture-ready
   * cue on real audio energy; warm just needs far less of it (see readySamplesFor).
   */
  async startRawRecording(onAudioLevel?: (level: number) => void): Promise<void> {
    const epoch = ++this.startEpoch;
    this.onAudioLevel = onAudioLevel;

    // Clear any pending idle-release timer — we're about to use the mic again.
    if (this.idleReleaseTimer) {
      clearTimeout(this.idleReleaseTimer);
      this.idleReleaseTimer = undefined;
    }

    // Reset capture-ready tracking for this recording (timestamp ≈ keypress).
    this.endReadyGate();
    this.captureReadyFired = false;
    this.captureReadySamples = 0;
    this.captureStartTs = Date.now();
    this.awaitingFirstFrame = false;

    await this.rebuildIfStale();
    this.assertStartCurrent(epoch);
    await this.ensureRawEngine();
    const ctx = this.rawContext!;
    // Not only 'suspended': 'interrupted' (device taken, lid closed) also needs it.
    if (ctx.state !== 'running' && ctx.state !== 'closed') {
      await this.resumeForStart(ctx);
      this.assertStartCurrent(epoch);
    }

    // Reuse the warm mic stream if possible; otherwise acquire fresh (cold).
    const wasWarm = await this.ensureMicStream(epoch);
    this.readyTrack = this.rawStream?.getAudioTracks()[0];
    this.beginMuteMeter(!!this.readyTrack?.muted);

    this.rawSource = ctx.createMediaStreamSource(this.rawStream!);

    this.pcmChunks = [];
    this.pcmSamples = 0;
    this.pcmProgressAt = 0;
    this.workletMsgCount = 0;
    // Warm streams need far less proof than cold ones (the device is already
    // open), but they do still need some — see READY_SECONDS_WARM.
    const readySamplesNeeded = AudioCapture.readySamplesFor(ctx.sampleRate, wasWarm);
    this.rawWorklet = new AudioWorkletNode(ctx, 'pcm-capture');
    this.rawWorklet.port.onmessage = (e: MessageEvent) => {
      this.workletMsgCount++;
      if (this.workletMsgCount === 1) this.onFirstFrame?.('worklet');
      const chunk = e.data as Float32Array;
      this.pcmChunks.push(chunk);
      this.pcmSamples += chunk.length;
      this.notePcmProgress();
      // Per-chunk RMS for the readiness gate. Cheap (~128 samples/quantum).
      // ENERGY — not mere frame arrival — is what tells us the mic is actually
      // delivering audio rather than streaming cold-ramp silence.
      let sumSq = 0;
      for (let i = 0; i < chunk.length; i++) { const v = chunk[i]; sumSq += v * v; }
      const rms = chunk.length ? Math.sqrt(sumSq / chunk.length) : 0;
      this.noteGateLevel(rms);
      this.maybeFireCaptureReady(chunk.length, rms, readySamplesNeeded);
      if (this.awaitingFirstFrame) {
        // The fallback deadline already passed with nothing; this frame proves
        // the graph is alive, so cue now exactly as that fallback would have.
        this.awaitingFirstFrame = false;
        if (this.captureReadyTimer) { clearTimeout(this.captureReadyTimer); this.captureReadyTimer = undefined; }
        this.fireCaptureReady('timeout');
      }
    };
    this.rawSource.connect(this.rawWorklet);
    // Give the worklet a path to the destination (silent sink) so the graph
    // reliably pulls the mic through it every quantum. Worklet writes no output → silent.
    if (this.rawSink) this.rawWorklet.connect(this.rawSink);
    this.rawGraphAt = Date.now();

    // Both paths now gate on real audio; only the thresholds differ. The warm
    // path previously fired instantly with no checks, which is how the cue
    // could still say "talk now" into a device that wasn't delivering audio
    // (e.g. a Bluetooth headset that power-saved during a long keep-ready hold).
    // The fallback timer guarantees a cue either way, so over-waiting stays the
    // safe failure mode rather than an early false "go".
    this.armReadyFallback(wasWarm ? AudioCapture.READY_FALLBACK_WARM_MS : AudioCapture.READY_FALLBACK_MS);

    dlog(`[AudioCapture] Raw PCM recording at ${ctx.sampleRate}Hz (persistent engine, worklet→sink→destination, warm=${wasWarm})`);
  }

  /**
   * The cue fallback. With any frames at all it cues, as before. With ZERO
   * frames the graph may be dead, so never say "talk now": wait out the cold
   * deadline (a busy machine must not be torn down at 150ms), then report a stall.
   */
  private armReadyFallback(ms: number, elapsedMs = 0): void {
    const waited = elapsedMs + ms;
    this.captureReadyTimer = setTimeout(() => {
      this.captureReadyTimer = undefined;
      if (this.captureReadyFired) return;
      if (this.rawWorklet && !this.recoveryEnabled && this.workletMsgCount === 0) {
        console.warn(`[AudioCapture] no audio frames after ${waited}ms (stall recovery is off; cueing as usual)`);
      }
      if (!this.rawWorklet || !this.recoveryEnabled || this.workletMsgCount > 0) {
        this.fireCaptureReady('timeout');
        return;
      }
      if (waited < AudioCapture.READY_FALLBACK_MS) {
        this.awaitingFirstFrame = true;
        this.armReadyFallback(AudioCapture.READY_FALLBACK_MS - waited, waited);
        return;
      }
      this.awaitingFirstFrame = false;
      console.warn(`[AudioCapture] capture stalled: no audio frames in ${waited}ms (ctx=${this.rawContext?.state})`);
      this.markEngineStale('no audio frames');
      try { this.onCaptureStalled?.(); } catch { /* ok */ }
    }, ms);
  }

  /** After sleep a warm mic can read "live" and deliver nothing: the next start proves it from cold. */
  onSystemResume(reason: string): void {
    this.markEngineStale(`system ${reason}`);
    this.requestMicRelease(`system ${reason}`);
  }

  /** Ask for a fresh engine at the NEXT start. Never touches a live recording. */
  markEngineStale(reason: string): void {
    this.engineStaleReason = reason;
    dlog(`[AudioCapture] engine marked stale: ${reason}`);
  }

  /** Apply a stale mark, bounded to REBUILD_MAX per REBUILD_WINDOW_MS. */
  private async rebuildIfStale(): Promise<void> {
    const reason = this.engineStaleReason;
    this.engineStaleReason = undefined;
    if (!reason || !this.recoveryEnabled || this.rawWorklet) return;
    if (!this.rawContext && !this.rawStream) return; // nothing built, nothing to rebuild
    const now = Date.now();
    this.rebuildTimes = this.rebuildTimes.filter((t) => now - t < AudioCapture.REBUILD_WINDOW_MS);
    if (this.rebuildTimes.length >= AudioCapture.REBUILD_MAX) {
      console.warn(`[AudioCapture] not rebuilding the capture engine (${reason}): ${AudioCapture.REBUILD_MAX} rebuilds in the last 10 minutes`);
      return;
    }
    this.rebuildTimes.push(now);
    console.warn(`[AudioCapture] rebuilding the capture engine: ${reason}`);
    await this.teardownRawEngine();
  }

  /**
   * End a raw recording that produced nothing, WITHOUT tearing the engine down:
   * rebuilding is left to the bounded path at the next start. The mic stream is
   * released so that start re-acquires it behind the full cold gate.
   */
  abortRawRecording(): void {
    this.startEpoch++;
    this.endReadyGate();
    this.awaitingFirstFrame = false;
    const dead = this.rawGraphIsDead();
    if (this.rawWorklet) { this.rawWorklet.port.onmessage = null; try { this.rawWorklet.disconnect(); } catch { /* ok */ } this.rawWorklet = undefined; }
    if (this.rawSource) { try { this.rawSource.disconnect(); } catch { /* ok */ } this.rawSource = undefined; }
    this.pcmChunks = [];
    this.pcmSamples = 0;
    this.endMuteMeter();
    this.micReleasePending = false;
    this.releaseMicStream();
    if (dead) this.dropDeadRawEngine();
    else if (this.rawContext && this.rawContext.state === 'running') this.rawContext.suspend().catch(() => {});
  }

  private notePcmProgress(): void {
    const cb = this.onPcmProgress;
    if (!cb) return;
    const now = Date.now();
    if (now - this.pcmProgressAt < AudioCapture.PCM_PROGRESS_MS) return;
    this.pcmProgressAt = now;
    try { cb(this.pcmSamples / (this.rawContextRate || RAW_PCM_SAMPLE_RATE)); } catch { /* a listener must not break capture */ }
  }

  /**
   * A copy of the captured raw audio between two times (seconds from the start
   * of this recording), at the capture rate. Clamped to what exists; never
   * mutates or consumes the capture. Live transcribe reads through this.
   */
  readRaw(fromS: number, toS: number): { pcm: Float32Array; rate: number } {
    const rate = this.rawContextRate || RAW_PCM_SAMPLE_RATE;
    const from = Math.min(this.pcmSamples, Math.max(0, Math.round(fromS * rate)));
    const to = Math.min(this.pcmSamples, Math.max(from, Math.round(toS * rate)));
    const out = new Float32Array(to - from);
    let at = 0; // first sample of the current chunk
    for (const chunk of this.pcmChunks) {
      const end = at + chunk.length;
      if (end > from && at < to) {
        const a = Math.max(from, at) - at;
        const b = Math.min(to, end) - at;
        out.set(chunk.subarray(a, b), Math.max(from, at) - from);
      }
      at = end;
      if (at >= to) break;
    }
    return { pcm: out, rate };
  }

  /** Seconds of audio a lost mic would take with it. */
  capturedSeconds(): number {
    if (this.rawWorklet) {
      return this.pcmSamples / (this.rawContextRate || RAW_PCM_SAMPLE_RATE);
    }
    if (this.mediaRecorder) return (Date.now() - this.captureStartTs) / 1000;
    return 0;
  }

  private beginMuteMeter(muted: boolean): void {
    this.muteMetering = true;
    this.mutedTotalMs = 0;
    this.mutedSince = muted ? Date.now() : undefined;
  }

  private noteMuted(muted: boolean): void {
    if (!this.muteMetering) return;
    if (muted) {
      this.mutedSince ??= Date.now();
    } else if (this.mutedSince !== undefined) {
      this.mutedTotalMs += Date.now() - this.mutedSince;
      this.mutedSince = undefined;
    }
  }

  private endMuteMeter(): number {
    this.noteMuted(false);
    this.muteMetering = false;
    return this.mutedTotalMs;
  }

  /** Release everything, including the process-lifetime listener (unmount). */
  dispose(): void {
    this.cleanup();
    if (this.deviceChangeHandler) {
      navigator.mediaDevices?.removeEventListener?.('devicechange', this.deviceChangeHandler);
      this.deviceChangeHandler = undefined;
      this.deviceChangeListenerAdded = false;
    }
  }

  /**
   * Fire the capture-ready cue once ~250ms of ENERGY-BEARING frames have flowed
   * while the track is unmuted. TWO gates, both required:
   *   1. track.muted === false       — the headset cleared its mute transition.
   *   2. per-chunk RMS > floor        — the mic is actually delivering audio,
   *                                     not streaming the unmute/AGC cold-ramp.
   * Gate #2 is the fix for the dead-window empties: frame ARRIVAL alone tripped
   * the old gate during the silent ramp, so "talk now" fired before the device
   * was live and the user's speech was lost. Counting only above-floor frames
   * means "ready" == genuinely-live audio. The fallback timer still guarantees a
   * cue if energy never crosses (very quiet room), so over-waiting is the safe
   * failure — never an early false "go".
   */
  private maybeFireCaptureReady(n: number, rms: number, needed: number): void {
    if (this.captureReadyFired) return;
    const track = this.rawStream?.getAudioTracks?.()[0];
    if (track && track.muted) return;                    // still mid-unmute
    if (rms < AudioCapture.READY_ENERGY_FLOOR) {
      // Below the floor = cold-ramp silence, or a gap after a stray transient.
      // RESET so "ready" requires ~250ms of CONTIGUOUS above-floor audio — a
      // record-keypress click plus scattered ramp energy can't sum their way to
      // ready; only the device steadily delivering real audio (past the ramp)
      // can. This is the guard against low-level/transient energy firing the cue
      // early, which a plain absolute floor alone would miss.
      this.captureReadySamples = 0;
      return;
    }
    this.captureReadySamples += n;
    if (this.captureReadySamples >= needed) this.fireCaptureReady('energy', rms);
  }

  /** Mark capture live, clear the fallback timer, notify CaptureApp exactly once. */
  private fireCaptureReady(via: string, rms = 0): void {
    if (this.captureReadyFired) return;
    if (this.readyTrack?.muted) {
      // Never "talk now" into a muted mic. Re-arm, and say why once.
      this.readyHeldMuted = true;
      if (this.captureReadyTimer) clearTimeout(this.captureReadyTimer);
      this.armReadyFallback(AudioCapture.READY_FALLBACK_MS);
      if (!this.mutedNoticeSent) {
        this.mutedNoticeSent = true;
        try { this.onCaptureMuted?.(); } catch { /* ok */ }
      }
      return;
    }
    this.captureReadyFired = true;
    if (this.captureReadyTimer) { clearTimeout(this.captureReadyTimer); this.captureReadyTimer = undefined; }
    if (this.levelPollTimer) { clearTimeout(this.levelPollTimer); this.levelPollTimer = undefined; }
    const latencyMs = Date.now() - this.captureStartTs;
    // Log via + rms so the energy floor can be tuned from real-device data
    // (and so a 'timeout' fire — the device never crossed the floor — is visible).
    ilog(`[AudioCapture] capture-ready via ${via} after ${latencyMs}ms (rms=${rms.toFixed(4)} peak=${this.gateHeard.peakRms.toFixed(4)} firstSound=${this.gateHeard.firstSoundMs}ms)`);
    try { this.onCaptureReady?.(latencyMs); } catch { /* ok */ }
  }

  /**
   * Stop WebGPU recording: collect PCM chunks, resample to 16kHz only if the
   * context didn't honor 16kHz. Returns the PCM plus the peak amplitude (so the
   * caller can detect a silent/wedged capture). Keeps the engine alive
   * (suspended) — does NOT close the context. Does NOT stop the mic stream;
   * instead schedules an idle-release timer so the stream stays warm for the
   * next recording but turns off after IDLE_RELEASE_MS of inactivity.
   */
  async stopRawRecording(): Promise<{ pcm: Float32Array; sampleRate: number; peak: number; rms: number; diag: Record<string, any> }> {
    const rate = this.rawContextRate || RAW_PCM_SAMPLE_RATE;

    // ── Diagnostics: read mutable track + engine state BEFORE teardown ──
    const track = this.rawStream?.getAudioTracks?.()[0];
    const diag: Record<string, any> = {
      ...this.startDiag,
      ready: track?.readyState,
      muted: track?.muted,
      ctx: this.rawContext?.state,
      ctxRate: this.rawContext?.sampleRate,
      refs: !!(this.rawContext && this.rawSource && this.rawWorklet && this.rawSink),
      msgs: this.workletMsgCount,
    };
    this.lastMutedMs = this.endMuteMeter();
    diag.mutedMs = this.lastMutedMs;
    this.awaitingFirstFrame = false;

    // Release per-recording nodes, but keep context/worklet/keep-alive AND the
    // mic stream (warm-mic optimisation). The stream is released by the idle
    // timer (scheduleIdleRelease below) after IDLE_RELEASE_MS of inactivity.
    this.endReadyGate();
    const dead = this.rawGraphIsDead();
    if (this.rawWorklet) { this.rawWorklet.port.onmessage = null; try { this.rawWorklet.disconnect(); } catch { /* ok */ } this.rawWorklet = undefined; }
    if (this.rawSource) { try { this.rawSource.disconnect(); } catch { /* ok */ } this.rawSource = undefined; }
    // NOTE: rawStream is intentionally NOT stopped here — kept warm for next recording.

    // Concatenate captured chunks
    const totalLength = this.pcmChunks.reduce((sum, c) => sum + c.length, 0);
    const rawPcm = new Float32Array(totalLength);
    let offset = 0;
    for (const chunk of this.pcmChunks) {
      rawPcm.set(chunk, offset);
      offset += chunk.length;
    }
    this.pcmChunks = [];
    this.pcmSamples = 0;

    // Signal stats — answer "is there REAL, varying audio here?" without guessing.
    // peak = loudest point; min/max = does it swing both ways (peaks AND valleys);
    // rms = average energy (real speech: rms << peak; flat/degenerate: rms ≈ peak).
    let peak = 0, min = 0, max = 0, sumSq = 0;
    for (let i = 0; i < rawPcm.length; i++) {
      const s = rawPcm[i];
      if (s > max) max = s;
      if (s < min) min = s;
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
      sumSq += s * s;
    }
    const rms = rawPcm.length ? Math.sqrt(sumSq / rawPcm.length) : 0;

    dlog(`[AudioCapture] Raw PCM: ${rawPcm.length} samples at ${rate}Hz (${(rawPcm.length / rate).toFixed(1)}s) — peak=${peak.toFixed(4)} min=${min.toFixed(4)} max=${max.toFixed(4)} rms=${rms.toFixed(4)}`);

    // Suspend (not close) the persistent context between recordings.
    if (this.rawContext && this.rawContext.state === 'running') {
      this.rawContext.suspend().catch(() => {});
    }

    this.lastStopAt = Date.now(); // mark for next recording's idle-gap calc

    // A device change during the recording deferred its release to here, so the
    // next recording still cold-acquires the (possibly new default) device —
    // which is also what re-arms the full cold readiness gate.
    if (dead) {
      this.dropDeadRawEngine();
    } else {
      this.settleMic();
    }

    // Resample only if the context did NOT honor 16kHz. Last, so that nothing
    // below it can run late against a newer recording.
    const pcm = await resampleTo16k(rawPcm, rate);

    return { pcm, sampleRate: RAW_PCM_SAMPLE_RATE, peak, rms, diag };
  }

  cleanup(): void {
    this.startEpoch++;
    this.endReadyGate();
    if (this.idleReleaseTimer) { clearTimeout(this.idleReleaseTimer); this.idleReleaseTimer = undefined; }
    this.awaitingFirstFrame = false;
    this.engineStaleReason = undefined; // everything is rebuilt from nothing below
    this.muteMetering = false;
    // A recorder left running keeps encoding into a stream nobody will read.
    // (stopRecording's own path arrives here already 'inactive'.)
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.ondataavailable = null;
      try { this.mediaRecorder.stop(); } catch { /* ok */ }
    }
    this.recorderDone = undefined;
    // A deferred mic release must not survive a teardown that bypassed
    // stopRawRecording() — it would fire against the NEXT recording's stream.
    this.micReleasePending = false;
    if (this.animationId !== undefined) {
      clearTimeout(this.animationId);
      this.animationId = undefined;
    }

    // Release the AudioWorklet and any buffered PCM. Without this, a cleanup
    // that isn't preceded by stopRawRecording() (e.g. a failed start, or the
    // standard stop path after a raw start) leaves the worklet node connected
    // and the accumulated PCM chunks referenced — leaking across record cycles.
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = undefined;
    }
    this.pcmChunks = [];
    this.pcmSamples = 0;

    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = undefined;
    }

    if (this.stream) {
      this.stream.getTracks().forEach(track => {
        track.stop();
      });
      this.stream = undefined;
    }

    if (this.audioContext && this.audioContext.state !== 'closed') {
      this.audioContext.close().catch(() => {});
      this.audioContext = undefined;
    }

    this.mediaRecorder = undefined;
    this.analyser = undefined;
    this.dataArray = undefined;
    this.onAudioLevel = undefined;
    this.audioChunks = [];

    // Fully tear down the persistent raw engine too. cleanup() is the "reset
    // everything" path (errors, start-watchdog, unmount, silent-capture
    // recovery), so the next startRawRecording() rebuilds a fresh engine.
    if (this.rawWorklet) { this.rawWorklet.port.onmessage = null; try { this.rawWorklet.disconnect(); } catch { /* ok */ } this.rawWorklet = undefined; }
    if (this.rawSource) { try { this.rawSource.disconnect(); } catch { /* ok */ } this.rawSource = undefined; }
    if (this.keepAliveNode) { try { this.keepAliveNode.stop(); this.keepAliveNode.disconnect(); } catch { /* ok */ } this.keepAliveNode = undefined; }
    if (this.rawSink) { try { this.rawSink.disconnect(); } catch { /* ok */ } this.rawSink = undefined; }
    if (this.rawStream) { this.rawStream.getTracks().forEach(t => t.stop()); this.rawStream = undefined; }
    if (this.rawContext && this.rawContext.state !== 'closed') { this.rawContext.close().catch(() => {}); }
    this.rawContext = undefined;
  }
}
