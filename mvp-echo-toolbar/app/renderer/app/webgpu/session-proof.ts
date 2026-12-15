/**
 * After a session-create failure: was everything the session needed actually here?
 *
 * parakeet.js 1.4.4 throws whatever ORT throws, and inside that one call ORT
 * loads its runtime (from a CDN) and then the model bytes. So the error itself
 * cannot say whether this GPU rejected the model. This proves the rest instead:
 *
 *   - a GPU device was obtained and has not been lost
 *   - the runtime is up: the small decoder gets a session on wasm. ORT remembers
 *     a failed runtime load, so in the same worker this cannot succeed after one.
 *   - every model file, and the tokenizer, can be read to the end right now
 *
 * Any doubt, including running out of time, is "not proven". What it cannot rule
 * out: a one-off fetch error that has cleared by the re-read, or running out of
 * GPU or system memory. That is why one proven failure condemns nothing
 * (fp16-verdict.ts), and why the verdict ends with the session.
 */
import { withDeadline, SESSION_PROOF_DEADLINE_MS } from '../deadlines';
import { errorForLog } from './failure-kind';

/** Reads and discards, so a 1.2GB encoder is never held in memory twice. */
async function readToEnd(url: string, fetchImpl: typeof fetch): Promise<void> {
  const response = await fetchImpl(url);
  if (!response.ok || !response.body) throw new Error(`model file unreadable (HTTP ${response.status})`);
  const reader = response.body.getReader();
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
  }
  const expected = Number(response.headers.get('content-length') ?? 0);
  if (received === 0 || (expected > 0 && received !== expected)) {
    throw new Error(`model file incomplete (${received} of ${expected} bytes)`);
  }
}

export async function proveSessionInputs({
  urls, ort, deviceAlive, fetchImpl = (url) => fetch(url), deadlineMs = SESSION_PROOF_DEADLINE_MS,
}: {
  /** What the session was created from. Every `*Url` string is a file it needed. */
  urls: Record<string, unknown>;
  /** The ONNX Runtime parakeet.js loaded, if it got that far. */
  ort: any;
  deviceAlive: () => Promise<boolean>;
  fetchImpl?: (url: string) => Promise<Response>;
  deadlineMs?: number;
}): Promise<boolean> {
  const prove = async () => {
    const { decoderUrl, encoderUrl, tokenizerUrl } = urls;
    if (!encoderUrl || !decoderUrl || !tokenizerUrl) return false;
    if (!ort?.InferenceSession || !(await deviceAlive())) return false;
    const control = await ort.InferenceSession.create(decoderUrl, { executionProviders: ['wasm'] });
    await control?.release?.();
    for (const [key, url] of Object.entries(urls)) {
      if (key.endsWith('Url') && typeof url === 'string') await readToEnd(url, fetchImpl as typeof fetch);
    }
    return deviceAlive();
  };
  try {
    return await withDeadline<boolean>(prove(), deadlineMs, 'session proof');
  } catch (error) {
    console.warn(`[SessionProof] not proven: ${errorForLog(error)}`);
    return false;
  }
}
