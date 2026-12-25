import React, { useState, useEffect, useMemo } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  X,
  Minus,
  Square,
  Copy,
  Edit3,
  Save,
  Code2,
  History,
  Search as SearchIcon,
  Type,
  XCircle,
  BookOpen
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useVaultStore } from "../store/useVaultStore";
import { flushEditor } from "../lib/editorBridge";
import { isMarkdownPath } from "../lib/pathUtils";
import { ExportMenu } from "./ExportMenu";
import { TabBar } from "./TabBar";

interface TitleBarProps {
  onSave: () => void;
  onSaveAs: () => void;
  onDone: () => void;
  onEdit: () => void;
  onPrint: () => void;
  isSaving: boolean;
}

export const TitleBar: React.FC<TitleBarProps> = ({
  onSave,
  onSaveAs,
  onDone,
  onEdit,
  onPrint,
  isSaving,
}) => {
  const [isMaximized, setIsMaximized] = useState(false);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.userAgent);
  const modKey = isMac ? '⌘' : 'Ctrl+';
  // getCurrentWindow() returns a new object on every call; memoize it so the effect below
  // does not re-subscribe on every render (F-21).
  const appWindow = useMemo(() => getCurrentWindow(), []);
  const {
    isEditing,
    hasTabs,
    activePath,
    isReadabilityOpen,
    setReadabilityOpen,
    closeAllTabs,
    loadError,
    editorMode,
    setEditorMode,
    openFind,
    setHistoryPath,
  } = useVaultStore(
    useShallow((s) => ({
      isEditing: s.isEditing,
      hasTabs: s.tabs.length > 0,
      activePath: s.tabs[s.activeTabIndex],
      isReadabilityOpen: s.isReadabilityOpen,
      setReadabilityOpen: s.setReadabilityOpen,
      closeAllTabs: s.closeAllTabs,
      loadError: s.loadError,
      editorMode: s.editorMode,
      setEditorMode: s.setEditorMode,
      openFind: s.openFind,
      setHistoryPath: s.setHistoryPath,
    }))
  );
  const isSource = editorMode === 'source';

  useEffect(() => {
    const updateMaximized = async () => {
      const maximized = await appWindow.isMaximized();
      setIsMaximized(maximized);
    };

    updateMaximized();

    const unlisten = appWindow.onResized(() => {
      updateMaximized();
    });

    return () => {
      unlisten.then((f) => f());
    };
  }, [appWindow]);

  const handleMinimize = () => appWindow.minimize();
  const handleMaximize = async () => {
    await appWindow.toggleMaximize();
    setIsMaximized(await appWindow.isMaximized());
  };
  const handleClose = () => appWindow.close();

  const handleDrag = (e: React.MouseEvent) => {
    if (e.button === 0) {
      appWindow.startDragging();
    }
  };

  return (
    <div
      className="title-bar"
      data-tauri-drag-region
      onMouseDown={handleDrag}
    >
      <div className="title-bar-left">
        {isMac && (
          <div className="mac-traffic-lights" onMouseDown={(e) => e.stopPropagation()}>
            <button
              className="mac-traffic-light mac-close"
              onClick={(e) => { e.stopPropagation(); handleClose(); }}
              title="Close"
            />
            <button
              className="mac-traffic-light mac-minimize"
              onClick={(e) => { e.stopPropagation(); handleMinimize(); }}
              title="Minimize"
            />
            <button
              className="mac-traffic-light mac-maximize"
              onClick={(e) => { e.stopPropagation(); handleMaximize(); }}
              title={isMaximized ? "Restore" : "Maximize"}
            />
          </div>
        )}
      </div>

      <div className="title-bar-center">
        <TabBar />
        {hasTabs && (
          <button
            className="close-all-tabs-btn"
            onClick={(e) => { e.stopPropagation(); closeAllTabs(); }}
            onMouseDown={(e) => e.stopPropagation()}
            title="Close All Tabs"
          >
            <XCircle size={14} />
          </button>
        )}
      </div>

      <div className="title-bar-right">
        {activePath && (
          <div className="title-actions">
            {/* Find in the document (Ctrl/Cmd+F) */}
            <button
              className="title-action-btn"
              onClick={(e) => {
                e.stopPropagation();
                openFind();
              }}
              onMouseDown={(e) => e.stopPropagation()}
              disabled={!!loadError}
              title={`Find (${modKey}F)`}
            >
              <SearchIcon size={14} />
            </button>

            {/* Readability Settings */}
            <button
              className={`title-action-btn ${isReadabilityOpen ? 'active' : ''}`}
              onClick={(e) => { e.stopPropagation(); setReadabilityOpen(!isReadabilityOpen); }}
              onMouseDown={(e) => e.stopPropagation()}
              title="Readability Settings"
            >
              <Type size={14} />
            </button>

            {/* Earlier versions */}
            <button
              className="title-action-btn"
              onClick={(e) => { e.stopPropagation(); setHistoryPath(activePath); }}
              onMouseDown={(e) => e.stopPropagation()}
              disabled={!!loadError}
              title="Version History"
            >
              <History size={14} />
            </button>

            {/* Save As */}
            <button
              className="title-action-btn"
              onClick={(e) => { e.stopPropagation(); onSaveAs(); }}
              onMouseDown={(e) => e.stopPropagation()}
              disabled={isSaving || !!loadError}
              title={`Save As (${isMac ? '⇧⌘S' : 'Ctrl+Shift+S'})`}
            >
              <Save size={14} />
            </button>

            <ExportMenu onPrint={onPrint} />

            {/* WYSIWYG / markdown source */}
            {isEditing && isMarkdownPath(activePath) && (
              <button
                className={`title-action-btn ${isSource ? 'active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  // The other editor starts from the store, so hand over the last keystrokes first.
                  flushEditor();
                  setEditorMode(isSource ? 'wysiwyg' : 'source');
                }}
                onMouseDown={(e) => e.stopPropagation()}
                aria-pressed={isSource}
                title={`${isSource ? 'Rich Text Editor' : 'Markdown Source'} (${modKey}/)`}
              >
                <Code2 size={14} />
              </button>
            )}

            {/* Edit / Read View Toggle */}
            <button
              className={`title-action-btn ${isEditing ? 'active' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                if (isEditing) {
                  onDone();
                } else {
                  onEdit();
                }
              }}
              onMouseDown={(e) => e.stopPropagation()}
              disabled={!!loadError && !isEditing}
              title={isEditing ? `Reading View (${modKey}E)` : `Editing View (${modKey}E)`}
            >
              {isEditing ? <BookOpen size={14} /> : <Edit3 size={14} />}
            </button>
          </div>
        )}

        {!isMac && (
          <div className="window-controls">
            <button
              className="title-bar-button"
              onClick={(e) => { e.stopPropagation(); handleMinimize(); }}
              onMouseDown={(e) => e.stopPropagation()}
              title="Minimize"
            >
              <Minus size={14} />
            </button>
            <button
              className="title-bar-button"
              onClick={(e) => { e.stopPropagation(); handleMaximize(); }}
              onMouseDown={(e) => e.stopPropagation()}
              title={isMaximized ? "Restore" : "Maximize"}
            >
              {isMaximized ? <Copy size={12} /> : <Square size={12} />}
            </button>
            <button
              className="title-bar-button close"
              onClick={(e) => { e.stopPropagation(); handleClose(); }}
              onMouseDown={(e) => e.stopPropagation()}
              title="Close"
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
