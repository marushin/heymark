// Export the active document as a single HTML file or a Word document. Both start from the
// same sanitized HTML the viewer shows, so every syntax the viewer knows is exported too.

import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import type { IRunOptions, Paragraph as WordParagraph, ParagraphChild, Table as WordTable } from "docx";
import { useVaultStore } from "../store/useVaultStore";
import type { WriteOutcome } from "../types/tauri";
import { flushEditor } from "./editorBridge";
import { hydrateMermaid, renderMarkdown } from "./markdown";
import { isMarkdownPath, safeDecode } from "./pathUtils";

interface Source {
  path: string;
  content: string;
  /** File name without its extension. */
  name: string;
}

/** The document on screen, including edits that are not saved yet. */
const activeSource = (): Source | null => {
  flushEditor();
  const { tabs, activeTabIndex, isEditing, editPath, editContent, fileContent, loadError } =
    useVaultStore.getState();
  const path = tabs[activeTabIndex];
  if (!path || loadError) return null;
  const fileName = path.split(/[/\\]/).pop() || "document";
  return {
    path,
    content: isEditing && editPath === path ? editContent : fileContent,
    name: fileName.replace(/\.[^.]+$/, ""),
  };
};

const saveTarget = (source: Source, extension: string, filterName: string) =>
  save({
    defaultPath: source.path.replace(/\.[^./\\]+$/, "") + `.${extension}`,
    filters: [{ name: filterName, extensions: [extension] }],
  });

const runExport = async (
  extension: string,
  filterName: string,
  write: (source: Source, target: string) => Promise<void>
): Promise<void> => {
  const { showToast } = useVaultStore.getState();
  const source = activeSource();
  if (!source) return;
  try {
    const target = await saveTarget(source, extension, filterName);
    if (!target) return;
    await write(source, target);
    showToast(`내보냈습니다: ${target.split(/[/\\]/).pop()}`);
  } catch (e) {
    console.error("Export failed:", e);
    showToast(`내보내지 못했습니다. ${e instanceof Error ? e.message : e}`, "error");
  }
};

export const exportHtml = (): Promise<void> =>
  runExport("html", "HTML", async (source, target) => {
    const outcome = await invoke<WriteOutcome>("write_file", {
      path: target,
      content: await buildHtml(source.content, source.path, source.name),
      options: { encoding: "utf-8", crlf: false },
    });
    if (outcome.status !== "saved") throw new Error("파일을 쓰지 못했습니다.");
  });

export const exportDocx = (): Promise<void> =>
  runExport("docx", "Word 문서", async (source, target) => {
    const data = await buildDocx(source.content, source.path, source.name);
    await invoke("write_binary_file", { path: target, data: Array.from(data) });
  });

// --- Shared: rendering and images -----------------------------------------------

/** Render off screen. The element is in the page because diagrams are measured while drawn. */
const withRendered = async <T>(
  content: string,
  path: string,
  use: (root: HTMLElement) => Promise<T>
): Promise<T> => {
  const root = document.createElement("div");
  root.className = "markdown-body";
  root.style.cssText = "position:absolute;left:-10000px;top:0;width:800px";
  document.body.appendChild(root);
  try {
    if (isMarkdownPath(path)) {
      root.innerHTML = await renderMarkdown(content, "light", "modern", path);
      try {
        await hydrateMermaid(root, "light");
      } catch (e) {
        console.error("Diagrams could not be drawn, exporting their source:", e);
      }
    } else {
      const pre = document.createElement("pre");
      pre.textContent = content;
      root.appendChild(pre);
    }
    root.querySelectorAll("button").forEach((b) => b.remove());
    return await use(root);
  } finally {
    root.remove();
  }
};

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};

/** The file behind an asset URL made by `convertFileSrc`, or null for any other URL. */
export const assetPath = (src: string): string | null => {
  const m = /^(?:https?:\/\/asset\.localhost|asset:\/\/localhost)\/(.+)$/i.exec(src);
  return m ? safeDecode(m[1]) : null;
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

const fromDataUrl = (url: string): Uint8Array =>
  Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (c) => c.charCodeAt(0));

/** A local image as a data URL. Null if it is remote, missing or not an image type we know. */
const localImage = async (src: string): Promise<string | null> => {
  if (src.startsWith("data:")) return src;
  const path = assetPath(src);
  const mime = path && MIME[path.split(".").pop()!.toLowerCase()];
  if (!path || !mime) return null;
  try {
    const bytes = new Uint8Array(await invoke<ArrayBuffer>("read_binary_file", { path }));
    return `data:${mime};base64,${toBase64(bytes)}`;
  } catch (e) {
    console.warn("Image not exported:", path, e);
    return null;
  }
};

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// --- HTML -----------------------------------------------------------------------

const BASE_CSS = `
body { font-family: "Pretendard", "Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo", sans-serif; line-height: 1.6; color: #1f2328; }
pre { padding: 14px; overflow-x: auto; background: #f6f8fa; border-radius: 6px; }
code, pre { font-family: Consolas, Menlo, monospace; font-size: 0.92em; }
table { border-collapse: collapse; }
th, td { border: 1px solid #d0d7de; padding: 6px 12px; }
blockquote { margin-left: 0; padding-left: 1em; border-left: 4px solid #d0d7de; color: #59636e; }
img, svg { max-width: 100%; height: auto; }
`;

// After the app's own rules, which size the page as an app window that does not scroll.
const PAGE_CSS = `
html, body { height: auto; min-height: 0; overflow: visible; background: #fff; user-select: text; -webkit-user-select: text; }
body { display: block; margin: 0; }
.markdown-body { display: block; height: auto; max-width: 860px; margin: 0 auto; padding: 40px 24px; box-sizing: border-box; overflow: visible; }
`;

/** Replace `url(...)` in a rule with data URLs so the exported file needs nothing else. */
const inlineUrls = async (css: string, base: string): Promise<string> => {
  const urls = [...css.matchAll(/url\((["']?)([^"')]+)\1\)/g)];
  for (const [whole, , url] of urls) {
    if (url.startsWith("data:")) continue;
    let replacement = "none";
    try {
      const response = await fetch(new URL(url, base).href);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const type = url.includes(".woff2") ? "font/woff2" : response.headers.get("content-type") || "";
      replacement = `url("data:${type};base64,${toBase64(bytes)}")`;
    } catch (e) {
      console.warn("Style resource not exported:", url, e);
    }
    css = css.replace(whole, replacement);
  }
  return css;
};

const matches = (page: Document, selector: string): boolean => {
  try {
    // States such as :hover never match while exporting, but the rule is still wanted.
    return !!page.querySelector(selector.replace(/::?[a-z-]+(?![a-z-]*\()/gi, (p) => (/^:(root|first|last|only|nth)/i.test(p) ? p : "")));
  } catch {
    return false;
  }
};

/** The app's rules that apply to `page`, so callouts, math and tables look like in the viewer. */
const collectCss = async (page: Document): Promise<string> => {
  const usesMath = !!page.querySelector(".katex");
  const out: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRule[];
    try {
      rules = Array.from(sheet.cssRules);
    } catch {
      continue; // a sheet from another origin cannot be read
    }
    const base = sheet.href || document.baseURI;
    for (const rule of rules) {
      const css = rule.cssText;
      if (css.startsWith("@font-face")) {
        if (!usesMath || !/font-family:\s*["']?KaTeX/i.test(css)) continue;
        // Every browser that opens the file reads woff2; the older formats only add size.
        const woff2 = /url\((["']?)[^"')]*\.woff2[^"')]*\1\)\s*format\([^)]*\)/.exec(css);
        out.push(await inlineUrls(woff2 ? css.replace(/src:[^;]*;/, `src: ${woff2[0]};`) : css, base));
      } else {
        const selector = (rule as CSSStyleRule).selectorText;
        if (selector && matches(page, selector)) out.push(await inlineUrls(css, base));
      }
    }
  }
  // The same stylesheet can be loaded twice; its fonts are too large to repeat.
  return [...new Set(out)].join("\n");
};

export const buildHtml = (content: string, path: string, name: string): Promise<string> =>
  withRendered(content, path, async (root) => {
    for (const img of Array.from(root.querySelectorAll("img"))) {
      const data = await localImage(img.getAttribute("src") || "");
      if (data) img.setAttribute("src", data);
    }
    // These only work inside the app.
    root.querySelectorAll("a[data-wikilink]").forEach((a) => a.removeAttribute("href"));
    root.querySelectorAll("input").forEach((i) => i.setAttribute("disabled", ""));

    const title = root.querySelector("h1")?.textContent?.trim() || name;
    const body = `<div class="markdown-body">${root.innerHTML}</div>`;
    const page = document.implementation.createHTMLDocument(title);
    page.documentElement.setAttribute("data-theme", "light");
    page.documentElement.setAttribute("data-skin", "modern");
    page.body.innerHTML = body;
    const css = [BASE_CSS, await collectCss(page), PAGE_CSS].join("\n").replace(/<\/style/gi, "<\\/style");

    // No script can run in the exported file, whatever the document contains.
    const csp = "default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src data:";
    return `<!DOCTYPE html>
<html lang="ko" data-theme="light" data-skin="modern">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${escapeHtml(title)}</title>
<style>${css}</style>
</head>
<body>${body}</body>
</html>
`;
  });

// --- Word ----------------------------------------------------------------------

interface Picture {
  type: "png" | "jpg" | "gif" | "bmp";
  data: Uint8Array;
  width: number;
  height: number;
}

const MAX_PICTURE_WIDTH = 600; // pixels, the text width of an A4 page

/** Word cannot show webp, and svg only in newer versions, so those are drawn into a png. */
const toPicture = async (dataUrl: string): Promise<Picture> => {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  const naturalWidth = image.naturalWidth || 300;
  const naturalHeight = image.naturalHeight || 150;
  const scale = Math.min(1, MAX_PICTURE_WIDTH / naturalWidth);
  const size = { width: Math.round(naturalWidth * scale), height: Math.round(naturalHeight * scale) };

  const type = /^data:image\/(png|jpeg|gif|bmp)[;,]/.exec(dataUrl)?.[1];
  if (type && dataUrl.includes(";base64,")) {
    return { type: (type === "jpeg" ? "jpg" : type) as Picture["type"], data: fromDataUrl(dataUrl), ...size };
  }
  const canvas = document.createElement("canvas");
  canvas.width = size.width * 2; // twice the size, so it stays sharp in print
  canvas.height = size.height * 2;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("canvas is not available");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { type: "png", data: fromDataUrl(canvas.toDataURL("image/png")), ...size };
};

const svgDataUrl = (svg: Element): string => {
  const copy = svg.cloneNode(true) as Element;
  const box = svg.getBoundingClientRect();
  copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  if (box.width && box.height) {
    copy.setAttribute("width", String(box.width));
    copy.setAttribute("height", String(box.height));
  }
  const xml = new XMLSerializer().serializeToString(copy);
  return `data:image/svg+xml;base64,${toBase64(new TextEncoder().encode(xml))}`;
};

const collectPictures = async (root: HTMLElement): Promise<Map<Element, Picture>> => {
  const pictures = new Map<Element, Picture>();
  for (const el of Array.from(root.querySelectorAll("img, svg"))) {
    if (el.closest(".katex") || el.parentElement?.closest("svg")) continue;
    try {
      const url = el.tagName.toLowerCase() === "svg" ? svgDataUrl(el) : await localImage(el.getAttribute("src") || "");
      if (url) pictures.set(el, await toPicture(url));
    } catch (e) {
      console.warn("Image not exported:", e);
    }
  }
  return pictures;
};

const BLOCKS = new Set(
  "address article aside blockquote details div dl dd dt fieldset figure figcaption footer h1 h2 h3 h4 h5 h6 header hr li main ol p pre section summary table ul".split(" ")
);
const isBlock = (node: Node): boolean =>
  node instanceof Element &&
  (BLOCKS.has(node.tagName.toLowerCase()) || Array.from(node.children).some((c) => !c.closest(".katex, svg") && isBlock(c)));

const MAX_LIST_LEVEL = 8;

type Block = WordParagraph | WordTable;

interface Context {
  /** Set inside a list item. The first paragraph gets the marker, later ones only the indent. */
  list?: { reference: string; level: number; marked: boolean };
  quote: number;
  bold?: boolean;
}

export const buildDocx = (content: string, path: string, name: string): Promise<Uint8Array> =>
  withRendered(content, path, async (root) => {
    const docx = await import("docx");
    const { AlignmentType, BorderStyle, LevelFormat, Paragraph, ShadingType, TextRun } = docx;
    const pictures = await collectPictures(root);
    const numbering: { reference: string; levels: any[] }[] = [];

    const indentAt = (level: number) => ({ left: 480 * (level + 1), hanging: 360 });
    const newList = (ordered: boolean, start: number): string => {
      const reference = `list-${numbering.length}`;
      numbering.push({
        reference,
        levels: Array.from({ length: MAX_LIST_LEVEL + 1 }, (_, level) => ({
          level,
          start,
          format: ordered ? LevelFormat.DECIMAL : LevelFormat.BULLET,
          text: ordered ? `%${level + 1}.` : ["•", "◦", "▪"][level % 3],
          alignment: AlignmentType.LEFT,
          style: { paragraph: { indent: indentAt(level) } },
        })),
      });
      return reference;
    };

    const inline = (node: Node, style: IRunOptions, pre = false): ParagraphChild[] => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent || "";
        if (!pre) {
          const collapsed = text.replace(/[ \t\r\n]+/g, " ");
          return collapsed ? [new TextRun({ ...style, text: collapsed })] : [];
        }
        return text.split("\n").map((line, i) => new TextRun({ ...style, text: line, break: i ? 1 : 0 }));
      }
      if (!(node instanceof Element)) return [];

      const tag = node.tagName.toLowerCase();
      const children = (extra: IRunOptions = {}) =>
        Array.from(node.childNodes).flatMap((c) => inline(c, { ...style, ...extra }, pre));
      const picture = pictures.get(node);
      if (picture) {
        const { type, data, width, height } = picture;
        return [new docx.ImageRun({ type, data, transformation: { width, height } })];
      }
      if (node.classList.contains("katex-error") || node.classList.contains("katex")) {
        const tex = node.closest("[data-tex]")?.getAttribute("data-tex") || node.textContent || "";
        return [new TextRun({ ...style, text: tex, font: "Cambria Math" })];
      }
      switch (tag) {
        case "br":
          return [new TextRun({ ...style, break: 1 })];
        case "strong":
        case "b":
          return children({ bold: true });
        case "em":
        case "i":
          return children({ italics: true });
        case "s":
        case "del":
          return children({ strike: true });
        case "u":
        case "ins":
          return children({ underline: {} });
        case "sup":
          return children({ superScript: true });
        case "sub":
          return children({ subScript: true });
        case "code":
          return children({ font: "Consolas", ...(pre ? {} : { shading: { type: ShadingType.CLEAR, fill: "F0F1F3" } }) });
        case "img":
          return [new TextRun({ ...style, text: `[${node.getAttribute("alt") || "이미지"}]` })];
        case "input":
          return [new TextRun({ ...style, text: node.hasAttribute("checked") ? "☑ " : "☐ " })];
        case "a": {
          if (node.classList.contains("footnote-backref")) return [];
          const href = node.getAttribute("href") || "";
          // Links inside the vault lead nowhere from a Word file, so only web links are kept.
          if (!/^(https?|mailto|tel):/i.test(href)) return children();
          return [new docx.ExternalHyperlink({ link: href, children: children({ style: "Hyperlink" }) })];
        }
        case "svg":
        case "style":
        case "script":
          return [];
        default:
          return children();
      }
    };

    /** Paragraph settings for where in the document we are (list item, quote). */
    const place = (context: Context) => {
      const { list, quote } = context;
      const options: Record<string, unknown> = {};
      if (list && !list.marked) {
        options.numbering = { reference: list.reference, level: list.level };
        list.marked = true;
      } else if (list || quote) {
        options.indent = { left: (list ? indentAt(list.level).left : 0) + quote * 360 };
      }
      if (quote) {
        options.border = { left: { style: BorderStyle.SINGLE, size: 18, space: 10, color: "C8CDD3" } };
      }
      return options;
    };

    const table = (el: Element, context: Context): Block => {
      const line = { style: BorderStyle.SINGLE, size: 4, color: "C8CDD3" };
      return new docx.Table({
        width: { size: 100, type: docx.WidthType.PERCENTAGE },
        rows: Array.from(el.querySelectorAll("tr")).map(
          (row) =>
            new docx.TableRow({
              tableHeader: row.parentElement?.tagName === "THEAD",
              children: Array.from(row.children).map((cell) => {
                const header = cell.tagName === "TH";
                const align = (cell as HTMLElement).style?.textAlign;
                const contents = blocks(cell, { quote: 0, bold: header || context.bold }, align);
                return new docx.TableCell({
                  borders: { top: line, bottom: line, left: line, right: line },
                  margins: { top: 60, bottom: 60, left: 100, right: 100 },
                  shading: header ? { type: ShadingType.CLEAR, fill: "F0F1F3" } : undefined,
                  columnSpan: Number(cell.getAttribute("colspan")) || 1,
                  rowSpan: Number(cell.getAttribute("rowspan")) || 1,
                  children: contents.length ? contents : [new Paragraph({})],
                });
              }),
            })
        ),
      });
    };

    const blocks = (parent: Element, context: Context, align?: string): Block[] => {
      const out: Block[] = [];
      const base: IRunOptions = context.bold ? { bold: true } : {};
      const alignment =
        align === "center" ? AlignmentType.CENTER : align === "right" ? AlignmentType.RIGHT : undefined;
      let pending: Node[] = [];
      const flush = () => {
        const nodes = pending;
        pending = [];
        const hasContent = nodes.some((n) => n.textContent?.trim() || (n instanceof Element && (n.matches("img, input, svg") || n.querySelector("img, input, svg"))));
        if (!hasContent) return;
        out.push(new Paragraph({ ...place(context), alignment, spacing: { after: context.list ? 60 : 160 }, children: nodes.flatMap((n) => inline(n, base)) }));
      };

      for (const node of Array.from(parent.childNodes)) {
        if (!isBlock(node)) {
          pending.push(node);
          continue;
        }
        flush();
        const el = node as Element;
        const tag = el.tagName.toLowerCase();
        if (/^h[1-6]$/.test(tag)) {
          const heading = [
            docx.HeadingLevel.HEADING_1,
            docx.HeadingLevel.HEADING_2,
            docx.HeadingLevel.HEADING_3,
            docx.HeadingLevel.HEADING_4,
            docx.HeadingLevel.HEADING_5,
            docx.HeadingLevel.HEADING_6,
          ][Number(tag[1]) - 1];
          out.push(new Paragraph({ ...place(context), heading, spacing: { before: 280, after: 120 }, children: Array.from(el.childNodes).flatMap((n) => inline(n, {})) }));
        } else if (tag === "p" && !Array.from(el.children).some(isBlock)) {
          pending = Array.from(el.childNodes);
          flush();
        } else if (tag === "ul" || tag === "ol") {
          const level = Math.min(MAX_LIST_LEVEL, context.list ? context.list.level + 1 : 0);
          const reference = newList(tag === "ol", Number(el.getAttribute("start")) || 1);
          for (const item of Array.from(el.children)) {
            out.push(...blocks(item, { ...context, list: { reference, level, marked: false } }));
          }
        } else if (tag === "pre") {
          const code = (el.textContent || "").replace(/\n$/, "");
          const text = document.createTextNode(code);
          out.push(new Paragraph({ ...place(context), spacing: { after: 160 }, shading: { type: ShadingType.CLEAR, fill: "F6F8FA" }, children: inline(text, { font: "Consolas", size: 19 }, true) }));
        } else if (tag === "table") {
          out.push(table(el, context), new Paragraph({ spacing: { after: 80 } }));
        } else if (tag === "hr") {
          out.push(new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, space: 1, color: "C8CDD3" } } }));
        } else {
          const quoted = tag === "blockquote" || el.classList.contains("callout");
          out.push(...blocks(el, quoted ? { ...context, quote: context.quote + 1 } : context, align));
        }
      }
      flush();
      return out;
    };

    const children = blocks(root, { quote: 0 });
    const file = new docx.Document({
      title: root.querySelector("h1")?.textContent?.trim() || name,
      numbering: { config: numbering },
      styles: {
        default: {
          document: {
            run: { size: 21, font: { ascii: "Malgun Gothic", hAnsi: "Malgun Gothic", eastAsia: "Malgun Gothic" } },
            paragraph: { spacing: { line: 300 } },
          },
        },
      },
      sections: [{ children }],
    });
    return new Uint8Array(await docx.Packer.toArrayBuffer(file));
  });
