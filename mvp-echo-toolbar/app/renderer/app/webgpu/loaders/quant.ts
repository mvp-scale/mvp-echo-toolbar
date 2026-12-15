/**
 * Which encoder quantisation a load spec actually carries.
 *
 * The renderer PROBES what the GPU can run (fp16 on shader-f16), but a model row
 * may publish less: an fp32-only row answers `model:ensure` with its own variant.
 * The spec's files are then fp32 whatever was probed, so everything keyed on the
 * quantisation (the fp16 session proof, the cache prep, the fp16 strike count,
 * the "loaded variant" report to main) must follow the spec, not the probe.
 *
 * parakeet.js `fromUrls` takes no quantisation option: the encoder URL is the
 * quantisation. So this is bookkeeping, and it is the spec that is believed.
 */
export type EncoderQuant = 'fp32' | 'fp16';

const isQuant = (v: unknown): v is EncoderQuant => v === 'fp32' || v === 'fp16';

export function encoderQuantFor(
  spec: { variant?: unknown; loaderOptions?: Record<string, unknown> } | null | undefined,
  probed: EncoderQuant,
): EncoderQuant {
  const declared = spec?.loaderOptions?.encoderQuant;
  if (isQuant(declared)) return declared;
  if (isQuant(spec?.variant)) return spec.variant;
  return probed;
}
