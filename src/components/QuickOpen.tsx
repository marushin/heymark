import React, { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { FileText, Search } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import { flattenFiles } from "../lib/links";
import { fuzzyMatch, normalizeText } from "../lib/fuzzy";
import { isComposing } from "./FindBar";
import "../styles/find.css";

const MAX_RESULTS = 50;
const PAGE = 10;

interface Item {
  path: string;
  name: string;
  /** Folder relative to the vault, starting with the vault's name. */
  folder: string;
  isOpen: boolean;
}

interface Result extends Item {
  score: number;
  /** Matched characters of `name`. Empty if the folder was needed to match. */
  positions: number[];
}

const split = (path: string): { folder: string; name: string } => {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return { folder: path.slice(0, Math.max(at, 0)), name: normalizeText(path.slice(at + 1)) };
};

const rank = (items: Item[], query: string): Result[] => {
  if (!query.trim()) return items.slice(0, MAX_RESULTS).map((i) => ({ ...i, score: 0, positions: [] }));
  const results: Result[] = [];
  for (const item of items) {
    const byName = fuzzyMatch(query, item.name);
    const match = byName ?? fuzzyMatch(query, `${item.folder}/${item.name}`);
    if (!match) continue;
    results.push({
      ...item,
      // A name match beats any folder match; an open file wins a close call.
      score: match.score + (byName ? 1000 : 0) + (item.isOpen ? 5 : 0),
      positions: byName?.positions ?? [],
    });
  }
  return results.sort((a, b) => b.score - a.score).slice(0, MAX_RESULTS);
};

const Highlighted: React.FC<{ text: string; positions: number[] }> = ({ text, positions }) => {
  const marked = new Set(positions);
  // Split by UTF-16 unit, the unit positions are in; runs keep surrogate pairs together.
  const runs: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = runs[runs.length - 1];
    if (last && last.hit === marked.has(i)) last.text += text[i];
    else runs.push({ text: text[i], hit: marked.has(i) });
  }
  return <>{runs.map((r, i) => (r.hit ? <mark key={i}>{r.text}</mark> : <span key={i}>{r.text}</span>))}</>;
};

export const QuickOpen: React.FC = () => {
  const isOpen = useVaultStore((s) => s.isQuickOpenOpen);
  return isOpen ? <QuickOpenContent /> : null;
};

const QuickOpenContent: React.FC = () => {
  const { vaults, tabs, activeTabIndex, openAt, setQuickOpenOpen } = useVaultStore(
    useShallow((s) => ({
      vaults: s.vaults,
      tabs: s.tabs,
      activeTabIndex: s.activeTabIndex,
      openAt: s.openAt,
      setQuickOpenOpen: s.setQuickOpenOpen,
    }))
  );
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const items = useMemo<Item[]>(() => {
    const folderInVault = new Map<string, string>();
    for (const vault of vaults) {
      for (const path of flattenFiles(vault.tree)) {
        const inside = split(path).folder.slice(vault.path.length).replace(/\\/g, "/").replace(/^\/+/, "");
        folderInVault.set(path, normalizeText(inside ? `${vault.name}/${inside}` : vault.name));
      }
    }
    const toItem = (path: string, isOpenTab: boolean): Item => ({
      path,
      name: split(path).name,
      folder: folderInVault.get(path) ?? normalizeText(split(path).folder),
      isOpen: isOpenTab,
    });
    // Open tabs first, the newest on top. The file on screen comes last of them, so Ctrl+O and
    // Enter switches to another file.
    const active = tabs[activeTabIndex];
    const open = [...tabs].reverse().filter((t) => t !== active);
    if (active) open.push(active);
    const isTab = new Set(open);
    return [
      ...open.map((t) => toItem(t, true)),
      ...[...folderInVault.keys()].filter((p) => !isTab.has(p)).map((p) => toItem(p, false)),
    ];
  }, [vaults, tabs, activeTabIndex]);

  const results = useMemo(() => rank(items, query), [items, query]);
  const current = Math.min(selected, results.length - 1);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [current, results]);

  const close = () => setQuickOpenOpen(false);
  const open = (path: string) => {
    close();
    void openAt(path);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isComposing(e)) return;
    const last = results.length - 1;
    const move = (to: number) => setSelected(Math.min(Math.max(to, 0), Math.max(last, 0)));
    switch (e.key) {
      case "ArrowDown":
        move(current >= last ? 0 : current + 1);
        break;
      case "ArrowUp":
        move(current <= 0 ? last : current - 1);
        break;
      case "PageDown":
        move(current + PAGE);
        break;
      case "PageUp":
        move(current - PAGE);
        break;
      case "Enter":
        if (results[current]) open(results[current].path);
        break;
      case "Escape":
        close();
        break;
      case "Tab": // nothing else in the dialog takes focus
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div className="quick-open-overlay" onMouseDown={close}>
      <div
        className="quick-open"
        role="dialog"
        aria-modal="true"
        aria-label="파일 빠른 열기"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="quick-open-input">
          <Search size={16} />
          <input
            type="text"
            placeholder="파일 이름으로 열기 (초성 가능)"
            role="combobox"
            aria-expanded="true"
            aria-controls="quick-open-list"
            aria-activedescendant={results[current] ? `quick-open-${current}` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
            autoFocus
          />
        </div>
        <div className="quick-open-list" id="quick-open-list" role="listbox" ref={listRef}>
          {results.map((r, i) => (
            <div
              key={r.path}
              id={`quick-open-${i}`}
              role="option"
              aria-selected={i === current}
              className="quick-open-item"
              title={r.path}
              // Keep focus in the input.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => open(r.path)}
            >
              <FileText size={14} />
              <span className="name">
                <Highlighted text={r.name} positions={r.positions} />
              </span>
              <span className="folder">{r.folder}</span>
              {r.isOpen && <span className="open-tag">열림</span>}
            </div>
          ))}
          {results.length === 0 && (
            <p className="find-note">{items.length === 0 ? "열린 폴더나 파일이 없습니다." : "일치하는 파일이 없습니다."}</p>
          )}
        </div>
      </div>
    </div>
  );
};
