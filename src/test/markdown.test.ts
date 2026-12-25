import { describe, it, expect } from "vitest";
import { extractHeadings, hydrateMermaid, renderMarkdown, renderPlainText } from "../lib/markdown";
import { prepareMarkdownForEditor, cleanMarkdownFromEditor } from "../components/MarkdownEditor";

const ACTIVE = "D:\\notes\\my vault\\report\\hello.md";
const ASSET_BASE = "http://asset.localhost/";
// convertFileSrc is mocked like the real one: encodeURIComponent of the whole path.
const asset = (p: string) => ASSET_BASE + encodeURIComponent(p);
const parse = (html: string) => new DOMParser().parseFromString(html, "text/html").body;
const DIR = "D:/notes/my vault/report";

describe("Markdown Path Rendering Tests", () => {
  it("should resolve relative image paths correctly in viewer", async () => {
    const html = await renderMarkdown("![my image](assets/128x128.png)", "dark", "modern", ACTIVE);
    expect(html).toContain(asset(`${DIR}/assets/128x128.png`));
  });

  it("should prepare and clean editor paths with backslashes and spaces", () => {
    const rawMarkdown = "![my image](assets\\128x128.png)";

    const prepared = prepareMarkdownForEditor(rawMarkdown, ACTIVE);
    expect(prepared).toContain(asset(`${DIR}/assets/128x128.png`));

    const cleaned = cleanMarkdownFromEditor(prepared, ACTIVE);
    expect(cleaned).toBe("![my image](assets/128x128.png)");
  });
});

describe("F-11: Korean and spaced paths", () => {
  it("viewer does not double-encode a Korean image path", async () => {
    const html = await renderMarkdown("![x](assets/한글.png)", "dark", "modern", ACTIVE);
    // encoded exactly once: the Korean name appears as %ED..., never as %25ED...
    expect(html).toContain(asset(`${DIR}/assets/한글.png`));
    expect(html).not.toContain("%25ED");
  });

  it("viewer resolves an image whose path has an encoded space", async () => {
    const html = await renderMarkdown("![x](assets/my%20pic.png)", "dark", "modern", ACTIVE);
    expect(html).toContain(asset(`${DIR}/assets/my pic.png`));
  });

  it("editor round trip writes spaces and parentheses percent-encoded", () => {
    const original = "![x](assets/my%20pic%20%281%29.png)";
    const prepared = prepareMarkdownForEditor(original, ACTIVE);
    expect(prepared).toContain(asset(`${DIR}/assets/my pic (1).png`).replace(/\(/g, "%28").replace(/\)/g, "%29"));
    // the URL handed to the editor has no raw space or parenthesis, so it stays one image
    expect(prepared).not.toMatch(/\([^)]*\s[^)]*\)/);
    expect(cleanMarkdownFromEditor(prepared, ACTIVE)).toBe(original);
  });

  it("editor round trip keeps a Korean file name readable", () => {
    const prepared = prepareMarkdownForEditor("![x](assets/한글.png)", ACTIVE);
    expect(cleanMarkdownFromEditor(prepared, ACTIVE)).toBe("![x](assets/한글.png)");
  });

  it("legacy unencoded space paths are repaired on the next save", () => {
    const prepared = prepareMarkdownForEditor("![x](assets/my pic.png)", ACTIVE);
    expect(cleanMarkdownFromEditor(prepared, ACTIVE)).toBe("![x](assets/my%20pic.png)");
  });

  it("escapes alt and title so attributes cannot break out", async () => {
    const html = await renderMarkdown('![a"b](x.png "t<i>")', "dark", "modern", ACTIVE);
    expect(html).toContain('alt="a&quot;b"');
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("i")).toBeNull();
    expect(doc.querySelector("img")?.getAttribute("title")).toBe("t<i>");
  });
});

describe("N-04: image titles", () => {
  it("keeps a double-quoted title out of the path through the editor round trip", () => {
    const original = '![a](assets/b.png "t")';
    const prepared = prepareMarkdownForEditor(original, ACTIVE);
    expect(prepared).toBe(`![a](${asset(`${DIR}/assets/b.png`)} "t")`);
    expect(cleanMarkdownFromEditor(prepared, ACTIVE)).toBe(original);
  });

  it("keeps a single-quoted title containing parentheses", () => {
    const original = "![a](assets/b.png 'see (1)')";
    const prepared = prepareMarkdownForEditor(original, ACTIVE);
    expect(cleanMarkdownFromEditor(prepared, ACTIVE)).toBe(original);
  });

  it("still repairs a legacy spaced path that also has a title", () => {
    const prepared = prepareMarkdownForEditor('![a](assets/my pic.png "t u")', ACTIVE);
    expect(cleanMarkdownFromEditor(prepared, ACTIVE)).toBe('![a](assets/my%20pic.png "t u")');
  });
});

describe("N-01: unknown code fence languages", () => {
  it("renders the document when a fence names a language Shiki does not bundle", async () => {
    const html = await renderMarkdown(
      "```env\nA=1\n```\n\n```nosuchlang\nb\n```\n\n```constructor\nc\n```\n\n```python\nprint('x')\n```",
      "dark", "modern", null
    );
    const text = new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
    expect(text).toContain("A=1");
    expect(text).toContain("b");
    // a bad fence does not stop the valid one from being highlighted
    expect(html).toContain("shiki");
  });
});

describe("F-17: wikilinks", () => {
  it("renders a wikilink as a link", async () => {
    const html = await renderMarkdown("see [[note]] here", "dark", "modern", null);
    expect(html).toContain('data-wikilink="true"');
    expect(html).toContain('data-path="note"');
  });

  it("leaves [[ ]] inside fenced code and inline code alone", async () => {
    const html = await renderMarkdown("```bash\nif [[ -f x ]]; then echo hi; fi\n```\n\n`[[ y ]]`", "dark", "modern", null);
    expect(html).not.toContain("data-wikilink");
    // Shiki wraps tokens in spans, so compare the visible text
    const text = new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
    expect(text).toContain("if [[ -f x ]]; then echo hi; fi");
    expect(text).toContain("[[ y ]]");
  });

  it("highlights a language on its first use (F-27)", async () => {
    const html = await renderMarkdown("```python\nprint('x')\n```", "dark", "modern", null);
    expect(html).toContain("shiki");
  });

  it("escapes HTML in the target", async () => {
    const html = await renderMarkdown("[[<b>x</b>]]", "dark", "modern", null);
    expect(new DOMParser().parseFromString(html, "text/html").querySelector("b")).toBeNull();
  });
});

describe("F-10: sanitizing", () => {
  it("strips meta refresh, style, iframe and event handlers", async () => {
    const html = await renderMarkdown(
      '<meta http-equiv="refresh" content="0;url=https://evil.example">\n\n<style>body{display:none}</style>\n\n<iframe srcdoc="x"></iframe>\n\n<img src="a.png" onerror="alert(1)">',
      "dark", "modern", null
    );
    expect(html).not.toMatch(/<meta/i);
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/onerror/i);
  });

  it("removes javascript: links but keeps http, relative and Korean links", async () => {
    const html = await renderMarkdown(
      "<a href=\"javascript:alert(1)\">bad</a> [ok](https://example.com) [rel](한글.md)",
      "dark", "modern", null
    );
    expect(html).not.toContain("javascript:");
    expect(html).toContain('href="https://example.com"');
    expect(html).toMatch(/href="[^"]*(%ED|한글)/);
  });

  it("keeps asset image URLs", async () => {
    const html = await renderMarkdown("![x](a.png)", "dark", "modern", ACTIVE);
    expect(html).toContain("<img");
    expect(html).toContain("asset.localhost");
  });
});

describe("images outside the document's folder", () => {
  it("resolves .. itself, because the asset protocol refuses it", async () => {
    const html = await renderMarkdown("![x](../img/a.png)", "dark", "modern", ACTIVE);
    expect(html).toContain(asset("D:/notes/my vault/img/a.png"));
  });
});

describe("headings", () => {
  const doc = "---\ntitle: t\n---\n# 첫 제목!\n\ntext\n\n## `code` & [[note|별칭]]\n\n# 첫 제목!\n\n> ### Title\n";

  it("gives the viewer and the outline the same anchors", async () => {
    const headings = extractHeadings(doc);
    expect(headings).toEqual([
      { level: 1, text: "첫 제목!", slug: "첫-제목", line: 3 },
      { level: 2, text: "code & 별칭", slug: "code--별칭", line: 7 },
      { level: 1, text: "첫 제목!", slug: "첫-제목-1", line: 9 },
      { level: 3, text: "Title", slug: "title", line: 11 },
    ]);
    const body = parse(await renderMarkdown(doc));
    // "title" is an id DOMPurify normally drops
    expect([...body.querySelectorAll("[data-slug]")].map((h) => h.id)).toEqual(headings.map((h) => h.slug));
  });
});

describe("front matter", () => {
  it("shows fields as a table", async () => {
    const body = parse(await renderMarkdown("---\ntitle: <b>회의</b>\ntags: [a, b]\ndate: 2026-12-25\n---\nbody"));
    const rows = [...body.querySelectorAll("table.frontmatter tr")].map((r) => [...r.children].map((c) => c.textContent));
    expect(rows).toEqual([["title", "<b>회의</b>"], ["tags", "a, b"], ["date", "2026-12-25"]]);
    expect(body.querySelector("p")?.textContent).toBe("body");
    expect(body.querySelector("hr")).toBeNull();
  });

  it("shows broken YAML as text and leaves dividers alone", async () => {
    expect(parse(await renderMarkdown("---\na: [\n---\nx")).querySelector("pre.frontmatter-raw")?.textContent).toContain("a: [");
    expect(parse(await renderMarkdown("---\n\ntext\n\n---\n\nmore")).querySelectorAll("hr")).toHaveLength(2);
  });
});

describe("task lists", () => {
  it("numbers checkboxes by their line in the whole file", async () => {
    const body = parse(await renderMarkdown("---\na: 1\n---\n- [ ] one\n  - [x] two\n- plain\n\n1. [X] three\n\n[ ] not a list"));
    const boxes = [...body.querySelectorAll<HTMLInputElement>("input.task-checkbox")];
    expect(boxes.map((b) => [b.dataset.line, b.hasAttribute("checked")])).toEqual([["3", false], ["4", true], ["7", true]]);
    expect(body.querySelector("li")?.textContent).not.toContain("[ ]");
  });
});

describe("footnotes and callouts", () => {
  it("links a footnote both ways", async () => {
    const body = parse(await renderMarkdown("본문[^1]\n\n[^1]: 각주"));
    expect(body.querySelector(".footnote-ref a")?.getAttribute("href")).toBe("#fn1");
    expect(body.querySelector("#fn1")?.textContent).toContain("각주");
  });

  it("turns [!NOTE] quotes into callouts and keeps other quotes", async () => {
    const body = parse(await renderMarkdown("> [!WARNING]\n> **조심** 하세요\n\n> [!tip] 제목\n\n> quote"));
    const [warning, tip] = body.querySelectorAll(".callout");
    expect(warning.className).toBe("callout callout-warning");
    expect([...warning.children].map((c) => c.textContent)).toEqual(["주의", "조심 하세요"]);
    expect(warning.querySelector("strong")).not.toBeNull();
    expect([...tip.children].map((c) => c.textContent)).toEqual(["제목"]);
    expect(body.querySelectorAll("blockquote")).toHaveLength(1);
  });
});

describe("math", () => {
  it("renders inline and block formulas", async () => {
    const body = parse(await renderMarkdown("값 $E=mc^2$ 와 $$x$$ 끝\n\n$$\n\\frac{1}{2}\n$$\n\n$$a+b$$"));
    expect(body.querySelectorAll("p .katex")).toHaveLength(2);
    expect(body.querySelectorAll(".math-block .katex-display")).toHaveLength(2);
  });

  it("leaves money, escapes and code alone, and shows a bad formula instead of failing", async () => {
    const body = parse(await renderMarkdown("$5 and $10, $5-$10, \\$x\\$ `$y$`"));
    expect(body.querySelector(".katex")).toBeNull();
    expect(body.textContent).toContain("$5 and $10, $5-$10, $x$ $y$");
    expect(parse(await renderMarkdown("$\\frac{$")).querySelector(".katex-error")).not.toBeNull();
  });
});

describe("mermaid", () => {
  const hydrate = async (source: string) => {
    const root = document.createElement("div");
    root.innerHTML = await renderMarkdown("```mermaid\n" + source + "\n```");
    await hydrateMermaid(root, "dark");
    return root;
  };

  it("draws a diagram", async () => {
    const root = await hydrate("flowchart LR\n A[가] --> B");
    expect(root.querySelector(".mermaid-diagram svg")).not.toBeNull();
    expect(root.textContent).toContain("가");
  });

  it("shows the source and the reason when the diagram is invalid", async () => {
    const root = await hydrate("flowchart LR\n A[ -->");
    expect(root.querySelector(".mermaid-error")).not.toBeNull();
    expect(root.querySelector("pre code")?.textContent).toContain("A[ -->");
  });
});

describe("plain text", () => {
  it("keeps line breaks, escapes HTML and links addresses", () => {
    const body = parse(renderPlainText("a\n  <b>x</b> https://example.com/a?b=1&c=2\n# no heading"));
    expect(body.querySelector("pre")?.textContent).toBe("a\n  <b>x</b> https://example.com/a?b=1&c=2\n# no heading");
    expect(body.querySelector("a")?.getAttribute("href")).toBe("https://example.com/a?b=1&c=2");
  });
});
