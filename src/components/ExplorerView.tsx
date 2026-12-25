import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, Eraser, FilePlus, FileText, Filter, FolderOpen, RefreshCw, Star, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useVaultStore } from "../store/useVaultStore";
import { parentDirOf } from "../lib/pathUtils";
import { FileNode } from "../types/tauri";
import { FileTree, OnNodeAction } from "./FileTree";
import "../styles/explorer.css";

const DOCUMENT_RE = /\.(md|txt|json|svg)$/i;
// Characters Windows does not allow in names; a document may be synced there later.
// eslint-disable-next-line no-control-regex
const INVALID_NAME_RE = /[\\/:*?"<>|\u0000-\u001f]/;

const baseName = (path: string) => path.split(/[/\\]/).pop() ?? path;

const nameProblem = (name: string): string | null => {
  if (!name) return "이름을 입력하세요.";
  if (INVALID_NAME_RE.test(name)) return '이름에 \\ / : * ? " < > | 문자는 쓸 수 없습니다.';
  if (/^\.+$/.test(name) || name.endsWith(".")) return "이름은 마침표로 끝날 수 없습니다.";
  return null;
};

interface Target {
  path: string;
  name: string;
  isDir: boolean;
  /** The top folder of a vault, which cannot be renamed or deleted here. */
  isRoot: boolean;
}

interface Prompt {
  kind: "file" | "folder" | "rename";
  target: Target;
}

const PROMPT_TITLE = { file: "새 파일", folder: "새 폴더", rename: "이름 변경" } as const;

/** Asks for a name, then creates or renames. */
const NamePrompt: React.FC<{ prompt: Prompt; onClose: () => void }> = ({ prompt: { kind, target }, onClose }) => {
  const [name, setName] = useState(kind === "rename" ? target.name : "");
  const [isBusy, setIsBusy] = useState(false);
  const problem = nameProblem(name.trim());
  const directory = target.isDir && kind !== "rename" ? target.path : parentDirOf(target.path) ?? "";

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (problem || isBusy) return;
    const store = useVaultStore.getState();
    let final = name.trim();
    // Without a known extension the file would disappear from the explorer.
    if (kind === "file" && !DOCUMENT_RE.test(final)) final += ".md";
    if (kind === "rename" && !target.isDir && !DOCUMENT_RE.test(final)) {
      final += DOCUMENT_RE.exec(target.name)?.[0] ?? "";
    }
    if (kind === "rename" && final === target.name) return onClose();

    setIsBusy(true);
    // The parent folder plus its separator, exactly as written in the original path.
    const prefix = target.path.slice(0, target.path.length - target.name.length);
    const ok =
      kind === "file"
        ? await store.createFileIn(directory, final)
        : kind === "folder"
          ? await store.createFolderIn(directory, final)
          : await store.renamePath(target.path, prefix + final);
    setIsBusy(false);
    if (ok) onClose();
  };

  return createPortal(
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="modal-content"
        role="dialog"
        aria-modal="true"
        aria-label={PROMPT_TITLE[kind]}
        onSubmit={submit}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      >
        <div className="modal-header">
          <h2>{PROMPT_TITLE[kind]}</h2>
        </div>
        <div className="modal-body">
          <input
            autoFocus
            className="text-input"
            aria-label="이름"
            value={name}
            placeholder={kind === "folder" ? "폴더 이름" : "파일 이름.md"}
            onChange={(e) => setName(e.target.value)}
            onFocus={(e) => {
              const stem = target.isDir ? name.length : name.replace(DOCUMENT_RE, "").length;
              e.target.setSelectionRange(0, stem);
            }}
          />
          <p className="dialog-note">{name && problem ? problem : directory}</p>
        </div>
        <div className="modal-footer dialog-actions">
          <button type="button" className="dialog-btn" onClick={onClose}>취소</button>
          <button type="submit" className="dialog-btn primary" disabled={!!problem || isBusy}>
            {kind === "rename" ? "변경" : "만들기"}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
};

const ContextMenu: React.FC<{
  target: Target;
  x: number;
  y: number;
  onPrompt: (prompt: Prompt) => void;
  onDelete: (target: Target) => void;
  onClose: () => void;
}> = ({ target, x, y, onPrompt, onDelete, onClose }) => {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  const copyPath = async () => {
    const { showToast } = useVaultStore.getState();
    try {
      await navigator.clipboard.writeText(target.path);
      showToast("경로를 복사했습니다.");
    } catch {
      showToast("경로를 복사하지 못했습니다.", "error");
    }
  };
  /** The history dialog compares with, and restores into, the open file. */
  const showHistory = async () => {
    await useVaultStore.getState().safeSetFile(target.path);
    const { tabs, activeTabIndex, setHistoryPath } = useVaultStore.getState();
    if (tabs[activeTabIndex] === target.path) setHistoryPath(target.path);
  };
  const item = (label: string, action: () => void, className = "") => (
    <button
      role="menuitem"
      className={`context-menu-item ${className}`}
      onClick={() => {
        onClose();
        action();
      }}
    >
      {label}
    </button>
  );

  return createPortal(
    <>
      <div
        className="context-menu-backdrop"
        onMouseDown={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        className="context-menu"
        role="menu"
        style={{ left: Math.min(x, window.innerWidth - 180), top: Math.min(y, window.innerHeight - 220) }}
      >
        {item("새 파일", () => onPrompt({ kind: "file", target }))}
        {item("새 폴더", () => onPrompt({ kind: "folder", target }))}
        <div className="context-menu-divider" />
        {!target.isRoot && item("이름 변경", () => onPrompt({ kind: "rename", target }))}
        {!target.isDir && item("저장 이력", () => void showHistory())}
        {item("경로 복사", () => void copyPath())}
        {!target.isRoot && item("삭제", () => onDelete(target), "danger")}
      </div>
    </>,
    document.body
  );
};

// Individual vault section component for easier state management per-folder
const FolderSection: React.FC<{
  path: string;
  name: string;
  tree: FileNode[];
  onClose: (path: string) => void;
  onAction: OnNodeAction;
  onRootMenu: (path: string, name: string, x: number, y: number) => void;
}> = ({ path, name, tree, onClose, onAction, onRootMenu }) => {
  const [isExpanded, setIsExpanded] = useState(true);

  return (
    <div className="explorer-section">
      <div
        className="explorer-section-header group"
        title={path}
        onClick={() => setIsExpanded(!isExpanded)}
        onContextMenu={(e) => {
          e.preventDefault();
          onRootMenu(path, name, e.clientX, e.clientY);
        }}
      >
        <div className="header-label">
          {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span className="truncate">{name.toUpperCase()}</span>
        </div>
        <button
          className="icon-button x-small"
          onClick={(e) => { e.stopPropagation(); onClose(path); }}
          title="Close Folder"
        >
          <X size={12} />
        </button>
      </div>
      {isExpanded && <FileTree tree={tree} rootPath={path} onAction={onAction} />}
    </div>
  );
};

export const ExplorerView: React.FC<{
  handleNewFile: () => void;
  handleOpenFile: () => void;
  handleOpenVault: () => void;
  handleResetExplorer: () => void;
}> = ({ handleNewFile, handleOpenFile, handleOpenVault, handleResetExplorer }) => {
  const { vaults, tabs, activeTabIndex, safeSetFile, bookmarks, toggleBookmark, filter, setFilter, removeVault, refreshVault } =
    useVaultStore(
      useShallow((s) => ({
        vaults: s.vaults,
        tabs: s.tabs,
        activeTabIndex: s.activeTabIndex,
        safeSetFile: s.safeSetFile,
        bookmarks: s.bookmarks,
        toggleBookmark: s.toggleBookmark,
        filter: s.explorerFilter,
        setFilter: s.setExplorerFilter,
        removeVault: s.removeVault,
        refreshVault: s.refreshVault,
      }))
    );

  const [isOpenFilesExpanded, setIsOpenFilesExpanded] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [menu, setMenu] = useState<{ target: Target; x: number; y: number } | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);

  const closeMenu = useCallback(() => setMenu(null), []);
  const confirmDelete = useCallback((target: Target) => {
    const { showConfirm, trashPath } = useVaultStore.getState();
    showConfirm({
      title: target.isDir ? "폴더 삭제" : "파일 삭제",
      message:
        `"${target.name}"${target.isDir ? " 폴더와 그 안의 모든 파일을" : " 파일을"} 휴지통으로 옮깁니다. ` +
        "휴지통이 없는 네트워크 드라이브에서는 폴더 안의 .trash로 옮깁니다.",
      confirmLabel: "삭제",
      onConfirm: () => void trashPath(target.path),
    });
  }, []);
  const handleAction = useCallback<OnNodeAction>(
    (action, node, x, y) => {
      const target: Target = { path: node.path, name: node.name, isDir: node.is_dir, isRoot: false };
      if (action === "menu") setMenu({ target, x, y });
      else if (action === "rename") setPrompt({ kind: "rename", target });
      else confirmDelete(target);
    },
    [confirmDelete]
  );
  const handleRootMenu = useCallback((path: string, name: string, x: number, y: number) => {
    setMenu({ target: { path, name, isDir: true, isRoot: true }, x, y });
  }, []);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await refreshVault();
    } finally {
      setIsRefreshing(false);
    }
  };

  // Filter tabs for the single-file-list
  const filteredTabs = tabs.filter((path) => baseName(path).toLowerCase().includes(filter.trim().toLowerCase()));

  return (
    <>
      <div className="sidebar-header">
        <span>EXPLORER</span>
        <div className="header-actions-mini">
          <button className="icon-button" onClick={handleNewFile} title="New File">
            <FilePlus size={14} />
          </button>
          <button className="icon-button" onClick={handleOpenFile} title="Open File">
            <FileText size={14} />
          </button>
          <button className="icon-button" onClick={handleOpenVault} title="Open Folder">
            <FolderOpen size={14} />
          </button>
          <button className="icon-button" onClick={handleRefresh} disabled={isRefreshing} title="Refresh">
            <RefreshCw size={14} className={isRefreshing ? "spin" : ""} />
          </button>
          <div className="header-divider"></div>
          <button className="icon-button" onClick={handleResetExplorer} title="Clear All">
            <Eraser size={14} />
          </button>
        </div>
      </div>

      <div className="search-bar explorer-filter">
        <Filter size={12} />
        <input
          type="text"
          value={filter}
          placeholder="파일 이름으로 거르기"
          aria-label="파일 이름으로 거르기"
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setFilter("")}
        />
        {filter && (
          <button className="icon-button x-small" onClick={() => setFilter("")} title="Clear Filter">
            <X size={12} />
          </button>
        )}
      </div>

      <div className="file-tree-container">
        {/* Open Files Section */}
        {tabs.length > 0 && (
          <div className="explorer-section">
            <div
              className="explorer-section-header"
              onClick={() => setIsOpenFilesExpanded(!isOpenFilesExpanded)}
            >
              <div className="header-label">
                {isOpenFilesExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>OPEN FILES</span>
              </div>
            </div>
            {isOpenFilesExpanded && (
              <div className="single-file-list">
                {filteredTabs.map((path) => (
                  <div
                    key={path}
                    className={`file-node ${path === tabs[activeTabIndex] ? 'active' : ''}`}
                    title={path}
                    onClick={() => safeSetFile(path)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      handleAction("menu", { path, name: baseName(path), is_dir: false }, e.clientX, e.clientY);
                    }}
                  >
                    <button
                      className={`bookmark-btn ${bookmarks.includes(path) ? 'active' : ''}`}
                      onClick={(e) => { e.stopPropagation(); toggleBookmark(path); }}
                      title={bookmarks.includes(path) ? "Remove Bookmark" : "Add Bookmark"}
                    >
                      <Star size={12} fill={bookmarks.includes(path) ? "var(--accent)" : "none"} />
                    </button>
                    <FileText size={14} />
                    <span className="file-name">{baseName(path)}</span>
                    <span className="file-path">{path.split(/[/\\]/).slice(-2, -1)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Folders Sections */}
        {vaults.map((vault) => (
          <FolderSection
            key={vault.path}
            path={vault.path}
            name={vault.name}
            tree={vault.tree}
            onClose={removeVault}
            onAction={handleAction}
            onRootMenu={handleRootMenu}
          />
        ))}
      </div>

      {menu && <ContextMenu {...menu} onPrompt={setPrompt} onDelete={confirmDelete} onClose={closeMenu} />}
      {prompt && <NamePrompt prompt={prompt} onClose={() => setPrompt(null)} />}
    </>
  );
};
