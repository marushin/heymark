import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { History, X } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import { flushEditor } from "../lib/editorBridge";
import { DiskDocument, HistoryEntry } from "../types/tauri";
import { DiffView } from "./DiffView";
import "../styles/explorer.css";

const formatTime = (timestamp: number) =>
  new Date(timestamp).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" });
const formatSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toLocaleString("ko-KR", { maximumFractionDigits: 1 })} KB`;

/** Earlier versions of a document, compared with the current one, with restore. */
export const HistoryModal: React.FC = () => {
  const path = useVaultStore((s) => s.historyPath);
  // Mounted per document, so nothing from the previous one can be shown or restored.
  return path ? <HistoryDialog key={path} path={path} /> : null;
};

const HistoryDialog: React.FC<{ path: string }> = ({ path }) => {
  const close = () => useVaultStore.getState().setHistoryPath(null);
  // Restoring writes to the active file, so it must be the one shown here.
  const isActive = useVaultStore((s) => s.tabs[s.activeTabIndex] === path);
  const current = useVaultStore((s) => (s.isEditing ? s.editContent : s.fileContent));

  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [version, setVersion] = useState<{ id: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);

  useEffect(() => {
    flushEditor();
    let cancelled = false;
    invoke<HistoryEntry[]>("list_history", { path })
      .then((list) => {
        if (cancelled) return;
        setEntries(list);
        setSelected(list[0]?.id ?? null);
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => { cancelled = true; };
  }, [path]);

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    setError(null);
    invoke<DiskDocument>("read_history", { path, id: selected })
      .then((doc) => !cancelled && setVersion({ id: selected, content: doc.content }))
      .catch((e) => !cancelled && setError(String(e)));
    return () => { cancelled = true; };
  }, [path, selected]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const shown = version && version.id === selected ? version : null;

  const restore = async () => {
    if (!shown) return;
    const { replaceContent, showToast } = useVaultStore.getState();
    setIsRestoring(true);
    try {
      if (await replaceContent(shown.content)) {
        showToast("이전 버전으로 되돌렸습니다. 되돌리기 전 내용도 이력에 남아 있습니다.");
        close();
      }
    } finally {
      setIsRestoring(false);
    }
  };

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal-content dialog-wide" role="dialog" aria-modal="true" aria-label="저장 이력">
        <div className="modal-header">
          <h2 className="dialog-title">
            <History size={18} /> 저장 이력
          </h2>
          <button className="icon-button" onClick={close} title="Close">
            <X size={20} />
          </button>
        </div>
        <div className="modal-body">
          <p className="dialog-note">{path}</p>
          {error && <p className="dialog-error">{error}</p>}
          {entries?.length === 0 && (
            <p className="dialog-text">아직 저장된 이전 버전이 없습니다. 파일을 고쳐 저장하면 이전 내용이 여기에 남습니다.</p>
          )}
          {!!entries?.length && (
            <div className="history-layout">
              <div className="history-list" role="listbox" aria-label="이전 버전">
                {entries.map((entry) => (
                  <button
                    key={entry.id}
                    role="option"
                    aria-selected={entry.id === selected}
                    className={`history-item ${entry.id === selected ? "active" : ""}`}
                    onClick={() => setSelected(entry.id)}
                  >
                    <span>{formatTime(entry.timestamp)}</span>
                    <span className="history-size">{formatSize(entry.size)}</span>
                  </button>
                ))}
              </div>
              <div className="history-preview">
                <p className="dialog-note">− 이전 버전에만 있는 줄, + 현재 내용에만 있는 줄</p>
                {shown && isActive && <DiffView before={shown.content} after={current} />}
              </div>
            </div>
          )}
        </div>
        <div className="modal-footer dialog-actions">
          <button className="dialog-btn" onClick={close}>닫기</button>
          <button
            className="dialog-btn primary"
            disabled={!shown || !isActive || isRestoring || shown.content === current}
            onClick={restore}
          >
            이 버전으로 되돌리기
          </button>
        </div>
      </div>
    </div>
  );
};
