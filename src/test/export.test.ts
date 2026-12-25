import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { assetPath, buildDocx, buildHtml } from "../lib/exportDocument";

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));

// A 1x1 png.
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0)
);
const PATH = "C:\\vault\\글\\note.md";

beforeEach(() => {
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const path = (args as { path?: string })?.path ?? "";
    if (command === "read_binary_file" && path.endsWith("그림 1.png")) return PNG.buffer;
    throw new Error(`unexpected ${command} ${path}`);
  });
  // jsdom does not decode images.
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: async () => {} });
  Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => 600 });
});
afterEach(() => vi.mocked(invoke).mockReset());

/** The parts of a .docx we check. Entries may be deflated, so inflate them with Node's zlib. */
const unzip = async (data: Uint8Array): Promise<Map<string, string>> => {
  const { inflateRawSync } = await import("node:zlib");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let end = data.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end--;
  const files = new Map<string, string>();
  let p = view.getUint32(end + 16, true);
  for (let i = 0; i < view.getUint16(end + 10, true); i++) {
    const [size, nameLength] = [view.getUint32(p + 20, true), view.getUint16(p + 28, true)];
    const name = new TextDecoder().decode(data.subarray(p + 46, p + 46 + nameLength));
    const local = view.getUint32(p + 42, true);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = data.subarray(start, start + size);
    files.set(name, new TextDecoder().decode(view.getUint16(p + 10, true) === 8 ? inflateRawSync(raw) : raw));
    p += 46 + nameLength + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  return files;
};

describe("assetPath", () => {
  it("returns the local file behind an asset URL only", () => {
    expect(assetPath(`http://asset.localhost/${encodeURIComponent("C:/v/a b.png")}`)).toBe("C:/v/a b.png");
    expect(assetPath("asset://localhost/%2FUsers%2Fx.png")).toBe("/Users/x.png");
    expect(assetPath("https://example.com/a.png")).toBeNull();
  });
});

describe("buildHtml", () => {
  it("writes one self-contained page with local images inside", async () => {
    const html = await buildHtml("# 제목 & <b>\n\n![그림](<그림 1.png>)\n\n![웹](https://example.com/a.png)", PATH, "note");
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(page.title).toContain("제목 &");
    const sources = [...page.querySelectorAll("img")].map((i) => i.getAttribute("src"));
    expect(sources[0]).toMatch(/^data:image\/png;base64,iVBOR/);
    expect(sources[1]).toBe("https://example.com/a.png");
    expect(html).not.toContain("asset.localhost");
  });

  it("contains nothing that can run", async () => {
    const html = await buildHtml('<script>alert(1)</script><img src=x onerror="alert(1)">\n\n[a](javascript:alert(1))', PATH, "n");
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(page.querySelector("script, [onerror]")).toBeNull();
    expect(page.querySelector('a[href^="javascript"]')).toBeNull();
    expect(html).toContain("default-src 'none'");
  });

  it("keeps plain text files as they are", async () => {
    const html = await buildHtml("a <b>\n  둘째 줄", "C:\\v\\a.txt", "a");
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(page.querySelector("pre")?.textContent).toBe("a <b>\n  둘째 줄");
  });
});

describe("buildDocx", () => {
  it("keeps headings, lists, tables, code, links and images", async () => {
    const markdown = [
      "# 제목",
      "본문 **굵게** *기울임* `코드` [링크](https://example.com/x)",
      "- 하나\n  - 둘\n\n3. 셋",
      "| 이름 | 값 |\n|---|---|\n| 가 | 나 |",
      "```\nline 1\n  line 2\n```",
      "> 인용",
      "![그림](<그림 1.png>)",
      "![없음](none.png)",
    ].join("\n\n");
    const files = await unzip(await buildDocx(markdown, PATH, "note"));
    const xml = files.get("word/document.xml")!;

    expect(xml).toContain('w:val="Heading1"');
    expect(xml).toMatch(/<w:b\/>.*?굵게/s);
    expect(xml).toMatch(/<w:i\/>.*?기울임/s);
    expect(xml).toContain('<w:ilvl w:val="1"/>');
    expect(xml).toMatch(/<w:tbl>.*이름.*값.*가.*나.*<\/w:tbl>/s);
    expect(xml).toContain("  line 2");
    expect(xml).toContain("인용");
    expect(xml).toContain("<w:drawing>");
    expect(xml).toContain("[없음]");
    expect(files.get("word/numbering.xml")).toContain('<w:start w:val="3"/>');
    expect(files.get("word/_rels/document.xml.rels")).toContain("https://example.com/x");
    expect([...files.keys()].some((f) => /^word\/media\/.+\.png$/.test(f))).toBe(true);
    // The picture is scaled to the text width, keeping its proportions (EMU: 9525 per pixel).
    expect(xml).toContain(`cx="${600 * 9525}" cy="${300 * 9525}"`);
  });
});
