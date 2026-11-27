/**
 * Phase 0 timing marks. Log only; durations and metrics, never transcript text.
 * Goes through ilog(), so the lines reach the on-disk log without --diag.
 */
import { ilog } from './diag';

export function logTiming(name: string, ms: number, fields: Record<string, string | number | boolean> = {}): void {
  const extra = Object.entries(fields).map(([k, v]) => ` ${k}=${v}`).join('');
  ilog(`[timing] ${name} ms=${Math.round(ms)}${extra}`);
}
