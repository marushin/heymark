export interface DiffLine {
  type: "same" | "add" | "remove";
  text: string;
}

/** Give up on a minimal diff beyond this many changed lines; time and memory grow with its square. */
const MAX_EDITS = 1500;

/** Line diff (Myers). `remove` lines come from `before`, `add` lines from `after`. */
export const diffLines = (before: string, after: string): DiffLine[] => {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");

  // Most edits touch one place, so cut the equal start and end off first.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const same = (text: string): DiffLine => ({ type: "same", text });
  return [
    ...a.slice(0, start).map(same),
    ...diffMiddle(a.slice(start, endA), b.slice(start, endB)),
    ...a.slice(endA).map(same),
  ];
};

const diffMiddle = (a: string[], b: string[]): DiffLine[] => {
  const replaceAll = (): DiffLine[] => [
    ...a.map((text): DiffLine => ({ type: "remove", text })),
    ...b.map((text): DiffLine => ({ type: "add", text })),
  ];
  if (a.length === 0 || b.length === 0) return replaceAll();

  // furthest[k + offset] is the furthest x reached on diagonal k = x - y.
  const limit = Math.min(a.length + b.length, MAX_EDITS);
  const offset = limit + 1;
  const furthest = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= limit; d++) {
    trace.push(furthest.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && furthest[offset + k - 1] < furthest[offset + k + 1]);
      let x = down ? furthest[offset + k + 1] : furthest[offset + k - 1] + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x++;
        y++;
      }
      furthest[offset + k] = x;
      if (x >= a.length && y >= b.length) return backtrack(a, b, trace);
    }
  }
  return replaceAll();
};

const backtrack = (a: string[], b: string[], trace: Int32Array[]): DiffLine[] => {
  const out: DiffLine[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d >= 0; d--) {
    const row = trace[d];
    const at = (k: number) => row[k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push({ type: "same", text: a[--x] });
      y--;
    }
    if (d > 0) {
      if (down) out.push({ type: "add", text: b[--y] });
      else out.push({ type: "remove", text: a[--x] });
    }
  }
  return out.reverse();
};
