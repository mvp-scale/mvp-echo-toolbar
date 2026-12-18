import type { Pack } from './pack.mjs';
export const LANGS: string[];
export function melFeatures(pcm: Float32Array, fb: Float32Array): { mel: Float32Array; T: number };
export class Tokenizer { constructor(tok: any); decode(ids: number[]): string; pieces: string[] }
export class Engram { constructor(pack: Pack); feat(toks: number[], t: number): Float32Array }
export interface WhistleResult {
  text: string; language: string | null; words: unknown[]; ids?: number[];
  ttft_ms: number; decode_tps: number;
  timing?: { mel_ms: number; encode_ms: number; decode_ms: number; steps: number; ms_per_step: number; total_ms: number };
}
export function transcribe(backend: any, ctx: { tok: Tokenizer; fb: Float32Array; engram: Engram }, pcm: Float32Array,
  opts?: { language?: string | null; maxTokens?: number; keywords?: string[]; timestamps?: boolean }): Promise<WhistleResult>;
