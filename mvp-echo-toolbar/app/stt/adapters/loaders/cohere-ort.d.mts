export const SAMPLE_RATE: number;
export const MAX_SINGLE_PASS_SECONDS: number;
export function melFilters(): Float32Array;
export function logMel(audio: Float32Array, filters?: Float32Array): { data: Float32Array; frames: number };
export class Tokenizer {
  constructor(json: any);
  prompt(language?: string): number[];
  readonly eos: number;
  decode(ids: Iterable<number>): string;
}
export function greedyDecode(ort: any, decoder: any, cross: Record<string, any>, prompt: number[], opts: { maxTokens: number; eos: number }): Promise<number[]>;
export function planWindows(audio: Float32Array, maxSec?: number): Float32Array[];
export class CohereModel {
  constructor(p: { ort: any; encoder: any; decoder: any; tokenizer: Tokenizer; filters?: Float32Array; language?: string; maxPassSeconds?: number });
  transcribe(audio: Float32Array, sampleRate?: number): Promise<{ text: string; metrics: Record<string, number> }>;
}
export function createCohere(p: { ort: any; dir: string; threads?: number; language?: string }): Promise<CohereModel>;
export function isSilent(audio: Float32Array, floor?: number): boolean;
export function createCohereWeb(p: { ort: any; read: (rel: string) => Uint8Array; language?: string; ep?: string }): Promise<CohereModel>;
