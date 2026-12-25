// Fuzzy matching for the quick file picker, including Korean initial consonants (ㅎㅇㄹ → 회의록).

export interface FuzzyMatch {
  score: number;
  /** Indexes of the matched characters in the NFC-normalized text. */
  positions: number[];
}

const INITIALS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const SYLLABLE_BASE = 0xac00;
const SYLLABLE_COUNT = 11172;
const SYLLABLES_PER_INITIAL = 588;

/** macOS stores file names decomposed (NFD); compare and show everything composed. */
export const normalizeText = (s: string): string => s.normalize("NFC");

const sameChar = (query: string, text: string): boolean => {
  if (query === text) return true;
  const initial = INITIALS.indexOf(query);
  if (initial === -1) return false;
  const syllable = text.charCodeAt(0) - SYLLABLE_BASE;
  return (
    syllable >= 0 &&
    syllable < SYLLABLE_COUNT &&
    Math.floor(syllable / SYLLABLES_PER_INITIAL) === initial
  );
};

const isWordStart = (text: string, i: number): boolean => i === 0 || /[\s/\\_\-.()[\]]/.test(text[i - 1]);

const matchToken = (token: string, text: string): FuzzyMatch | null => {
  // A contiguous match always beats scattered characters; one at a word start is best.
  let contiguous = -1;
  for (let i = 0; i + token.length <= text.length; i++) {
    let k = 0;
    while (k < token.length && sameChar(token[k], text[i + k])) k++;
    if (k < token.length) continue;
    if (isWordStart(text, i)) {
      contiguous = i;
      break;
    }
    if (contiguous === -1) contiguous = i;
  }
  if (contiguous !== -1) {
    return {
      score: 100 + token.length * 4 + (isWordStart(text, contiguous) ? 20 : 0) - contiguous * 0.1,
      positions: Array.from(token, (_, k) => contiguous + k),
    };
  }

  const positions: number[] = [];
  let score = 0;
  let from = 0;
  for (const ch of token) {
    let i = from;
    while (i < text.length && !sameChar(ch, text[i])) i++;
    if (i >= text.length) return null;
    if (positions.length > 0 && i === positions[positions.length - 1] + 1) score += 4;
    if (isWordStart(text, i)) score += 3;
    score += 1;
    positions.push(i);
    from = i + 1;
  }
  return { score, positions };
};

/** Every space-separated word of the query must match; order between words does not matter. */
export const fuzzyMatch = (query: string, text: string): FuzzyMatch | null => {
  const target = normalizeText(text).toLowerCase();
  const tokens = normalizeText(query).toLowerCase().split(/\s+/).filter(Boolean);
  let score = 0;
  const positions = new Set<number>();
  for (const token of tokens) {
    const match = matchToken(token, target);
    if (!match) return null;
    score += match.score;
    match.positions.forEach((p) => positions.add(p));
  }
  // Prefer the shorter of two names that match equally well.
  return { score: score - target.length * 0.05, positions: [...positions].sort((a, b) => a - b) };
};
