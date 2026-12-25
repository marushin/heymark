import { convertFileSrc } from "@tauri-apps/api/core";
import markdownit from "markdown-it";
import footnote from "markdown-it-footnote";
import DOMPurify from "dompurify";
import { load as loadYaml } from "js-yaml";
import { bundledLanguages, createHighlighter, type Highlighter } from "shiki";
import { safeDecode } from "./pathUtils";
import { dirOf, joinPath } from "./links";

const md = markdownit({
  html: true,
  linkify: true,
  typographer: true,
});
md.use(footnote);

// Custom renderer rule for images to handle local paths
md.renderer.rules.image = (tokens, idx, _options, env, _self) => {
  const token = tokens[idx];
  const srcIndex = token.attrIndex('src');
  let src = srcIndex >= 0 ? token.attrs![srcIndex][1] : '';
  const altText = token.content || '';
  const titleIndex = token.attrIndex('title');
  const title = titleIndex >= 0 ? token.attrs![titleIndex][1] : '';

  const activePath = env?.activePath;

  // A relative local path: resolve it from the document's folder.
  if (activePath && src && !/^(?:https?:|data:|asset:|blob:)/i.test(src)) {
    // markdown-it already percent-encodes the destination; convertFileSrc encodes again,
    // so decode first or non-ASCII/space paths are double-encoded (F-11).
    src = convertFileSrc(joinPath(dirOf(activePath), safeDecode(src)).replace(/\\/g, "/"));
  }

  // Build the <img> tag directly (all attribute values escaped)
  const escape = md.utils.escapeHtml;
  let imgHtml = `<img src="${escape(src)}" alt="${escape(altText)}"`;
  if (title) {
    imgHtml += ` title="${escape(title)}"`;
  }
  imgHtml += ' />';
  return imgHtml;
};

// [[wikilink]] as an inline rule, so it is never applied inside code spans or fences (F-17).
md.inline.ruler.before("link", "wikilink", (state, silent) => {
  const { src, pos } = state;
  if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return false;
  const end = src.indexOf("]]", pos + 2);
  if (end < 0) return false;
  // [[target#heading|shown text]]
  const inner = src.slice(pos + 2, end);
  const bar = inner.indexOf("|");
  const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
  const label = bar < 0 ? target : inner.slice(bar + 1).trim() || target;
  if (!target || inner.includes("\n")) return false;
  if (!silent) {
    const open = state.push("link_open", "a", 1);
    open.attrSet("href", target);
    open.attrSet("class", "wikilink");
    open.attrSet("data-wikilink", "true");
    open.attrSet("data-path", target);
    state.push("text", "", 0).content = label;
    state.push("link_close", "a", -1);
  }
  state.pos = end + 2;
  return true;
});

// --- Headings ---

/** GitHub-style anchor for a heading. Letters of every script are kept. */
export const slugify = (text: string): string =>
  text.normalize("NFC").trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

export interface Heading {
  level: number;
  text: string;
  slug: string;
  /** 0-based line in the whole file. */
  line: number;
}

interface RenderEnv {
  activePath?: string | null;
  /** Lines before the text given to markdown-it (front matter). */
  lineOffset?: number;
  headings?: Heading[];
}

// Runs last, so it sees the text the reader sees. The viewer and the outline both use these slugs.
md.core.ruler.push("heading_slugs", (state) => {
  const env = state.env as RenderEnv;
  const headings: Heading[] = (env.headings = []);
  const used = new Set<string>();
  state.tokens.forEach((token, i) => {
    if (token.type !== "heading_open") return;
    const text = (state.tokens[i + 1].children ?? [])
      .map((t) => (t.type === "softbreak" || t.type === "hardbreak" ? " " : t.type === "html_inline" ? "" : t.content))
      .join("")
      .trim();
    const base = slugify(text) || "section";
    let slug = base;
    for (let n = 1; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    token.attrSet("data-slug", slug);
    headings.push({ level: Number(token.tag.slice(1)), text, slug, line: (token.map?.[0] ?? 0) + (env.lineOffset ?? 0) });
  });
});

// --- Task lists: `- [ ] text` ---

md.core.ruler.after("inline", "task_lists", (state) => {
  const { tokens } = state;
  for (let i = 0; i + 2 < tokens.length; i++) {
    const inline = tokens[i + 2];
    const first = inline.children?.[0];
    if (tokens[i].type !== "list_item_open" || tokens[i + 1].type !== "paragraph_open" || first?.type !== "text") continue;
    const mark = /^\[([ xX])\][ \t]+/.exec(first.content);
    if (!mark) continue;
    first.content = first.content.slice(mark[0].length);
    const box = new state.Token("html_inline", "", 0);
    const line = (inline.map?.[0] ?? 0) + ((state.env as RenderEnv).lineOffset ?? 0);
    box.content = `<input type="checkbox" class="task-checkbox" data-line="${line}"${mark[1] === " " ? "" : " checked"}>`;
    inline.children!.unshift(box);
    tokens[i].attrJoin("class", "task-list-item");
  }
});

// --- Callouts: `> [!NOTE] optional title` ---

const CALLOUT_TITLES: Record<string, string> = {
  note: "참고",
  info: "정보",
  tip: "팁",
  important: "중요",
  warning: "주의",
  caution: "경고",
};

md.core.ruler.after("block", "callouts", (state) => {
  const { tokens } = state;
  for (let i = 0; i + 2 < tokens.length; i++) {
    const inline = tokens[i + 2];
    if (tokens[i].type !== "blockquote_open" || tokens[i + 1].type !== "paragraph_open") continue;
    const [firstLine, ...rest] = inline.content.split("\n");
    const match = /^\[!([\p{L}\w-]+)\][+-]?[ \t]*(.*)$/u.exec(firstLine);
    if (!match) continue;

    const type = match[1].toLowerCase();
    const close = tokens.findIndex((t, j) => j > i && t.type === "blockquote_close" && t.level === tokens[i].level);
    tokens[i].tag = "div";
    tokens[i].attrSet("class", `callout callout-${type}`);
    if (close > 0) tokens[close].tag = "div";

    const open = new state.Token("paragraph_open", "p", 1);
    open.block = true;
    open.attrSet("class", "callout-title");
    const title = new state.Token("inline", "", 0);
    title.content = match[2] || CALLOUT_TITLES[type] || match[1];
    title.map = inline.map;
    title.children = [];
    const end = new state.Token("paragraph_close", "p", -1);
    end.block = true;

    inline.content = rest.join("\n");
    // Drop the paragraph if the title was all it had.
    tokens.splice(i + 1, inline.content.trim() ? 0 : 3, open, title, end);
  }
});

// --- Math: `$inline$` and `$$block$$` ---

let katex: typeof import("katex").default | null = null;

const renderMath = (tex: string, displayMode: boolean): string => {
  if (!katex) return md.utils.escapeHtml(tex);
  // `trust` stays off: a document cannot add links or HTML through a formula.
  const html = katex.renderToString(tex, { displayMode, output: "html", throwOnError: false });
  // The source is kept for the Word export, which cannot use KaTeX's layout.
  const source = `data-tex="${md.utils.escapeHtml(tex)}"`;
  return displayMode ? `<div class="math-block" ${source}>${html}</div>` : `<span ${source}>${html}</span>`;
};

md.inline.ruler.after("escape", "math_inline", (state, silent) => {
  const { src, pos, posMax } = state;
  if (src[pos] !== "$") return false;
  const fence = src[pos + 1] === "$" ? "$$" : "$";
  const start = pos + fence.length;
  if (start >= posMax || (fence === "$" && /\s/.test(src[start]))) return false;
  let end = start;
  while ((end = src.indexOf(fence, end)) >= 0 && src[end - 1] === "\\") end += 1;
  if (end <= start || end >= posMax) return false;
  // "$5 and $10" is money: the closing sign follows a space or is followed by a digit.
  if (fence === "$" && (/\s/.test(src[end - 1]) || /\d/.test(src[end + 1] ?? ""))) return false;
  // "costs $10, see `$HOME`": the closing sign is inside inline code.
  if (fence === "$" && src.slice(start, end).includes("`")) return false;
  if (!silent) {
    const token = state.push("math_inline", "math", 0);
    token.content = src.slice(start, end);
    token.meta = { display: fence === "$$" };
  }
  state.pos = end + fence.length;
  return true;
});
md.renderer.rules.math_inline = (tokens, idx) => {
  const { content, meta } = tokens[idx];
  // A <div> is not allowed inside a paragraph, so `$$x$$` within text only gets the larger style.
  return meta.display && katex
    ? `<span data-tex="${md.utils.escapeHtml(content)}">${katex.renderToString(content, { displayMode: true, output: "html", throwOnError: false })}</span>`
    : renderMath(content, false);
};

md.block.ruler.after("blockquote", "math_block", (state, startLine, endLine, silent) => {
  const lineAt = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
  const first = lineAt(startLine).trim();
  if (state.sCount[startLine] - state.blkIndent >= 4 || !first.startsWith("$$")) return false;

  const body: string[] = [];
  let next = startLine + 1;
  let closed = false;
  if (first.length > 4 && first.endsWith("$$")) {
    body.push(first.slice(2, -2));
    closed = true;
  } else if (first.slice(2).includes("$$")) {
    return false; // "$$x$$ text" is inline
  } else {
    body.push(first.slice(2));
    for (; next < endLine && !closed; next++) {
      if (state.sCount[next] < state.blkIndent) break;
      const line = lineAt(next).trimEnd();
      closed = line.endsWith("$$");
      body.push(closed ? line.slice(0, -2) : line);
    }
  }
  if (!closed) return false;
  if (silent) return true;
  const token = state.push("math_block", "math", 0);
  token.block = true;
  token.content = body.join("\n").trim();
  token.map = [startLine, next];
  state.line = next;
  return true;
}, { alt: ["paragraph", "reference", "blockquote", "list"] });
md.renderer.rules.math_block = (tokens, idx) => `${renderMath(tokens[idx].content, true)}\n`;

// --- Mermaid: drawn after the HTML is on screen, see hydrateMermaid ---

const renderFence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens, idx, options, env, self) =>
  tokens[idx].info.trim().split(/\s+/)[0].toLowerCase() === "mermaid"
    ? `<div class="mermaid-diagram"><pre><code>${md.utils.escapeHtml(tokens[idx].content)}</code></pre></div>\n`
    : renderFence(tokens, idx, options, env, self);

const mermaidSources = new WeakMap<Element, string>();
let mermaidId = 0;

/** Draw the diagrams in `root`. Loads Mermaid only if there are any. */
export const hydrateMermaid = async (root: HTMLElement, theme: 'light' | 'dark'): Promise<void> => {
  const pending = [...root.querySelectorAll<HTMLElement>(".mermaid-diagram")].filter((el) => el.dataset.theme !== theme);
  if (pending.length === 0) return;
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: theme === "dark" ? "dark" : "default",
    // Labels are measured with this font, so it has to be the one the page shows them in.
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-family").trim() || "sans-serif",
  });
  for (const el of pending) {
    const source = mermaidSources.get(el) ?? el.textContent ?? "";
    mermaidSources.set(el, source);
    el.dataset.theme = theme;
    try {
      const { svg } = await mermaid.render(`mermaid-${++mermaidId}`, source);
      el.innerHTML = purifier.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const escape = md.utils.escapeHtml;
      el.innerHTML =
        `<p class="mermaid-error">다이어그램을 그릴 수 없습니다.</p><pre class="mermaid-error-detail">${escape(message)}</pre>` +
        `<pre><code>${escape(source)}</code></pre>`;
    }
  }
};

// --- Front matter ---

export interface FrontMatter {
  /** The block including its `---` lines, or "" if there is none. */
  raw: string;
  body: string;
  /** Parsed fields, or null if the block is not valid YAML. */
  fields: Record<string, unknown> | null;
}

/** Split off YAML front matter. A leading `---` that is only a divider stays in the body. */
export const splitFrontMatter = (content: string): FrontMatter => {
  const none = { raw: "", body: content, fields: null };
  const match = /^---[ \t]*\n([\s\S]*?)(?:^|\n)(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(content);
  if (!match || !/^\s*["']?[\p{L}\w][^\n]*:(?:\s|$)/mu.test(match[1])) return none;
  const block = { raw: match[0], body: content.slice(match[0].length) };
  try {
    const parsed = loadYaml(match[1]);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return none;
    return { ...block, fields: parsed as Record<string, unknown> };
  } catch {
    return { ...block, fields: null };
  }
};

const fieldText = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().replace(/T00:00:00\.000Z$/, "");
  if (Array.isArray(value)) return value.map(fieldText).join(", ");
  return typeof value === "object" ? JSON.stringify(value) : String(value);
};

const renderFrontMatter = ({ raw, fields }: FrontMatter): string => {
  const escape = md.utils.escapeHtml;
  if (!raw) return "";
  if (!fields) return `<pre class="frontmatter-raw"><code>${escape(raw.trimEnd())}</code></pre>\n`;
  const rows = Object.entries(fields).map(
    ([key, value]) => `<tr><th>${escape(key)}</th><td>${escape(fieldText(value))}</td></tr>`
  );
  return `<table class="frontmatter"><tbody>${rows.join("")}</tbody></table>\n`;
};

export const extractHeadings = (content: string): Heading[] => {
  const { raw, body } = splitFrontMatter(content);
  const env: RenderEnv = { lineOffset: raw.split("\n").length - 1 };
  md.parse(body, env);
  return env.headings ?? [];
};

/** Plain text exactly as written, with web addresses clickable. */
export const renderPlainText = (text: string): string => {
  const escape = md.utils.escapeHtml;
  let html = "";
  let last = 0;
  for (const link of md.linkify.match(text) ?? []) {
    html += escape(text.slice(last, link.index)) + `<a href="${escape(link.url)}">${escape(link.text)}</a>`;
    last = link.lastIndex;
  }
  return purifier.sanitize(`<pre class="plain-text">${html}${escape(text.slice(last))}</pre>`, SANITIZE);
};

// --- Code highlighting ---

let highlighter: Highlighter | null = null;
let highlighterPromise: Promise<Highlighter | null> | null = null;
// Once initialization has failed (e.g. WebAssembly blocked), do not retry on every render.
let highlighterFailed = false;

// Essential languages and themes to load initially
const CORE_LANGS = ["markdown", "json", "javascript", "typescript"];
const THEMES = ["github-dark", "github-light", "nord"];

const getOrInitHighlighter = async (): Promise<Highlighter | null> => {
  if (highlighter) return highlighter;
  if (highlighterFailed) return null;
  if (highlighterPromise) return highlighterPromise;

  highlighterPromise = createHighlighter({
    themes: THEMES,
    langs: CORE_LANGS,
  }).then(h => {
    highlighter = h;
    return h;
  }).catch(err => {
    console.error("Shiki initialization failed:", err);
    highlighterFailed = true;
    highlighterPromise = null;
    return null;
  });

  return highlighterPromise;
};

// Current theme and skin state
let currentTheme: 'light' | 'dark' = 'dark';
let currentSkin: string = 'modern';

// Custom highlighting logic using Shiki. Languages are loaded up front in renderMarkdown.
md.options.highlight = (code, lang) => {
  if (!highlighter || !lang) return "";

  // Normalize language name to lowercase (e.g., BibTeX -> bibtex)
  const normalizedLang = lang.toLowerCase();

  // Performance Guard: if code block is massive, don't highlight with Shiki
  if (code.length > 50000) {
    return "";
  }

  if (!highlighter.getLoadedLanguages().includes(normalizedLang)) {
    return "";
  }

  try {
    let shikiTheme = currentTheme === 'light' ? 'github-light' : 'github-dark';
    if (currentSkin === 'norton') shikiTheme = 'nord';

    return highlighter.codeToHtml(code, {
      lang: normalizedLang,
      theme: shikiTheme
    });
  } catch (e) {
    // Fall back to unstyled code instead of crashing the whole viewer
    return "";
  }
};

/** Languages named on code fences in the document (lowercased, de-duplicated). */
const extractFenceLangs = (content: string): string[] => {
  const langs = new Set<string>();
  const re = /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*([^\s`]+)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    langs.add(m[1].toLowerCase());
  }
  return [...langs];
};

// Sanitizer settings (F-10). `asset:` must stay allowed or images vanish on macOS.
const URI_RE = /^(?:(?:https?|mailto|tel|asset):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;
const SANITIZE = {
  FORBID_TAGS: ["style", "meta", "base", "link", "iframe", "object", "embed", "form"],
  ALLOWED_URI_REGEXP: URI_RE,
};

// Our own instance, so the hook does not affect other users of DOMPurify (the WYSIWYG editor).
const purifier = DOMPurify(window);
// DOMPurify drops ids such as "title" or "links" that could shadow a property of `document`.
// A heading cannot do that, so its anchor id is added after the check.
purifier.addHook("afterSanitizeAttributes", (node) => {
  const slug = /^H[1-6]$/.test(node.tagName) ? node.getAttribute("data-slug") : null;
  if (slug) node.id = slug;
});

export const renderMarkdown = async (
  content: string,
  theme: 'light' | 'dark' = 'dark',
  skin: string = 'modern',
  activePath?: string | null
): Promise<string> => {
  const front = splitFrontMatter(content);
  if (!katex && content.includes("$")) {
    katex = await import("katex").then((m) => m.default).catch(() => null);
  }

  let h: Highlighter | null = null;
  try {
    h = await getOrInitHighlighter();
  } catch (err) {
    console.error("Highlighter init failed in render:", err);
  }

  // Load fence languages before rendering so first-time languages are highlighted (F-27).
  if (h) {
    const loaded = h.getLoadedLanguages();
    // Fence names are free text (`env`, typos, ...). loadLanguage throws synchronously on an
    // unknown name, so filter first and wrap the call: one bad fence must not fail the render.
    const missing = extractFenceLangs(content).filter(
      l => !loaded.includes(l) && Object.prototype.hasOwnProperty.call(bundledLanguages, l)
    );
    if (missing.length > 0) {
      await Promise.allSettled(
        missing.map(l => Promise.resolve().then(() => h!.loadLanguage(l as any)))
      );
    }
  }

  // Set right before the synchronous render: another render (an export) may have run meanwhile.
  currentTheme = theme;
  currentSkin = skin;
  const env: RenderEnv = { activePath, lineOffset: front.raw.split("\n").length - 1 };
  return purifier.sanitize(renderFrontMatter(front) + md.render(front.body, env), SANITIZE);
};
