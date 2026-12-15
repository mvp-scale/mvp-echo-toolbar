import { makeUnavailableLoader } from './unavailable';

/** Stub: needs the Earshot WebGPU decoder, which this version does not include. */
export const earshot = makeUnavailableLoader(
  'earshot',
  'Needs the Earshot WebGPU decoder, which this version does not include.',
);
