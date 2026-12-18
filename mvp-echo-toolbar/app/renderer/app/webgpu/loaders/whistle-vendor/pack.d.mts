export interface Pack { man: any; buf: ArrayBuffer; base: number }
export function parsePack(buf: ArrayBuffer): Pack;
export function buildModelData(pack: Pack, modelName: string, onProgress?: (frac: number) => void): Uint8Array;
export function f16ToF32(h: number): number;
export function f32ToF16(v: number): number;
export function dequantRowsInto(pack: Pack, seg: any, r0: number, r1: number, res: Float32Array): void;
