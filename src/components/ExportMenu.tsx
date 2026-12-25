import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileDown, FileText, Globe, Loader2, Printer } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import "../styles/export.css";

interface ExportMenuProps {
  onPrint: () => void;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/.test(navigator.userAgent);

export const ExportMenu: React.FC<ExportMenuProps> = ({ onPrint }) => {
  const isEditing = useVaultStore((s) => s.isEditing);
  const isSvg = useVaultStore((s) => /\.svg$/i.test(s.tabs[s.activeTabIndex] ?? ""));
  const hasError = useVaultStore((s) => !!s.loadError);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; right: number } | null>(null);
  const [isExporting, setExporting] = useState(false);

  useEffect(() => {
    if (!position) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setPosition(null);
      buttonRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [position]);

  const toggle = () => {
    if (position) return setPosition(null);
    const box = buttonRef.current!.getBoundingClientRect();
    setPosition({ top: box.bottom + 6, right: window.innerWidth - box.right });
  };

  const run = async (kind: "exportHtml" | "exportDocx") => {
    setPosition(null);
    setExporting(true);
    try {
      const exporter = await import("../lib/exportDocument");
      await exporter[kind]();
    } finally {
      setExporting(false);
    }
  };

  // React events bubble through the portal, so keep presses in the menu from dragging the window.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return (
    <div onMouseDown={stop} onClick={stop}>
      <button
        ref={buttonRef}
        className={`title-action-btn ${position ? "active" : ""}`}
        onClick={toggle}
        disabled={isExporting || hasError}
        aria-haspopup="menu"
        aria-expanded={!!position}
        title="Export"
      >
        {isExporting ? <Loader2 size={14} className="spin" /> : <FileDown size={14} />}
      </button>
      {position &&
        createPortal(
          <div className="export-menu-backdrop" onClick={() => setPosition(null)}>
            <div ref={menuRef} className="export-menu" role="menu" style={position} onClick={stop}>
              <button
                role="menuitem"
                disabled={isEditing}
                title={isEditing ? "읽기 화면에서 사용할 수 있습니다." : undefined}
                onClick={() => {
                  setPosition(null);
                  onPrint();
                }}
              >
                <Printer size={14} />
                <span>PDF로 인쇄</span>
                <kbd>{isMac ? "⌘P" : "Ctrl+P"}</kbd>
              </button>
              <button role="menuitem" disabled={isSvg} onClick={() => run("exportHtml")}>
                <Globe size={14} />
                <span>HTML 파일</span>
              </button>
              <button role="menuitem" disabled={isSvg} onClick={() => run("exportDocx")}>
                <FileText size={14} />
                <span>Word 문서 (.docx)</span>
              </button>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
