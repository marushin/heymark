// The WYSIWYG editor writes the whole document back in its own markdown style, so one edited
// word used to rewrite every list bullet and table in the file. This keeps the original text
// of every top-level block that the user did not change.

/** The part of a markdown syntax tree (mdast root) that is needed here. */
export interface SyntaxTree {
  children: {
    type: string;
    position?: { start: { offset?: number }; end: { offset?: number } };
  }[];
}
export type ParseMarkdown = (markdown: string) => SyntaxTree;

interface Block {
  type: string;
  text: string;
  /** Text between the previous block (or the start) and this one. */
  gap: string;
}
interface Blocks {
  blocks: Block[];
  tail: string;
}

/** Link definitions are resolved into the links by the editor and disappear from its output. */
const isDefinition = (b: Block) => b.type === "definition";

const splitBlocks = (markdown: string, parse: ParseMarkdown): Blocks | null => {
  const blocks: Block[] = [];
  let end = 0;
  for (const node of parse(markdown).children) {
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from === undefined || to === undefined || from < end) return null;
    const gap = markdown.slice(end, from);
    if (gap.trim()) return null;
    blocks.push({ type: node.type, text: markdown.slice(from, to), gap });
    end = to;
  }
  const tail = markdown.slice(end);
  return tail.trim() ? null : { blocks, tail };
};

const sameTypes = (a: Block[], b: Block[]) =>
  a.length === b.length && a.every((block, i) => block.type === b[i].type);

/** Above this many comparisons the changed middle part is treated as rewritten. */
const MAX_LCS_CELLS = 4_000_000;

/** For every item of `b`: the index of the matching item of `a`, or -1 (longest common subsequence). */
export const matchSequence = (a: string[], b: string[]): number[] => {
  const match = new Array<number>(b.length).fill(-1);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) match[start] = start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) match[--endB] = --endA;

  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0 || n * m > MAX_LCS_CELLS) return match;
  const width = m + 1;
  const length = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      length[i * width + j] =
        a[start + i] === b[start + j]
          ? length[(i + 1) * width + j + 1] + 1
          : Math.max(length[(i + 1) * width + j], length[i * width + j + 1]);
    }
  }
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[start + i] === b[start + j]) match[start + j++] = start + i++;
    else if (length[(i + 1) * width + j] >= length[i * width + j + 1]) i++;
    else j++;
  }
  return match;
};

/**
 * @param original what the file contains
 * @param baseline what the editor writes for `original` before any edit
 * @returns a function from the editor's current output to the text to save
 */
export const createPreserver = (
  original: string,
  baseline: string,
  parse: ParseMarkdown
): ((current: string) => string) => {
  let source: Blocks | null = null;
  let written: Blocks | null = null;
  /** Position in `source.blocks` of each block of `written`. */
  let sourceIndex: number[] = [];
  let prepared = false;

  const prepare = () => {
    prepared = true;
    source = splitBlocks(original, parse);
    written = splitBlocks(baseline, parse);
    if (!source || !written) return;
    const all = source.blocks;
    const visible = all.map((_, i) => i).filter((i) => !isDefinition(all[i]));
    if (sameTypes(all, written.blocks)) sourceIndex = all.map((_, i) => i);
    else if (sameTypes(visible.map((i) => all[i]), written.blocks)) sourceIndex = visible;
    // The blocks do not line up, so there is no telling which text belongs to which.
    else source = null;
  };

  return (current) => {
    if (current === baseline) return original;
    if (!prepared) prepare();
    const now = source && written ? splitBlocks(current, parse) : null;
    if (!source || !written || !now) return current;

    const from = source.blocks;
    const match = matchSequence(written.blocks.map((b) => b.text), now.blocks.map((b) => b.text));
    const hidden = from.map((_, i) => i).filter((i) => !sourceIndex.includes(i));

    let out = "";
    let last = -1; // source index of the block written last, or -1 if it is new text
    const emit = (block: Block, index: number, fallbackGap: string) => {
      const follows = index >= 0 && (index === 0 ? out === "" : last === index - 1 && out !== "");
      out += follows ? block.gap : out === "" ? "" : fallbackGap || "\n\n";
      out += block.text;
      last = index;
    };
    const emitHiddenBefore = (index: number) => {
      while (hidden.length > 0 && hidden[0] < index) {
        const i = hidden.shift()!;
        emit(from[i], i, "\n\n");
      }
    };
    now.blocks.forEach((block, i) => {
      const index = match[i] >= 0 ? sourceIndex[match[i]] : -1;
      if (index >= 0) {
        emitHiddenBefore(index);
        emit(from[index], index, block.gap);
      } else {
        emit(block, -1, block.gap);
      }
    });
    emitHiddenBefore(from.length);
    out += last === from.length - 1 ? source.tail : now.tail || "\n";

    // Text that is correct on its own can still merge with a neighbour (a list after a list).
    const check = splitBlocks(out, parse);
    const visibleOut = check?.blocks.filter((b) => !isDefinition(b));
    const visibleNow = now.blocks.filter((b) => !isDefinition(b));
    return visibleOut && sameTypes(visibleOut, visibleNow) ? out : current;
  };
};
