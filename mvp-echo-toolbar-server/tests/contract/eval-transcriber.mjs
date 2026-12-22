/** Transcriber module for scripts/eval-models.mjs: POSTs each clip's audio to the server. */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

export default async function transcribe({ model, clip }) {
  const url = (process.env.ECHO_SERVER_URL || '').replace(/\/$/, '');
  const form = new FormData();
  form.append('file', new Blob([readFileSync(clip.audio)], { type: 'audio/wav' }), basename(clip.audio));
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('language', 'en');
  const headers = process.env.ECHO_API_KEY ? { Authorization: `Bearer ${process.env.ECHO_API_KEY}` } : {};
  const res = await fetch(`${url}/v1/audio/transcriptions`, { method: 'POST', body: form, headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { text: (await res.json()).text };
}
