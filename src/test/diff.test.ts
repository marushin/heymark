import { describe, expect, it } from "vitest";
import { diffLines } from "../lib/diff";

const show = (before: string, after: string) =>
  diffLines(before, after).map((l) => ({ same: " ", add: "+", remove: "-" })[l.type] + l.text);

describe("diffLines", () => {
  it("shows changed, added and removed lines in place", () => {
    expect(show("a\nb\nc", "a\nB\nc")).toEqual([" a", "-b", "+B", " c"]);
    expect(show("a\nc", "a\nb\nc")).toEqual([" a", "+b", " c"]);
    expect(show("a\nb\nc", "a\nc")).toEqual([" a", "-b", " c"]);
  });

  it("handles equal and empty input", () => {
    expect(show("a\nb", "a\nb")).toEqual([" a", " b"]);
    expect(show("", "a")).toEqual(["+a"]);
    expect(show("a", "")).toEqual(["-a"]);
    expect(show("", "")).toEqual([]);
  });

  it("always reproduces both sides", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const text = () => Array.from({ length: 1 + random(30) }, () => "abcd"[random(4)]).join("\n");
    for (let i = 0; i < 300; i++) {
      const [before, after] = [text(), text()];
      const lines = diffLines(before, after);
      expect(lines.filter((l) => l.type !== "add").map((l) => l.text).join("\n")).toBe(before);
      expect(lines.filter((l) => l.type !== "remove").map((l) => l.text).join("\n")).toBe(after);
    }
  });

  it("stays correct when the texts have nothing in common", () => {
    const before = Array.from({ length: 3000 }, (_, i) => `a${i}`).join("\n");
    const after = Array.from({ length: 3000 }, (_, i) => `b${i}`).join("\n");
    const lines = diffLines(before, after);
    expect(lines.filter((l) => l.type === "remove")).toHaveLength(3000);
    expect(lines.filter((l) => l.type === "add")).toHaveLength(3000);
  });
});
