import React, { useEffect, useState } from "react";
import { AlertCircle } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import { flushEditor } from "../lib/editorBridge";
import { DiffView } from "./DiffView";
import "../styles/explorer.css";

/** Shown when the file being edited was changed or deleted by something else. */
export const ConflictModal: React.FC = () => {
  const conflict = useVaultStore((s) => s.conflict);
  const resolveConflict = useVaultStore((s) => s.resolveConflict);
  const mine = useVaultStore((s) => (s.conflict ? (s.isEditing ? s.editContent : s.fileContent) : ""));
  const [isComparing, setIsComparing] = useState(false);
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    setIsComparing(false);
    if (conflict) flushEditor();
  }, [conflict]);

  if (!conflict) return null;

  const resolve = async (choice: "mine" | "disk" | "later") => {
    setIsBusy(true);
    try {
      await resolveConflict(choice);
    } finally {
      setIsBusy(false);
    }
  };
  const isDeleted = conflict.kind === "deleted";
  const name = conflict.path.split(/[/\\]/).pop();

  return (
    <div
      className="modal-overlay conflict-overlay"
      onKeyDown={(e) => e.key === "Escape" && !isBusy && void resolve("later")}
    >
      <div
        className={`modal-content ${isComparing ? "dialog-wide" : "dialog-medium"}`}
        role="alertdialog"
        aria-modal="true"
        aria-label="파일 충돌"
      >
        <div className="modal-header">
          <h2 className="dialog-title">
            <AlertCircle size={18} />
            {isDeleted ? "파일이 삭제되었습니다" : "파일이 다른 곳에서 바뀌었습니다"}
          </h2>
        </div>
        <div className="modal-body">
          <p className="dialog-text">
            {isDeleted
              ? `편집하는 동안 "${name}" 파일이 삭제되거나 옮겨졌습니다. 내 편집 내용으로 파일을 다시 만들 수 있습니다.`
              : `편집하는 동안 다른 프로그램이나 다른 PC에서 "${name}" 파일을 바꿨습니다. 어느 쪽을 남길지 고르세요. 남기지 않은 쪽은 저장 이력에 보관됩니다.`}
          </p>
          <p className="dialog-note">{conflict.path}</p>
          {isComparing && (
            <>
              <p className="dialog-note">− 디스크 버전에만 있는 줄, + 내 편집 내용에만 있는 줄</p>
              <DiffView before={conflict.diskContent} after={mine} />
            </>
          )}
        </div>
        <div className="modal-footer dialog-actions">
          <button className="dialog-btn" disabled={isBusy} onClick={() => resolve("later")}>나중에</button>
          <span className="dialog-spacer" />
          {!isDeleted && (
            <button className="dialog-btn" onClick={() => setIsComparing(!isComparing)}>
              {isComparing ? "비교 닫기" : "비교"}
            </button>
          )}
          <button className="dialog-btn" disabled={isBusy} onClick={() => resolve("disk")}>
            {isDeleted ? "편집 내용 버리기" : "디스크 버전"}
          </button>
          <button className="dialog-btn primary" autoFocus disabled={isBusy} onClick={() => resolve("mine")}>
            내 것 유지
          </button>
        </div>
      </div>
    </div>
  );
};
