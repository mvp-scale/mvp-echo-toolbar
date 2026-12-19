/**
 * The live emitter: which words may be released, append-only (LocalAgreement-k).
 * A port of the lab's segmenter.js Emitter. A released word is never taken back:
 *   balanced  a word is released once 4 consecutive decodes agree on it
 *   sentence  nothing early; the whole utterance is appended at its commit (terminals)
 *   raw       every word at once, for engines whose own text is already append-only
 */
export type EmitPreset = 'balanced' | 'sentence' | 'raw';

export const PRESETS: Readonly<Record<EmitPreset, { k: number } | null>> = {
  balanced: { k: 4 },
  sentence: null,
  raw: { k: 1 },
};

/** "Hello," and "hello" are the same word. */
export const normWord = (w: string): string => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/** The words the preset allows, given the partial decodes of the open utterance (latest last). */
export function policyWords(preset: EmitPreset, history: string[][]): string[] {
  const p = PRESETS[preset];
  if (!p || history.length < p.k) return [];
  const last = history.slice(-p.k);
  const out: string[] = [];
  for (let i = 0; i < last[0].length; i++) {
    const word = normWord(last[0][i]);
    if (!last.every((l) => l[i] !== undefined && normWord(l[i]) === word)) break;
    out.push(last[last.length - 1][i]);
  }
  return out;
}

export interface LiveEmitter {
  /** A new decode of the open utterance. Returns the newly released words. */
  partial(words: string[]): string[];
  /**
   * The utterance ended with these words: only what is missing is appended.
   * `more`: the utterance was cut short of the audio already decoded, so words released past
   * the cut stay released (they open the next utterance) and are not appended again.
   */
  commit(words: string[], more?: boolean): string[];
  /** Words of the open utterance already released. */
  released(): number;
  /** Everything released so far, in order. */
  text(): string;
}

export function createLiveEmitter(preset: EmitPreset): LiveEmitter {
  const stream: string[] = [];
  let open: string[] = [];
  let history: string[][] = [];
  return {
    partial(words) {
      if (words.length) history.push(words);
      const candidate = policyWords(preset, history);
      if (candidate.length <= open.length || !open.every((u, i) => normWord(u) === normWord(candidate[i]))) return [];
      const fresh = candidate.slice(open.length);
      open = [...open, ...fresh];
      stream.push(...fresh);
      return fresh;
    },
    commit(words, more = false) {
      const fresh = words.slice(open.length);
      stream.push(...fresh);
      open = more ? open.slice(words.length) : [];
      history = [];
      return fresh;
    },
    released: () => open.length,
    text: () => stream.join(' '),
  };
}
