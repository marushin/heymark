import React, { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useShallow } from "zustand/react/shallow";
import { CaseSensitive, FileText, Search } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import { SearchResult } from "../types/tauri";
import { isComposing, useMatchCase } from "./FindBar";
import "../styles/find.css";

const DEBOUNCE_MS = 300;

const nameOf = (path: string): string => path.split(/[/\\]/).pop() ?? path;
const folderOf = (path: string): string => path.split(/[/\\]/).slice(-2, -1)[0] ?? "";

/** Open files that no vault contains; the backend searches these in addition to the vaults. */
const looseFiles = (tabs: string[], roots: string[]): string[] => {
  const key = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const prefixes = roots.map((r) => `${key(r)}/`);
  return tabs.filter((t) => !prefixes.some((p) => key(t).startsWith(p)));
};

export const SearchView: React.FC = () => {
  const { searchQuery, setSearchQuery, vaultPaths, tabs, openAt } = useVaultStore(
    useShallow((s) => ({
      searchQuery: s.searchQuery,
      setSearchQuery: s.setSearchQuery,
      vaultPaths: s.vaultPaths,
      tabs: s.tabs,
      openAt: s.openAt,
    }))
  );
  const { matchCase, toggle: toggleMatchCase } = useMatchCase();
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSearching, setSearching] = useState(false);

  // Opening a result adds a tab; that alone must not start the search again.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const seq = useRef(0);

  const search = useCallback(async () => {
    const id = ++seq.current;
    if (!searchQuery.trim()) {
      setResult(null);
      setError(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    try {
      const found = await invoke<SearchResult>("search_text", {
        roots: vaultPaths,
        files: looseFiles(tabsRef.current, vaultPaths),
        query: searchQuery,
        options: { caseSensitive: matchCase },
      });
      // A newer search has started: its results are the ones to show.
      if (id !== seq.current) return;
      setResult(found);
      setError(null);
    } catch (e) {
      if (id !== seq.current) return;
      setResult(null);
      setError(String(e));
    }
    setSearching(false);
  }, [searchQuery, vaultPaths, matchCase]);

  useEffect(() => {
    // Whatever is still running answers an outdated question.
    seq.current++;
    const timer = setTimeout(() => void search(), searchQuery.trim() ? DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [search, searchQuery]);

  useEffect(() => () => void seq.current++, []);

  const total = result?.files.reduce((sum, f) => sum + f.total, 0) ?? 0;

  return (
    <>
      <div className="sidebar-header">
        <span>SEARCH</span>
      </div>
      <div className="search-bar">
        <Search size={14} color="var(--text-secondary)" />
        <input
          type="text"
          placeholder="모든 파일의 내용 검색"
          aria-label="모든 파일의 내용 검색"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isComposing(e)) void search();
          }}
          autoFocus
        />
        <button
          className={`search-case-btn ${matchCase ? "active" : ""}`}
          onClick={toggleMatchCase}
          title="Match Case"
          aria-pressed={matchCase}
        >
          <CaseSensitive size={16} />
        </button>
      </div>
      <div className={`text-search-results ${isSearching ? "searching" : ""}`}>
        {error && <p className="find-note">검색하지 못했습니다. {error}</p>}
        {!error && !result && (
          <p className="find-note">{isSearching ? "검색 중..." : "열린 폴더와 파일의 본문에서 찾습니다."}</p>
        )}
        {result && (
          <p className="find-note">
            {result.files.length === 0
              ? "검색 결과가 없습니다."
              : `파일 ${result.files.length}개에서 ${total}건`}
            {result.truncated && " (결과가 많아 일부만 표시합니다. 검색어를 더 구체적으로 입력하세요.)"}
          </p>
        )}
        {result?.files.map((file) => (
          <section key={file.path} className="text-search-file">
            <button className="text-search-name" title={file.path} onClick={() => void openAt(file.path)}>
              <FileText size={14} />
              <span className="name">{nameOf(file.path)}</span>
              <span className="folder">{folderOf(file.path)}</span>
              <span className="count">{file.total}</span>
            </button>
            {file.hits.map((hit) => (
              <button
                key={hit.occurrence}
                className="text-search-hit"
                title={`${hit.line}번째 줄`}
                onClick={() =>
                  void openAt(file.path, { find: { query: searchQuery, occurrence: hit.occurrence } })
                }
              >
                {/* Keep the match visible in a narrow sidebar: only the end of the text before it. */}
                {hit.before.length > 16 ? `…${hit.before.slice(-16)}` : hit.before}
                <mark>{hit.matched}</mark>
                {hit.after}
              </button>
            ))}
            {file.total > file.hits.length && (
              <p className="find-note">이 파일에 {file.total - file.hits.length}건이 더 있습니다.</p>
            )}
          </section>
        ))}
      </div>
    </>
  );
};
