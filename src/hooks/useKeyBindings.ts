import { useEffect, useRef } from "react";
import { useVaultStore } from "../store/useVaultStore";
import { isMarkdownPath } from "../lib/pathUtils";

interface KeyBindingProps {
  onSave: () => Promise<void>;
  onSaveAs: () => Promise<void>;
  onDone: () => void;
  onNewFile: () => Promise<void>;
  onPrint: () => void;
  isSaving: boolean;
}

export const useKeyBindings = (props: KeyBindingProps) => {
  // Read at key press, so the listener is registered once instead of on every render.
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const { onSave, onSaveAs, onDone, onNewFile, onPrint, isSaving } = latest.current;
      const s = useVaultStore.getState();
      // A dialog about unsaved changes must be answered before anything else happens.
      const isBlocked = s.confirmModal.isOpen || s.conflict !== null;
      const hasFile = s.activeTabIndex !== -1;

      const run = (action: () => unknown) => {
        e.preventDefault();
        if (!isBlocked) void action();
      };

      // Shift (and CapsLock) change e.key's case, so compare lowercased (F-25)
      switch (e.key.toLowerCase()) {
        case "s":
          return run(() => {
            if (isSaving) return;
            // Save As also works in reading mode (it saves the displayed file)
            if (e.shiftKey) return hasFile && onSaveAs();
            return s.isEditing && onSave();
          });
        case "e":
          return run(() => hasFile && (s.isEditing ? onDone() : s.setEditing(true)));
        case "n":
          return run(onNewFile);
        case "p":
          return run(() => !s.isEditing && hasFile && onPrint());
        case "o":
          return run(() => s.setQuickOpenOpen(true));
        case "f":
          return run(() => (e.shiftKey ? s.setSidebarView("search") : hasFile && s.openFind()));
        case "/":
          return run(() => {
            const path = s.tabs[s.activeTabIndex];
            if (!isMarkdownPath(path)) return;
            if (s.isEditing) return s.setEditorMode(s.editorMode === "source" ? "wysiwyg" : "source");
          });
        case "w":
          return run(() => hasFile && s.safeCloseTab(s.activeTabIndex));
        case "t":
          if (e.shiftKey) run(() => s.reopenClosedTab());
          return;
        case "tab":
          return run(() => s.cycleTab(e.shiftKey ? -1 : 1));
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
};
