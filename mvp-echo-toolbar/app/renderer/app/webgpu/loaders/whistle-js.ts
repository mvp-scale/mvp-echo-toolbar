import { makeUnavailableLoader } from './unavailable';

/** Stub: needs the Whistle WebGPU runtime, which this version does not include. */
export const whistleJs = makeUnavailableLoader(
  'whistle-js',
  'Needs the Whistle WebGPU runtime, which this version does not include.',
);
