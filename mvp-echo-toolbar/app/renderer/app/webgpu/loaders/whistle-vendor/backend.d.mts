export class OrtBackend {
  constructor(ort: any, enc: any, dec: any, opts?: { encGpu?: boolean; decGpu?: boolean });
  encode(mel: Float32Array, T: number): Promise<number>;
  release(): void;
}
