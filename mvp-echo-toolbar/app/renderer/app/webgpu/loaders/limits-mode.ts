import type { LimitsMode } from '../ort-device';
import type { LoadSpec } from './types';

/** `loaderOptions.limitsMode:'default'` is only for the differential canary; everything else asks for the adapter's maximum. */
export function limitsModeOf(spec: LoadSpec): LimitsMode {
  return spec?.loaderOptions?.limitsMode === 'default' ? 'default' : 'adapter-max';
}
