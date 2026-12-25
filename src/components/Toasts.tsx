import React from "react";
import { AlertCircle, Info, X } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import "../styles/explorer.css";

export const Toasts: React.FC = () => {
  const toasts = useVaultStore((s) => s.toasts);
  const dismissToast = useVaultStore((s) => s.dismissToast);

  // The live region exists before the first message, or screen readers miss that message.
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.kind}`}>
          {toast.kind === "error" ? <AlertCircle size={16} /> : <Info size={16} />}
          <span className="toast-message">{toast.message}</span>
          <button className="icon-button x-small" onClick={() => dismissToast(toast.id)} title="Dismiss">
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
};
