/**
 * The hosted endpoint address: what is acceptable, and what gets requested.
 *
 * The saved value stays exactly as typed, so the Settings field is never
 * rewritten under the user. The URLs actually requested are derived from it
 * here, so the connection test and transcription cannot disagree (EN-08).
 */
const TRANSCRIPTIONS = '/v1/audio/transcriptions';
const INVALID = 'Enter a full address starting with http:// or https://';

/** @returns {{ok: true, value: string|null} | {ok: false, error: string}} empty is ok and means "none". */
function validateEndpointUrl(input) {
  const invalid = { ok: false, error: INVALID };
  if (input === null || input === undefined) return { ok: true, value: null };
  if (typeof input !== 'string') return invalid;
  const value = input.trim();
  if (!value) return { ok: true, value: null };
  // new URL() alone accepts "localhost:8000" and "http:/host".
  if (!/^https?:\/\/[^/]/i.test(value)) return invalid;
  try {
    return new URL(value).hostname ? { ok: true, value } : invalid;
  } catch (_e) {
    return invalid;
  }
}

/**
 * A bare host or `/v1` gets the standard path. Any other path is the user's own
 * and is used as typed.
 */
function transcriptionUrl(saved) {
  let url;
  try { url = new URL(saved); } catch (_e) { return saved; }
  const path = url.pathname.replace(/\/+$/, '');
  let wanted;
  if (path === '' || path === '/v1') wanted = TRANSCRIPTIONS;
  else if (path.endsWith(TRANSCRIPTIONS)) wanted = path;
  else return saved;
  if (url.pathname === wanted) return saved;
  url.pathname = wanted;
  return url.toString();
}

/** What `/health` and `/v1/models` hang off. */
function serverBaseUrl(saved) {
  return transcriptionUrl(saved).replace(/\/v1\/audio\/transcriptions$/, '').replace(/\/+$/, '');
}

module.exports = { validateEndpointUrl, transcriptionUrl, serverBaseUrl };
