import React, { useDeferredValue, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useShallow } from "zustand/react/shallow";
import { FileText, X } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import { getView } from "../lib/editorBridge";
import { flattenFiles, resolveLink, samePath } from "../lib/links";
import { extractHeadings } from "../lib/markdown";
import { isMarkdownPath } from "../lib/pathUtils";
import { FileLinks } from "../types/tauri";
import "../styles/find.css";

const RESCAN_DELAY_MS = 500;

export const SidePanel: React.FC = () => {
  const { sidePanel, setSidePanel, activePath } = useVaultStore(
    useShallow((s) => ({
      sidePanel: s.sidePanel,
      setSidePanel: s.setSidePanel,
      activePath: s.tabs[s.activeTabIndex] ?? null,
    }))
  );
  if (!sidePanel) return null;

  return (
    <aside className="side-panel" aria-label={sidePanel === "outline" ? "목차" : "백링크"}>
      <div className="side-panel-header" role="tablist">
        <button role="tab" aria-selected={sidePanel === "outline"} onClick={() => void setSidePanel("outline")}>
          목차
        </button>
        <button role="tab" aria-selected={sidePanel === "backlinks"} onClick={() => void setSidePanel("backlinks")}>
          백링크
        </button>
        <button className="side-panel-close" onClick={() => void setSidePanel(null)} title="Close Panel">
          <X size={16} />
        </button>
      </div>
      <div className="side-panel-body">
        {!activePath ? (
          <p className="find-note">열린 문서가 없습니다.</p>
        ) : sidePanel === "outline" ? (
          <Outline activePath={activePath} />
        ) : (
          <Backlinks activePath={activePath} />
        )}
      </div>
    </aside>
  );
};

const Outline: React.FC<{ activePath: string }> = ({ activePath }) => {
  const content = useDeferredValue(useVaultStore((s) => (s.isEditing ? s.editContent : s.fileContent)));
  const headings = useMemo(
    () => (isMarkdownPath(activePath) ? extractHeadings(content) : []),
    [activePath, content]
  );
  if (headings.length === 0) return <p className="find-note">이 문서에는 제목이 없습니다.</p>;

  const top = Math.min(...headings.map((h) => h.level));
  return (
    <nav>
      {headings.map((h, i) => (
        <button
          key={i}
          className="outline-item"
          style={{ paddingLeft: 12 + (h.level - top) * 14 }}
          title={h.text}
          onClick={() => getView()?.goToHeading?.(i)}
        >
          {h.text || "(빈 제목)"}
        </button>
      ))}
    </nav>
  );
};

const Backlinks: React.FC<{ activePath: string }> = ({ activePath }) => {
  const { vaults, vaultPaths, openAt } = useVaultStore(
    useShallow((s) => ({ vaults: s.vaults, vaultPaths: s.vaultPaths, openAt: s.openAt }))
  );
  const [links, setLinks] = useState<FileLinks[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The backend only re-reads changed files, so scanning again for every document is cheap.
  useEffect(() => {
    if (vaultPaths.length === 0) return;
    let alive = true;
    let running = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scan = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        const found = await invoke<FileLinks[]>("scan_links", { roots: vaultPaths });
        if (alive) {
          setLinks(found);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(String(e));
      }
      running = false;
      if (alive && again) {
        again = false;
        void scan();
      }
    };

    void scan();
    const unlisten = listen("fs-changed", () => {
      clearTimeout(timer);
      timer = setTimeout(() => void scan(), RESCAN_DELAY_MS);
    });
    return () => {
      alive = false;
      clearTimeout(timer);
      void unlisten.then((stop) => stop());
    };
  }, [activePath, vaults, vaultPaths]);

  const sources = useMemo(() => {
    const files = vaults.flatMap((v) => flattenFiles(v.tree));
    return (links ?? [])
      .filter((file) => !samePath(file.path, activePath))
      .map((file) => ({
        path: file.path,
        links: file.links.filter((l) => {
          const { path, candidate } = resolveLink(l.target, l.kind, file.path, files, vaultPaths);
          const target = path ?? candidate;
          return target !== null && samePath(target, activePath);
        }),
      }))
      .filter((file) => file.links.length > 0);
  }, [links, vaults, vaultPaths, activePath]);

  if (vaultPaths.length === 0) return <p className="find-note">폴더를 열면 이 문서를 링크한 문서를 보여줍니다.</p>;
  if (error) return <p className="find-note">링크를 읽지 못했습니다. {error}</p>;
  if (!links) return <p className="find-note">링크를 찾는 중...</p>;
  if (sources.length === 0) return <p className="find-note">이 문서를 링크한 문서가 없습니다.</p>;

  return (
    <>
      {sources.map((file) => (
        <button key={file.path} className="backlink" title={file.path} onClick={() => void openAt(file.path)}>
          <span className="backlink-name">
            <FileText size={14} />
            {file.path.split(/[/\\]/).pop()}
          </span>
          {file.links.map((l, i) => (
            <span key={i} className="backlink-context">
              {l.context}
            </span>
          ))}
        </button>
      ))}
    </>
  );
};
