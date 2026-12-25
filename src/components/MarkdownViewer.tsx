import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-shell";
import { useShallow } from "zustand/react/shallow";
import "katex/dist/katex.min.css";
import "../styles/viewer.css";
import { registerView, type FindAdapter } from "../lib/editorBridge";
import { flattenFiles, resolveLink, samePath, type LinkKind } from "../lib/links";
import { hydrateMermaid, renderMarkdown, renderPlainText, slugify } from "../lib/markdown";
import { safeDecode } from "../lib/pathUtils";
import { useVaultStore } from "../store/useVaultStore";

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A code block whose fence is longer than any run of backticks inside it. */
const fenced = (lang: string, code: string): string => {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${code}\n${fence}`;
};

const LARGE_JSON = 500_000;

const renderDocument = async (path: string, content: string, theme: 'light' | 'dark', skin: string): Promise<string> => {
  const extension = /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase();
  if (extension === "txt") return renderPlainText(content);
  if (extension === "svg") {
    // As an image, an SVG cannot run scripts or load anything.
    const name = escapeHtml(path.split(/[\\/]/).pop() ?? "");
    return `<img class="svg-document" alt="${name}" src="data:image/svg+xml;charset=utf-8,${escapeHtml(encodeURIComponent(content))}" />`;
  }
  if (extension === "json") {
    if (content.length > LARGE_JSON) {
      return '<div class="large-file-warning">File too large for syntax highlighting. Showing raw text.</div>' +
        `<pre>${escapeHtml(content.slice(0, 50_000))}...</pre>`;
    }
    let formatted = content;
    try {
      formatted = JSON.stringify(JSON.parse(content), null, 2);
    } catch { /* not valid JSON: show it as it is */ }
    return renderMarkdown(fenced("json", formatted), theme, skin, path);
  }
  return renderMarkdown(content, theme, skin, path);
};

// --- Find: marks matches with the CSS Custom Highlight API, so the document's DOM stays as it is ---

const HIGHLIGHT = "heymark-find";
const HIGHLIGHT_CURRENT = "heymark-find-current";
const BLOCKS = "p,li,h1,h2,h3,h4,h5,h6,td,th,pre,blockquote,div,dt,dd,section,figcaption,summary";

const setHighlight = (name: string, ranges: Range[]) => {
  // Missing in jsdom and in WebViews older than 105; finding still scrolls to matches there.
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  if (ranges.length > 0) CSS.highlights.set(name, new Highlight(...ranges));
  else CSS.highlights.delete(name);
};

const findRanges = (root: HTMLElement, query: string, caseSensitive: boolean): Range[] => {
  if (!query) return [];
  // One string for the whole document, so a match can span <b> or code colors but not two paragraphs.
  const nodes: { node: Text; start: number }[] = [];
  let text = "";
  let block: Element | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement;
    if (!parent || parent.closest(".katex, .mermaid-diagram")) continue;
    const owner = parent.closest(BLOCKS);
    if (owner !== block) text += "\0";
    block = owner;
    nodes.push({ node, start: text.length });
    text += node.data;
  }

  const ranges: Range[] = [];
  let from = 0;
  const locate = (offset: number, isEnd: boolean) => {
    // An end offset belongs to the node it closes, a start offset to the node it opens.
    while (from + 1 < nodes.length && (isEnd ? nodes[from + 1].start < offset : nodes[from + 1].start <= offset)) from++;
    return { node: nodes[from].node, offset: Math.min(offset - nodes[from].start, nodes[from].node.length) };
  };
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"), caseSensitive ? "gu" : "giu");
  for (const match of text.matchAll(pattern)) {
    const range = document.createRange();
    const start = locate(match.index, false);
    range.setStart(start.node, start.offset);
    const end = locate(match.index + match[0].length, true);
    range.setEnd(end.node, end.offset);
    ranges.push(range);
  }
  return ranges;
};

// Scroll position per document, kept while the viewer is replaced by an editor.
const scrollPositions = new Map<string, number>();

export const MarkdownViewer: React.FC = () => {
  const { fileContent, loadError, skin, theme, viewerSettings, pendingTarget } = useVaultStore(
    useShallow((s) => ({
      fileContent: s.fileContent,
      loadError: s.loadError,
      skin: s.skin,
      theme: s.theme,
      viewerSettings: s.viewerSettings,
      pendingTarget: s.pendingTarget,
    }))
  );
  const activePath = useVaultStore((s) => (s.activeTabIndex >= 0 ? s.tabs[s.activeTabIndex] ?? null : null));
  // Between switching tabs and reading the file, the content on hand is not this document's.
  const isLoaded = useVaultStore((s) => s.docMeta !== null);

  const [rendered, setRendered] = useState<{ path: string; html: string } | null>(null);
  const isCurrent = rendered !== null && rendered.path === activePath;
  const rootRef = useRef<HTMLDivElement>(null);
  /** Repeats the last programmatic scroll while images load, until the user scrolls. */
  const pinRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!activePath || !isLoaded || loadError) return;
    let cancelled = false;
    renderDocument(activePath, fileContent, theme, skin)
      .catch((error) => {
        console.error("Rendering error:", error);
        return `<div class="render-error"><h3>Render Error</h3><p>${escapeHtml(String(error))}</p></div>`;
      })
      .then((html) => {
        if (!cancelled) setRendered({ path: activePath, html });
      });
    return () => {
      cancelled = true;
    };
  }, [activePath, isLoaded, loadError, fileContent, theme, skin]);

  const scroller = () => rootRef.current?.closest<HTMLElement>(".viewer-content") ?? null;

  const pin = useCallback((scroll: () => void) => {
    pinRef.current = scroll;
    scroll();
  }, []);

  const scrollToElement = useCallback((element: Element | null | undefined): boolean => {
    if (!element) return false;
    element.closest("details")?.setAttribute("open", "");
    pin(() => element.scrollIntoView?.({ block: "start" }));
    return true;
  }, [pin]);

  const scrollToAnchor = useCallback((anchor: string): boolean => {
    const root = rootRef.current;
    if (!root) return false;
    const headings = [...root.querySelectorAll("[data-slug]")];
    const bySlug = (slug: string) => headings.find((h) => h.getAttribute("data-slug") === slug);
    // [[note#Some heading]] names the text, a markdown link the slug.
    return scrollToElement(
      bySlug(anchor) ?? bySlug(slugify(anchor)) ?? [...root.querySelectorAll("[id]")].find((e) => e.id === anchor)
    );
  }, [scrollToElement]);

  // Put the reader back where they were in this document, and remember where they go next.
  useLayoutEffect(() => {
    const element = scroller();
    if (!isCurrent || !activePath || !element) return;
    pin(() => {
      element.scrollTop = scrollPositions.get(activePath) ?? 0;
    });
    const onScroll = () => scrollPositions.set(activePath, element.scrollTop);
    const onUserScroll = () => {
      pinRef.current = null;
    };
    const onImageLoad = () => pinRef.current?.();
    const userEvents = ["wheel", "pointerdown", "keydown"] as const;
    element.addEventListener("scroll", onScroll);
    element.addEventListener("load", onImageLoad, true);
    userEvents.forEach((e) => window.addEventListener(e, onUserScroll, { capture: true, passive: true }));
    return () => {
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("load", onImageLoad, true);
      userEvents.forEach((e) => window.removeEventListener(e, onUserScroll, true));
    };
  }, [isCurrent, activePath, rendered, pin]);

  useEffect(() => {
    if (isCurrent && rootRef.current) {
      hydrateMermaid(rootRef.current, theme).then(() => pinRef.current?.(), (e) => console.error("Mermaid failed:", e));
    }
  }, [isCurrent, rendered, theme]);

  // Registered again after every render, so an open find bar searches the new content.
  useEffect(() => {
    const root = rootRef.current;
    if (!isCurrent || !root) return;
    let ranges: Range[] = [];
    const find: FindAdapter = {
      search: (query, caseSensitive) => {
        ranges = findRanges(root, query, caseSensitive);
        setHighlight(HIGHLIGHT, ranges);
        setHighlight(HIGHLIGHT_CURRENT, []);
        return ranges.length;
      },
      goTo: (index) => {
        const range = ranges[index];
        if (!range) return;
        setHighlight(HIGHLIGHT_CURRENT, [range]);
        const parent = range.startContainer.parentElement;
        parent?.closest("details")?.setAttribute("open", "");
        pin(() => {
          // "nearest" also scrolls sideways inside a wide code block.
          parent?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          const element = scroller();
          const box = range.getBoundingClientRect?.();
          if (!element || !box) return;
          const view = element.getBoundingClientRect();
          if (box.top < view.top + 60 || box.bottom > view.bottom - 60) {
            element.scrollTop += box.top - view.top - view.height / 2;
          }
        });
      },
      clear: () => {
        ranges = [];
        setHighlight(HIGHLIGHT, []);
        setHighlight(HIGHLIGHT_CURRENT, []);
      },
    };
    const unregister = registerView({
      find,
      goToHeading: (index) => scrollToElement(root.querySelectorAll("[data-slug]")[index]),
    });
    return () => {
      find.clear();
      unregister();
    };
  }, [isCurrent, rendered, pin, scrollToElement]);

  // A link, search result or outline entry asked for a place in this document.
  useEffect(() => {
    if (!pendingTarget || !isCurrent || !activePath || !samePath(pendingTarget.path, activePath)) return;
    const { clearPendingTarget, openFind, showToast } = useVaultStore.getState();
    const { anchor, find } = pendingTarget;
    clearPendingTarget();
    if (find) openFind(find.query, find.occurrence);
    else if (anchor && !scrollToAnchor(anchor)) showToast(`이 문서에 '${anchor}' 제목이 없습니다.`);
  }, [pendingTarget, isCurrent, activePath, rendered, scrollToAnchor]);

  if (!activePath) {
    return (
      <div className="viewer-empty">
        <h3>Select a file to begin</h3>
        <p>Or open a new local folder as a vault.</p>
      </div>
    );
  }

  // The file could not be read (missing, locked, or an unknown encoding). Show why instead of
  // rendering anything that could later be saved over the original (F-02).
  if (loadError) {
    return (
      <div className="viewer-load-error">
        <h3>파일을 읽을 수 없습니다</h3>
        <p>{activePath}</p>
        <p>{loadError}</p>
        <p>삭제되거나 이동된 파일, 동기화 잠금, 지원하지 않는 인코딩이 흔한 원인입니다. 원본 파일은 변경되지 않았습니다.</p>
        <button className="viewer-retry" onClick={() => void useVaultStore.getState().reloadActiveFile()}>
          다시 시도
        </button>
      </div>
    );
  }

  if (!isCurrent) {
    return (
      <div className="viewer-loading">
        <div className="loader"></div>
        <p>Rendering content...</p>
      </div>
    );
  }

  const openLink = async (target: string, kind: LinkKind) => {
    const { vaults, vaultPaths, openAt, showToast } = useVaultStore.getState();
    const files = vaults.flatMap((v) => flattenFiles(v.tree));
    const { path, anchor, candidate } = resolveLink(target, kind, activePath, files, vaultPaths);
    if (path && samePath(path, activePath)) {
      if (anchor && !scrollToAnchor(anchor)) showToast(`이 문서에 '${anchor}' 제목이 없습니다.`);
      return;
    }
    let destination = path;
    if (candidate) {
      // Written as an exact path: a file there wins over one elsewhere that has the same name.
      const info = await invoke<{ exists: boolean; is_dir: boolean }>("path_info", { path: candidate }).catch(() => null);
      if (info?.exists && !info.is_dir) {
        if (!/\.(md|txt|json|svg)$/i.test(candidate)) {
          showToast(`heymark에서 열 수 없는 형식입니다: ${candidate}`);
          return;
        }
        destination = candidate;
      }
    }
    if (destination) await openAt(destination, anchor ? { anchor } : undefined);
    else showToast(`링크 대상을 찾을 수 없습니다: ${safeDecode(target)}`, "error");
  };

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;

    if (target instanceof HTMLInputElement && target.classList.contains("task-checkbox")) {
      // The box changes when the document does, so it never shows a state that was not saved.
      e.preventDefault();
      const line = Number(target.dataset.line);
      if (Number.isInteger(line)) void useVaultStore.getState().toggleTask(line);
      return;
    }

    const link = target.closest("a");
    const href = link?.getAttribute("href");
    if (!link || !href) return;
    e.preventDefault();
    const wikiTarget = link.getAttribute("data-wikilink") === "true" ? link.getAttribute("data-path") : null;
    if (wikiTarget) {
      void openLink(wikiTarget, "wiki");
    } else if (/^(?:https?|mailto|tel):/i.test(href)) {
      open(href).catch((err) => console.error("Failed to open external link:", err));
    } else if (href.startsWith("#")) {
      scrollToAnchor(safeDecode(href.slice(1)));
    } else {
      void openLink(href, "md");
    }
  };

  return (
    <div className="markdown-viewer-wrapper" style={{ position: 'relative', width: '100%', height: '100%' }}>
      <div
        ref={rootRef}
        className="markdown-body"
        onClick={handleClick}
        dangerouslySetInnerHTML={{ __html: rendered.html }}
        style={{
          ['--viewer-letter-spacing' as any]: `${viewerSettings?.letterSpacing ?? 0}em`,
          ['--viewer-line-height' as any]: viewerSettings?.lineHeight ?? 1.6,
          ['--viewer-font-scale' as any]: viewerSettings?.fontScale ?? 1.0,
        }}
      />
    </div>
  );
};
