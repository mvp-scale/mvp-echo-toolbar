/**
 * Removes the two fillers Deepgram removes by default, "uh" and "um" (drawn-out spellings too), and nothing else:
 * https://developers.deepgram.com/docs/filler-words. English only: "um" is a real word in German and Portuguese.
 * Kept on purpose: uh-huh, uh-uh, uh-oh, mhm, and "UM" / "UH" in capitals.
 *
 * `appendOnly` (live typing): typed words cannot change, so the result for the first words is always the start of the
 * result for all of them. The price: the full stop on a removed "um." is lost there.
 */
const FILLER = /^([Uu]h+|[Uu]m+)([.,!?;:…-]*)$/;
const ENDS_SENTENCE = /[.!?…]$/;

export function removeFillers(text, { appendOnly = false } = {}) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  if (!words.some((w) => FILLER.test(w))) return text ?? '';
  const out = [];
  let capital = false; // a removed filler opened the sentence: the next word opens it now
  for (const word of words) {
    const filler = FILLER.exec(word);
    if (!filler) {
      out.push(capital ? word.charAt(0).toUpperCase() + word.slice(1) : word);
      capital = false;
      continue;
    }
    const prev = out[out.length - 1];
    const opens = prev === undefined || ENDS_SENTENCE.test(prev);
    if (opens && /^U/.test(word)) capital = true;
    const stop = /^[.!?]$/.exec(filler[2]);
    if (stop && !opens && !appendOnly) out[out.length - 1] = prev.replace(/[,;:]$/, '') + stop[0];
  }
  return out.join(' ');
}
