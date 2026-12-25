import React, { useCallback, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { CaseSensitive, ChevronDown, ChevronUp, X } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import { getView, onViewChange } from "../lib/editorBridge";
import "../styles/find.css";

/**
 * "Match case", shared by the find bar and the full-text search: a search result names its
 * match by number, which only fits if both count matches the same way.
 */
export const useMatchCase = create<{ matchCase: boolean; toggle: () => void }>((set) => ({
  matchCase: false,
  toggle: () => set((s) => ({ matchCase: !s.matchCase })),
}));

/** Enter that confirms a Korean/Japanese/Chinese composition is not a command. */
export const isComposing = (e: React.KeyboardEvent): boolean =>
  e.nativeEvent.isComposing || e.keyCode === 229;

const countIn = (text: string, query: string, matchCase: boolean): number => {
  if (!query) return 0;
  const [t, q] = matchCase ? [text, query] : [text.toLowerCase(), query.toLowerCase()];
  return t.split(q).length - 1;
};

export const FindBar: React.FC = () => {
  const isFindOpen = useVaultStore((s) => s.isFindOpen);
  return isFindOpen ? <FindBarContent /> : null;
};

const FindBarContent: React.FC = () => {
  const { findRequest, closeFind, hasSidePanel, content } = useVaultStore(
    useShallow((s) => ({
      findRequest: s.findRequest,
      closeFind: s.closeFind,
      hasSidePanel: s.sidePanel !== null,
      content: s.isEditing ? s.editContent : s.fileContent,
    }))
  );
  const { matchCase, toggle: toggleMatchCase } = useMatchCase();

  const [query, setQuery] = useState(findRequest.query ?? "");
  const [replacement, setReplacement] = useState("");
  const [count, setCount] = useState(0);
  const [index, setIndex] = useState(0);
  const [canReplace, setCanReplace] = useState(!!getView()?.find?.replace);
  const inputRef = useRef<HTMLInputElement>(null);

  // Read by callbacks that outlive the render they were created in.
  const latest = useRef({ query, matchCase, index });
  latest.current = { query, matchCase, index };

  /** Search the current view. `reveal` also scrolls to the match. */
  const run = useCallback((text: string, target: number, reveal: boolean) => {
    const find = getView()?.find;
    setCanReplace(!!find?.replace);
    let total = 0;
    if (find) {
      if (text) total = find.search(text, latest.current.matchCase);
      else find.clear();
    }
    const next = total === 0 ? 0 : Math.min(Math.max(target, 0), total - 1);
    setCount(total);
    setIndex(next);
    if (find && total > 0 && reveal) find.goTo(next);
  }, []);

  // Opened, or opened again with another query (a search result was clicked).
  useEffect(() => {
    const text = findRequest.query ?? latest.current.query;
    setQuery(text);
    run(text, findRequest.query === null ? latest.current.index : findRequest.occurrence, true);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [findRequest, run]);

  // Another file, or a switch between reading and editing.
  useEffect(() => onViewChange(() => run(latest.current.query, latest.current.index, false)), [run]);

  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) return;
    run(latest.current.query, 0, true);
  }, [matchCase, run]);

  // Matches move while the document is edited. Do not scroll: the user is typing elsewhere.
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    const timer = setTimeout(() => run(latest.current.query, latest.current.index, false), 250);
    return () => clearTimeout(timer);
  }, [content, run]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    return () => {
      getView()?.find?.clear();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const step = (delta: 1 | -1) => {
    if (count === 0) return;
    const next = (index + delta + count) % count;
    setIndex(next);
    getView()?.find?.goTo(next);
  };

  const replaceOne = () => {
    if (count === 0 || !getView()?.find?.replace?.(index, replacement)) return;
    // Skip matches inside the text just inserted, so replacing "a" with "aa" moves on.
    run(query, index + countIn(replacement, query, matchCase), true);
  };

  const replaceAll = () => {
    if (count === 0) return;
    const replaced = getView()?.find?.replaceAll?.(replacement) ?? 0;
    run(query, 0, false);
    if (replaced > 0) useVaultStore.getState().showToast(`${replaced}개를 바꿨습니다.`);
  };

  const onKeyDown = (e: React.KeyboardEvent, onEnter: (shift: boolean) => void) => {
    if (isComposing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      onEnter(e.shiftKey);
    }
  };

  return (
    <div
      className={`find-bar ${hasSidePanel ? "beside-panel" : ""}`}
      role="search"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !isComposing(e)) {
          e.stopPropagation();
          closeFind();
        }
      }}
    >
      <div className="find-row">
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder="찾기"
          aria-label="찾기"
          onChange={(e) => {
            setQuery(e.target.value);
            run(e.target.value, 0, true);
          }}
          onKeyDown={(e) => onKeyDown(e, (shift) => step(shift ? -1 : 1))}
        />
        <span className={`find-count ${query && count === 0 ? "none" : ""}`} aria-live="polite">
          {query ? (count > 0 ? `${index + 1}/${count}` : "없음") : ""}
        </span>
        <button
          className={matchCase ? "active" : ""}
          onClick={toggleMatchCase}
          title="Match Case"
          aria-pressed={matchCase}
        >
          <CaseSensitive size={16} />
        </button>
        <button onClick={() => step(-1)} disabled={count === 0} title="Previous Match (Shift+Enter)">
          <ChevronUp size={16} />
        </button>
        <button onClick={() => step(1)} disabled={count === 0} title="Next Match (Enter)">
          <ChevronDown size={16} />
        </button>
        <button onClick={closeFind} title="Close (Esc)">
          <X size={16} />
        </button>
      </div>
      {canReplace && (
        <div className="find-row">
          <input
            type="text"
            value={replacement}
            placeholder="바꿀 내용"
            aria-label="바꿀 내용"
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => onKeyDown(e, replaceOne)}
          />
          <button className="find-text-btn" onClick={replaceOne} disabled={count === 0}>
            바꾸기
          </button>
          <button className="find-text-btn" onClick={replaceAll} disabled={count === 0}>
            모두 바꾸기
          </button>
        </div>
      )}
    </div>
  );
};
