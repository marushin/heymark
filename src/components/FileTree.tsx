import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder, Star } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useVaultStore } from "../store/useVaultStore";
import { FileNode } from "../types/tauri";
import "../styles/explorer.css";

export type NodeAction = "menu" | "rename" | "delete";
export type OnNodeAction = (action: NodeAction, node: FileNode, x: number, y: number) => void;

interface Row {
  node: FileNode;
  depth: number;
  isOpen: boolean;
}

/** Which folders are open, per vault. Outlives the component, which unmounts with its view. */
const expandedByRoot = new Map<string, ReadonlySet<string>>();

/** Folders that lead to `path`, or null if the tree does not contain it. */
const foldersTo = (nodes: FileNode[], path: string): string[] | null => {
  for (const node of nodes) {
    if (node.path === path) return [];
    const below = node.children && foldersTo(node.children, path);
    if (below) return [node.path, ...below];
  }
  return null;
};

/**
 * Rows on screen, in order. With a filter, only matches and the folders leading to them are
 * listed, and those folders are always open. A folder that matches keeps all its content.
 */
const visibleRows = (tree: FileNode[], expanded: ReadonlySet<string>, filter: string): Row[] => {
  const query = filter.trim().toLowerCase();
  const matches = (node: FileNode) => node.name.toLowerCase().includes(query);

  const list = (nodes: FileNode[], depth: number, all: boolean): Row[] =>
    nodes.flatMap((node) => {
      const showAll = all || matches(node);
      const below = node.children ? list(node.children, depth + 1, showAll) : [];
      if (!showAll && below.length === 0) return [];
      const leadsToMatch = !all && query !== "" && hasMatchBelow(node);
      const isOpen = node.is_dir && (leadsToMatch || expanded.has(node.path));
      return [{ node, depth, isOpen }, ...(isOpen ? below : [])];
    });
  const hasMatchBelow = (node: FileNode): boolean =>
    !!node.children?.some((child) => matches(child) || hasMatchBelow(child));

  return list(tree, 0, query === "");
};

const TreeRow = React.memo<{
  row: Row;
  isActive: boolean;
  isBookmarked: boolean;
  onOpen: (node: FileNode) => void;
  onBookmark: (path: string) => void;
  onAction: OnNodeAction;
}>(
  ({ row: { node, depth, isOpen }, isActive, isBookmarked, onOpen, onBookmark, onAction }) => {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
      if (isActive) ref.current?.scrollIntoView?.({ block: "nearest" });
    }, [isActive]);

    const handleKeyDown = (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter") onOpen(node);
      else if (e.key === "F2") onAction("rename", node, 0, 0);
      else if (e.key === "Delete") onAction("delete", node, 0, 0);
      else return;
      e.preventDefault();
    };

    return (
      <div
        ref={ref}
        role="treeitem"
        aria-level={depth + 1}
        aria-selected={isActive}
        aria-expanded={node.is_dir ? isOpen : undefined}
        tabIndex={0}
        className={`tree-item ${isActive ? "active" : ""}`}
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
        title={node.name}
        onClick={() => onOpen(node)}
        onKeyDown={handleKeyDown}
        onContextMenu={(e) => {
          e.preventDefault();
          onAction("menu", node, e.clientX, e.clientY);
        }}
      >
        {node.is_dir ? (
          <div className="bookmark-spacer" />
        ) : (
          <button
            className={`bookmark-btn ${isBookmarked ? "active" : ""}`}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              onBookmark(node.path);
            }}
            title={isBookmarked ? "Remove Bookmark" : "Add Bookmark"}
          >
            <Star size={12} fill={isBookmarked ? "var(--accent)" : "none"} />
          </button>
        )}
        <span className="icon-container">
          {node.is_dir ? (
            <>
              {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <Folder size={13} />
            </>
          ) : (
            <FileText size={14} />
          )}
        </span>
        <span className="file-name">{node.name}</span>
      </div>
    );
  },
  (a, b) =>
    a.row.node === b.row.node &&
    a.row.depth === b.row.depth &&
    a.row.isOpen === b.row.isOpen &&
    a.isActive === b.isActive &&
    a.isBookmarked === b.isBookmarked &&
    a.onOpen === b.onOpen &&
    a.onBookmark === b.onBookmark &&
    a.onAction === b.onAction
);
TreeRow.displayName = "TreeRow";

export const FileTree: React.FC<{ tree: FileNode[]; rootPath: string; onAction: OnNodeAction }> = ({
  tree,
  rootPath,
  onAction,
}) => {
  const { activePath, bookmarks, filter, safeSetFile, toggleBookmark } = useVaultStore(
    useShallow((s) => ({
      activePath: s.tabs[s.activeTabIndex] ?? null,
      bookmarks: s.bookmarks,
      filter: s.explorerFilter,
      safeSetFile: s.safeSetFile,
      toggleBookmark: s.toggleBookmark,
    }))
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => expandedByRoot.get(rootPath) ?? new Set());
  useEffect(() => {
    expandedByRoot.set(rootPath, expanded);
  }, [rootPath, expanded]);

  // Reveal a file once when it becomes active. Doing it on every refresh of the tree would
  // reopen folders the user has closed since.
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    if (!activePath || revealed.current === activePath) return;
    const folders = foldersTo(tree, activePath);
    if (!folders) return;
    revealed.current = activePath;
    setExpanded((prev) => (folders.every((f) => prev.has(f)) ? prev : new Set([...prev, ...folders])));
  }, [activePath, tree]);

  const handleOpen = useCallback(
    (node: FileNode) => {
      if (!node.is_dir) {
        void safeSetFile(node.path);
        return;
      }
      setExpanded((prev) => {
        const next = new Set(prev);
        if (!next.delete(node.path)) next.add(node.path);
        return next;
      });
    },
    [safeSetFile]
  );

  const rows = useMemo(() => visibleRows(tree, expanded, filter), [tree, expanded, filter]);
  const bookmarked = useMemo(() => new Set(bookmarks), [bookmarks]);

  return (
    <div className="file-tree-root" role="tree">
      {rows.map((row) => (
        <TreeRow
          key={row.node.path}
          row={row}
          isActive={row.node.path === activePath}
          isBookmarked={bookmarked.has(row.node.path)}
          onOpen={handleOpen}
          onBookmark={toggleBookmark}
          onAction={onAction}
        />
      ))}
    </div>
  );
};
