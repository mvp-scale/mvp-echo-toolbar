/**
 * The one place the renderer names the live-transcribe IPC surface that main and
 * preload provide (WP8b; contract in app/main/live-ipc.js). If a channel or a
 * payload differs, the fix is here and nowhere else.
 *
 * Pure access: no logging of payloads (they carry dictated text).
 */

export interface LiveView {
  active: boolean;
  committed: string;
  tentative: string;
  seq: number;
}

export interface LiveChunkReply {
  success: boolean;
  text?: string;
  processingTime?: number;
  error?: string;
  /** loader-unavailable, model-unavailable, not-installed, live-unsupported, bad-input, or a transport code. */
  code?: string;
  /** True: end the session. False/absent: this chunk failed, the session continues. */
  terminal?: boolean;
}

export interface LiveSupportReply {
  success?: boolean;
  supported: boolean;
  /** Only 'none' matters here: the model cannot be called while recording. */
  mode: 'text' | 'timestamps' | 'none';
  reason?: string;
  /** 'sentence' when the target window is a terminal. */
  emit?: 'balanced' | 'sentence';
  /** A native streaming model. */
  streaming?: boolean;
  /** Recorded-mode limits of this model (registry data). */
  recorded?: { singlePassMaxS: number; chunkS: number; contextS: number };
}

export interface LiveHotkeyStatus {
  label: string;
  registered: boolean;
  /** Set when the key is off on purpose (for example, same as the dictation hotkey). */
  reason: string | null;
}

export interface LiveApi {
  onLiveShortcutToggle(cb: (pressId?: number) => void): (() => void) | void;
  /** Main -> here: end the live session now, from any phase, and release the mic (the live hotkey always means stop). */
  onLiveShortcutStop(cb: () => void): (() => void) | void;
  /** f32 mono 16 kHz. CPU and remote models only; WebGPU runs in this window. */
  liveTranscribeChunk(buf: ArrayBuffer, opts: { model?: string; language?: string; seq?: number }): Promise<LiveChunkReply>;
  liveUpdate(view: LiveView): Promise<{ success?: boolean } | void>;
  liveSupport(modelId?: string): Promise<LiveSupportReply>;
  /** The microphone level, 0..1, for the live panel's meter. */
  liveLevel(value: number): Promise<unknown> | void;
  getLiveHotkeyStatus(): Promise<LiveHotkeyStatus>;
}

/** The preload surface, or an empty object: every use is optional-called. */
export function liveApi(): Partial<LiveApi> {
  return ((globalThis as any).window?.electronAPI ?? {}) as Partial<LiveApi>;
}
