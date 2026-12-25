import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVaultStore } from "../store/useVaultStore";
import { registerView } from "../lib/editorBridge";
import { extractHeadings } from "../lib/markdown";
import { isMarkdownPath } from "../lib/pathUtils";
import "../styles/editor.css";

/** Pattern for a literal search, shared by both editors so they find the same matches. */
export const literalPattern = (query: string, caseSensitive: boolean): RegExp =>
  new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "g" : "gi");

/**
 * Go where a search result or link pointed, once the editor is ready.
 * (The viewer does the same when the file is not being edited.)
 */
export const usePendingTarget = (ready: boolean, goToHeading: (index: number) => void) => {
  const pendingTarget = useVaultStore((s) => s.pendingTarget);
  const editPath = useVaultStore((s) => s.editPath);
  useEffect(() => {
    if (!ready || !pendingTarget || pendingTarget.path !== editPath) return;
    const { find, anchor } = pendingTarget;
    const store = useVaultStore.getState();
    store.clearPendingTarget();
    if (find) {
      store.openFind(find.query, find.occurrence);
    } else if (anchor) {
      const index = extractHeadings(store.editContent).findIndex((h) => h.slug === anchor);
      if (index >= 0) goToHeading(index);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, pendingTarget, editPath]);
};

interface Range {
  start: number;
  end: number;
}
interface Highlight {
  ranges: Range[];
  current: number;
  /** Changes on every request to scroll, so the same match can be shown again. */
  scroll: number;
}
const NO_HIGHLIGHT: Highlight = { ranges: [], current: -1, scroll: 0 };

/**
 * Editor for the file's text as it is: .txt and .json files, and markdown in source mode.
 * (The WYSIWYG editor re-serializes the document as markdown, which corrupts other files, F-04.)
 */
export const PlainTextEditor: React.FC = () => {
  const { editContent, editPath, editSession, viewerSettings } = useVaultStore(
    useShallow((s) => ({
      editContent: s.editContent,
      editPath: s.editPath,
      editSession: s.editSession,
      viewerSettings: s.viewerSettings,
    }))
  );
  const updateEditContent = useVaultStore((s) => s.updateEditContent);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState<Highlight>(NO_HIGHLIGHT);
  const searchRef = useRef<{ query: string; caseSensitive: boolean } | null>(null);
  const rangesRef = useRef<Range[]>([]);
  const wrap = isMarkdownPath(editPath);

  const findRanges = (text: string): Range[] => {
    const search = searchRef.current;
    if (!search?.query) return [];
    return Array.from(text.matchAll(literalPattern(search.query, search.caseSensitive)), (m) => ({
      start: m.index,
      end: m.index + m[0].length,
    }));
  };

  /** Replace a range as if it was typed, so Ctrl+Z works, without keeping the focus. */
  const typeOver = (start: number, end: number, text: string) => {
    const area = textRef.current;
    if (!area) return;
    const focused = document.activeElement;
    area.focus();
    area.setSelectionRange(start, end);
    const typed = document.execCommand?.(text ? "insertText" : "delete", false, text);
    if (!typed) updateEditContent(area.value.slice(0, start) + text + area.value.slice(end));
    if (focused instanceof HTMLElement && focused !== area) focused.focus();
  };

  const goToHeading = (index: number) => {
    const text = useVaultStore.getState().editContent;
    const heading = extractHeadings(text)[index];
    if (!heading) return;
    const start = text.split("\n").slice(0, heading.line).reduce((sum, line) => sum + line.length + 1, 0);
    const area = textRef.current;
    area?.focus();
    area?.setSelectionRange(start, start);
    setHighlight((h) => ({ ranges: [{ start, end: start }], current: 0, scroll: h.scroll + 1 }));
  };

  useEffect(
    () =>
      registerView({
        flush: () => {
          // A text area turns a lone "\r" into "\n", which is not an edit.
          const text = textRef.current?.value;
          const { editContent } = useVaultStore.getState();
          if (text !== undefined && text !== editContent.replace(/\r/g, "\n")) updateEditContent(text);
        },
        goToHeading,
        find: {
          search: (query, caseSensitive) => {
            searchRef.current = { query, caseSensitive };
            const ranges = findRanges(useVaultStore.getState().editContent);
            rangesRef.current = ranges;
            setHighlight((h) => ({ ...h, ranges }));
            return ranges.length;
          },
          goTo: (index) => setHighlight((h) => ({ ranges: rangesRef.current, current: index, scroll: h.scroll + 1 })),
          replace: (index, text) => {
            const range = rangesRef.current[index];
            if (!range) return false;
            typeOver(range.start, range.end, text);
            return true;
          },
          replaceAll: (text) => {
            const content = useVaultStore.getState().editContent;
            const ranges = findRanges(content);
            if (ranges.length === 0) return 0;
            let out = "";
            let at = 0;
            for (const r of ranges) {
              out += content.slice(at, r.start) + text;
              at = r.end;
            }
            typeOver(0, content.length, out + content.slice(at));
            return ranges.length;
          },
          clear: () => {
            searchRef.current = null;
            rangesRef.current = [];
            setHighlight(NO_HIGHLIGHT);
          },
        },
      }),
    // The adapter only uses refs, setters and the store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  usePendingTarget(true, goToHeading);

  // Keep the matches in place while the text changes.
  useEffect(() => {
    if (!searchRef.current) {
      setHighlight((h) => (h.ranges.length > 0 ? NO_HIGHLIGHT : h));
      return;
    }
    rangesRef.current = findRanges(editContent);
    setHighlight((h) => ({ ...h, ranges: rangesRef.current }));
  }, [editContent]);

  const syncScroll = () => {
    if (!backdropRef.current || !textRef.current) return;
    backdropRef.current.scrollTop = textRef.current.scrollTop;
    backdropRef.current.scrollLeft = textRef.current.scrollLeft;
  };

  // The copy behind the text area has the same layout, so it tells where a match is.
  useLayoutEffect(() => {
    const area = textRef.current;
    const mark = backdropRef.current?.querySelector<HTMLElement>("[data-current]");
    if (area && mark) {
      area.scrollTop = mark.offsetTop - area.clientHeight / 2;
      area.scrollLeft = Math.max(0, mark.offsetLeft + mark.offsetWidth - area.clientWidth * 0.8);
    }
    syncScroll();
  }, [highlight.scroll]);

  const marked: React.ReactNode[] = [];
  let at = 0;
  highlight.ranges.forEach((r, i) => {
    marked.push(editContent.slice(at, r.start));
    marked.push(
      <mark key={i} data-current={i === highlight.current ? "" : undefined}>
        {editContent.slice(r.start, r.end)}
      </mark>
    );
    at = r.end;
  });

  const className = `plain-text-editor${wrap ? " wrap" : ""}`;
  return (
    <div
      className="markdown-editor-wrapper source-editor"
      style={{
        ["--viewer-letter-spacing" as any]: `${viewerSettings.letterSpacing}em`,
        ["--viewer-line-height" as any]: viewerSettings.lineHeight,
      }}
    >
      {highlight.ranges.length > 0 && (
        <div ref={backdropRef} className={`${className} source-backdrop`} aria-hidden="true">
          {marked}
          {editContent.slice(at)}
          {"\n"}
        </div>
      )}
      <textarea
        key={editSession}
        ref={textRef}
        className={className}
        value={editContent}
        onChange={(e) => updateEditContent(e.target.value)}
        onScroll={syncScroll}
        spellCheck={false}
        autoFocus
      />
    </div>
  );
};
