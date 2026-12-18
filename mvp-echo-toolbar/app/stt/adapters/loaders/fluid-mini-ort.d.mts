export type FluidMiniConfig = Record<string, any> & {
  sampling_rate: number;
  max_single_pass_seconds: number;
  split_target_seconds?: number;
  split_search_seconds?: number;
};
export function parseNpy(buf: Uint8Array): { shape: number[]; data: Float32Array };
export function readWav16k(buf: Uint8Array): Float32Array;
export function subsampled(frames: number, cfg: FluidMiniConfig): number;
export function frontendPlan(frames: number, cfg: FluidMiniConfig): Array<{ a: number; b: number; s: number; e: number; skip: number }>;
export function logMel(wav: Float32Array, cfg: FluidMiniConfig, filters: Float32Array): { data: Float32Array; frames: number; mels: number; valid: number };
export function splitLong(wav: Float32Array, cfg: FluidMiniConfig, target?: number, search?: number): Float32Array[];
export class Tokenizer { constructor(json: any, cfg: FluidMiniConfig); decode(ids: number[]): string }
export function greedyTdt(enc: { data: Float32Array; frames: number }, validLen: number, cfg: FluidMiniConfig, run: { decode: (t: number, prev: any) => Promise<any>; joint: (frame: Float32Array, dec: any) => Promise<Float32Array> }): Promise<number[]>;
export class FluidMiniModel {
  constructor(p: { ort: any; cfg: FluidMiniConfig; filters: Float32Array; tokenizer: Tokenizer; sessions: { frontend: any; encoder: any; decoder: any; joint: any } });
  cfg: FluidMiniConfig;
  transcribePass(wav: Float32Array): Promise<{ text: string; tokens: number[]; metrics: Record<string, number> }>;
  transcribe(audio: Float32Array, sampleRate?: number): Promise<{ text: string; metrics: Record<string, number> }>;
}
export function createFluidMini(p: { ort: any; dir: string; threads?: number }): Promise<FluidMiniModel>;
