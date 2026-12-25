import { describe, it, expect } from "vitest";
import { flattenFiles, joinPath, resolveLink, rewriteLinks, samePath } from "../lib/links";

const V = "C:\\vault";
const FILES = ["index.md", "a\\note.md", "b\\note.md", "b\\sub\\deep.md", "b\\only.md", "b\\data.json", "a\\내 문서.md"].map((f) => `${V}\\${f}`);
const at = (f: string) => `${V}\\${f}`;
const resolve = (target: string, kind: "wiki" | "md", from: string) => resolveLink(target, kind, at(from), FILES, [V]);

describe("paths", () => {
  it("resolves . and .. and keeps the separator style and the root", () => {
    expect(joinPath("C:\\a\\b", "../c/./d.png")).toBe("C:\\a\\c\\d.png");
    expect(joinPath("/a/b", "../c.md")).toBe("/a/c.md");
    expect(joinPath("\\\\nas\\share\\x", "..\\..\\..\\y.md")).toBe("\\\\nas\\share\\y.md");
    expect(joinPath("C:\\a", "D:/pic.png")).toBe("D:\\pic.png");
    expect(joinPath("C:", "x.md")).toBe("C:\\x.md".replace("\\", "/"));
  });

  it("compares and flattens", () => {
    expect(samePath("C:\\A\\b.md", "c:/a/B.md")).toBe(true);
    expect(flattenFiles([{ name: "d", path: "/d", is_dir: true, children: [{ name: "x", path: "/d/x", is_dir: false }] }])).toEqual(["/d/x"]);
  });
});

describe("resolveLink", () => {
  it("resolves markdown links from the document's folder", () => {
    expect(resolve("note.md", "md", "b\\x.md").path).toBe(at("b\\note.md"));
    expect(resolve("./note.md", "md", "a\\x.md").path).toBe(at("a\\note.md"));
    expect(resolve("../a/note.md#%EC%A0%9C%EB%AA%A9", "md", "b\\x.md")).toEqual({ path: at("a\\note.md"), anchor: "제목", candidate: null });
    expect(resolve("%EB%82%B4%20%EB%AC%B8%EC%84%9C.md", "md", "a\\x.md").path).toBe(at("a\\내 문서.md"));
    expect(resolve("/b/only.md", "md", "a\\x.md").path).toBe(at("b\\only.md"));
  });

  it("guesses by name only when exactly one file has it", () => {
    expect(resolve("note.md", "md", "index.md")).toEqual({ path: null, anchor: null, candidate: at("note.md") });
    expect(resolve("only.md", "md", "a\\x.md")).toEqual({ path: at("b\\only.md"), anchor: null, candidate: at("a\\only.md") });
    expect(resolve("../only.md", "md", "a\\x.md").path).toBeNull();
    expect(resolve("nly.md", "md", "a\\x.md").path).toBeNull();
  });

  it("resolves wiki links with alias, heading, folder and extension variants", () => {
    expect(resolve("note|별칭", "wiki", "a\\x.md").path).toBe(at("a\\note.md"));
    expect(resolve("deep#둘째 절|보기", "wiki", "index.md")).toEqual({ path: at("b\\sub\\deep.md"), anchor: "둘째 절", candidate: at("deep.md") });
    expect(resolve("b/note", "wiki", "a\\x.md").path).toBe(at("b\\note.md"));
    expect(resolve("data", "wiki", "index.md").path).toBe(at("b\\data.json"));
    expect(resolve("#절", "wiki", "a\\note.md")).toEqual({ path: at("a\\note.md"), anchor: "절", candidate: null });
    expect(resolve("없음", "wiki", "index.md")).toEqual({ path: null, anchor: null, candidate: at("없음.md") });
  });
});

describe("rewriteLinks", () => {
  const movedFrom = (from: string, to: string) => (p: string) =>
    samePath(p, from) || p.toLowerCase().startsWith(`${from.toLowerCase()}\\`) ? to + p.slice(from.length) : p;
  const rewrite = (text: string, from: string, moved: (p: string) => string) =>
    rewriteLinks(text, at(from), moved(at(from)), moved, FILES, [V]);

  it("updates links to a renamed file and leaves everything else as written", () => {
    const moved = movedFrom(at("b\\only.md"), at("b\\새 이름.md"));
    const text = [
      '[x](b/only.md#h "t") [[only]] [[b/only#h|별칭]] [y](<b/only.md>) [z](a/note.md) [w](https://x.y/only.md)',
      "`[[only]]` ``[x](b/only.md)``",
      "```",
      "[[only]]",
      "```",
      "[ref]: b/only.md",
    ].join("\n");
    expect(rewrite(text, "index.md", moved)).toBe([
      '[x](b/새%20이름.md#h "t") [[새 이름]] [[새 이름#h|별칭]] [y](<b/새 이름.md>) [z](a/note.md) [w](https://x.y/only.md)',
      "`[[only]]` ``[x](b/only.md)``",
      "```",
      "[[only]]",
      "```",
      "[ref]: b/새%20이름.md",
    ].join("\n"));
  });

  it("keeps a moved document's own links and images working", () => {
    const moved = movedFrom(at("a\\note.md"), at("b\\sub\\note2.md"));
    expect(rewrite("![i](assets/p%20q.png) [x](./note.md) [y](../b/only.md) [up](../index.md)", "a\\note.md", moved)).toBe(
      "![i](../../a/assets/p%20q.png) [x](./note2.md) [y](../only.md) [up](../../index.md)"
    );
  });

  it("does not touch links between files that moved together", () => {
    const moved = movedFrom(at("b"), at("c"));
    expect(rewrite("![i](assets/p.png) [x](note.md) [y](sub/deep.md) [[only]]", "b\\x.md", moved)).toBe(
      "![i](assets/p.png) [x](note.md) [y](sub/deep.md) [[only]]"
    );
    expect(rewrite("[x](b/sub/deep) [[b/note]]", "index.md", moved)).toBe("[x](c/sub/deep) [[c/note]]");
  });

  it("uses a longer wiki path when the new name is ambiguous", () => {
    const moved = movedFrom(at("b\\only.md"), at("b\\sub\\note.md"));
    expect(rewrite("[[only]]", "index.md", moved)).toBe("[[b/sub/note]]");
  });
});
