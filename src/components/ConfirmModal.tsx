import React, { useEffect } from "react";
import { AlertCircle, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useVaultStore } from "../store/useVaultStore";
import "../styles/explorer.css";

export const ConfirmModal: React.FC = () => {
  const { skin, confirmModal, hideConfirm } = useVaultStore(
    useShallow((s) => ({ skin: s.skin, confirmModal: s.confirmModal, hideConfirm: s.hideConfirm }))
  );
  const { isOpen, title, message, onConfirm, onDiscard } = confirmModal;

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      hideConfirm();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, hideConfirm]);

  if (!isOpen) return null;

  // Close first: the action may open another dialog, which must stay open.
  const run = (action: () => void) => () => {
    hideConfirm();
    action();
  };
  const confirmLabel = confirmModal.confirmLabel ?? "확인";
  const discardLabel = confirmModal.discardLabel ?? "변경 내용 버리기";
  const cancelLabel = onConfirm || onDiscard ? "취소" : "닫기";

  return (
    <div className={`modal-overlay confirm-modal-overlay skin-${skin}`}>
      <div className="modal-content confirm-modal-content" role="alertdialog" aria-modal="true" aria-label={title}>
        {skin === 'norton' ? (
          /* Norton skin has a very specific "dialog box" look */
          <div className="norton-dialog">
            <div className="norton-dialog-header">{title}</div>
            <div className="norton-dialog-body">
              <p className="dialog-message">{message}</p>
              <div className="norton-dialog-actions">
                {onConfirm && (
                  <button autoFocus onClick={run(onConfirm)} className="norton-btn">[ {confirmLabel} ]</button>
                )}
                {onDiscard && (
                  <button onClick={run(onDiscard)} className="norton-btn">[ {discardLabel} ]</button>
                )}
                <button autoFocus={!onConfirm} onClick={hideConfirm} className="norton-btn">[ {cancelLabel} ]</button>
              </div>
            </div>
          </div>
        ) : skin === 'terminal' ? (
          /* Terminal skin is all about ASCII and monospace */
          <div className="terminal-dialog">
            <div className="terminal-prompt">
              <span className="prompt-label">COMMAND:</span> CONFIRM_ACTION
            </div>
            <div className="terminal-message dialog-message">
              {title.toUpperCase()}
              <br />
              {message}
            </div>
            <div className="terminal-actions">
              {onConfirm && (
                <button autoFocus onClick={run(onConfirm)} className="terminal-btn">{">"} {confirmLabel}</button>
              )}
              {onDiscard && (
                <button onClick={run(onDiscard)} className="terminal-btn discard">{">"} {discardLabel}</button>
              )}
              <button autoFocus={!onConfirm} onClick={hideConfirm} className="terminal-btn cancel">
                {">"} {cancelLabel}
              </button>
            </div>
          </div>
        ) : (
          /* Modern skin is the default sleek design */
          <div className="modern-dialog">
            <div className="modern-dialog-header">
              <div className="icon-badge warning">
                <AlertCircle size={20} />
              </div>
              <h3>{title}</h3>
              <button className="close-btn" onClick={hideConfirm} title="Close">
                <X size={18} />
              </button>
            </div>
            <div className="modern-dialog-body">
              <p className="dialog-message">{message}</p>
            </div>
            <div className="modern-dialog-actions">
              <button autoFocus={!onConfirm} onClick={hideConfirm} className="modern-btn secondary">
                {cancelLabel}
              </button>
              <div className="main-actions">
                {onDiscard && (
                  <button onClick={run(onDiscard)} className="modern-btn danger">{discardLabel}</button>
                )}
                {onConfirm && (
                  <button autoFocus onClick={run(onConfirm)} className="modern-btn primary">{confirmLabel}</button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
