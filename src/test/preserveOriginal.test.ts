import { describe, it, expect } from "vitest";
import { Editor, rootCtx, defaultValueCtx, remarkCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { getMarkdown, replaceAll } from "@milkdown/kit/utils";
import { cleanMarkdownFromEditor, prepareMarkdownForEditor, relativePath } from "../lib/editorMarkdown";
import { createPreserver, matchSequence, type SyntaxTree } from "../lib/preserveOriginal";

/** Open `original` in Milkdown, change its own output with `edit`, and return what would be saved. */
const editAndSave = async (original: string, edit: (markdown: string) => string) => {
  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, document.createElement("div"));
      ctx.set(defaultValueCtx, original);
    })
    .use(commonmark)
    .use(gfm)
    .create();
  const read = () => cleanMarkdownFromEditor(editor.action(getMarkdown()), null);
  const baseline = read();
  const parse = editor.action((ctx) => (md: string) => ctx.get(remarkCtx).parse(md) as SyntaxTree);
  const preserve = createPreserver(original, baseline, parse);
  const edited = edit(baseline);
  if (edited !== baseline) editor.action(replaceAll(edited));
  const saved = preserve(read());
  await editor.destroy();
  return { baseline, saved };
};

const DOC = `Title
=====
- one
- two
    - nested

| a | b |
|---|---|
| 1 | 2 |


Some __bold__ text with a [ref][1].

1) first
2) second

[1]: https://example.com
***
last [[note]] line`;

describe("preserveOriginal", () => {
  it("returns the file unchanged when nothing was edited", async () => {
    const { baseline, saved } = await editAndSave(DOC, (md) => md);
    expect(baseline).not.toBe(DOC); // the editor alone would have rewritten it
    expect(saved).toBe(DOC);
  });

  it("only rewrites the edited block", async () => {
    const { saved } = await editAndSave(DOC, (md) => md.replace("last", "final"));
    expect(saved).toBe(DOC.replace("***\nlast [[note]] line", "***\n\nfinal [[note]] line\n"));
  });

  it("keeps the text around an added and a removed block", async () => {
    const added = await editAndSave("* a\n\n__b__\nc\n\n* d\n", (md) => md.replace("__b__", "new paragraph\n\n__b__"));
    expect(added.saved).toBe("* a\n\nnew paragraph\n\n__b__\nc\n\n* d\n");
    const removed = await editAndSave("+ a\n\n__b__\n\n1) c\n\n\nend\n", (md) => md.replace("__b__\n\n", ""));
    expect(removed.saved).toBe("+ a\n\n1) c\n\n\nend\n");
  });

  it("keeps link definitions even when the block next to them changes", async () => {
    const { saved } = await editAndSave("see [x][1]\n\nend\n\n[1]: https://a.b\n", (md) => md.replace("end", "END"));
    expect(saved).toContain("see [x][1]\n\nEND");
    expect(saved).toContain("[1]: https://a.b");
  });

  it("falls back to the editor's output when the blocks do not line up", () => {
    const parse = (md: string): SyntaxTree => ({
      children: Array.from(md.matchAll(/[^\n]+/g), (m) => ({
        type: "paragraph",
        position: { start: { offset: m.index }, end: { offset: m.index + m[0].length } },
      })),
    });
    expect(createPreserver("a\n\nb", "a", parse)("a changed")).toBe("a changed");
  });
});

describe("matchSequence", () => {
  it("finds the longest common subsequence", () => {
    expect(matchSequence(["a", "b", "c", "d"], ["a", "x", "c", "d"])).toEqual([0, -1, 2, 3]);
    expect(matchSequence(["a", "b", "c", "e"], ["b", "c", "a", "e"])).toEqual([1, 2, -1, 3]);
    expect(matchSequence([], ["a"])).toEqual([-1]);
  });
});

describe("images outside the document's folder", () => {
  it.each([
    ["C:\\v\\docs\\a.md", "../img/p%201.png", "C:/v/img/p 1.png"],
    ["\\\\nas\\share\\docs\\a.md", "../p.png", "//nas/share/p.png"],
    ["/Users/me/docs/a.md", "../../x/p.png", "/Users/x/p.png"],
    ["C:\\v\\a.md", "assets/p.png", "C:/v/assets/p.png"],
  ])("%s: %s", (doc, src, absolute) => {
    const prepared = prepareMarkdownForEditor(`![x](${src})`, doc);
    expect(decodeURIComponent(prepared)).toBe(`![x](http://asset.localhost/${absolute})`);
    expect(cleanMarkdownFromEditor(prepared, doc)).toBe(`![x](${src})`);
  });

  it("has no relative path to another drive or share", () => {
    expect(relativePath("C:/v", "D:/p.png")).toBeNull();
    expect(relativePath("//nas/one/v", "//nas/two/p.png")).toBeNull();
  });
});
