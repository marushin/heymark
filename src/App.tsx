import React, { useState, useEffect } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useShallow } from "zustand/react/shallow";
import { useVaultStore } from "./store/useVaultStore";
import { MarkdownViewer } from "./components/MarkdownViewer";
import { MarkdownEditor } from "./components/MarkdownEditor";
import { PlainTextEditor } from "./components/PlainTextEditor";
import { TitleBar } from "./components/TitleBar";
import { SettingsModal } from "./components/SettingsModal";
import { LeftRibbon } from "./components/LeftRibbon";
import { Footer } from "./components/Footer";
import { ViewerSettingsOverlay } from "./components/ViewerSettingsOverlay";
import { ConfirmModal } from "./components/ConfirmModal";
import { ConflictModal } from "./components/ConflictModal";
import { HistoryModal } from "./components/HistoryModal";
import { ExplorerView } from "./components/ExplorerView";
import { SearchView } from "./components/SearchView";
import { BookmarksView } from "./components/BookmarksView";
import { FindBar } from "./components/FindBar";
import { QuickOpen } from "./components/QuickOpen";
import { SidePanel } from "./components/SidePanel";
import { Toasts } from "./components/Toasts";
import { ErrorBoundary } from "./components/ErrorBoundary";
import sidebarLogo from "./assets/sidebar-logo.webp";
import { useAppEvents, openInitialArgs } from "./hooks/useAppEvents";
import { isMarkdownPath } from "./lib/pathUtils";
import { useKeyBindings } from "./hooks/useKeyBindings";

const FILE_FILTERS = [
  { name: 'Markdown', extensions: ['md'] },
  { name: 'Text', extensions: ['txt'] },
  { name: 'JSON', extensions: ['json'] },
];

const store = useVaultStore.getState;
const activePathOf = () => store().tabs[store().activeTabIndex] ?? null;

const handleOpenVault = async () => {
  const selected = await open({ directory: true, multiple: false });
  if (typeof selected === 'string') await store().setVaultPath(selected);
};

const handleNewFile = async () => {
  try {
    const selected = await save({
      title: "Create New File",
      filters: FILE_FILTERS,
      defaultPath: store().vaultPaths[0] || undefined,
    });
    if (selected) await store().createNewFile(selected);
  } catch (e) {
    console.error("Failed to open save dialog or create file:", e);
  }
};

const handleOpenFile = async () => {
  const selected = await open({
    directory: false,
    multiple: true,
    filters: [{ name: 'All Supported', extensions: ['md', 'txt', 'json', 'svg'] }, ...FILE_FILTERS],
  });
  for (const path of selected ?? []) await store().safeSetFile(path);
};

const handleDone = () => { void store().setEditing(false); };
const handlePrint = () => window.print();

const App: React.FC = () => {
  const [isSaving, setIsSaving] = useState(false);
  const { activePath, isEditing, editorMode, editSession, sidebarView, isCollapsed, showSidebarLogo, sidePanel } =
    useVaultStore(useShallow((s) => ({
      activePath: s.tabs[s.activeTabIndex] ?? null,
      isEditing: s.isEditing,
      editorMode: s.editorMode,
      editSession: s.editSession,
      sidebarView: s.sidebarView,
      isCollapsed: s.isSidebarCollapsed,
      showSidebarLogo: s.showSidebarLogo,
      sidePanel: s.sidePanel,
    })));

  useAppEvents();

  const handleSave = async () => {
    setIsSaving(true);
    const ok = await store().saveActiveFile();
    if (ok) {
      await store().setEditing(false);
    } else if (!store().conflict && !store().confirmModal.isOpen) {
      store().showConfirm({
        title: "저장 실패",
        message: `${activePathOf() ?? ""} 파일을 저장하지 못했습니다. 편집 내용은 그대로 유지됩니다.`,
      });
    }
    // Brief delay to show "Saving..." effect; leaving edit mode must not wait for it (F-05)
    setTimeout(() => setIsSaving(false), 400);
  };

  const handleSaveAs = async () => {
    try {
      const selected = await save({
        title: "Save As",
        filters: [...FILE_FILTERS, { name: 'All Files', extensions: ['md', 'txt', 'json', 'svg'] }],
        defaultPath: activePathOf() || store().vaultPaths[0] || undefined,
      });
      if (selected) {
        setIsSaving(true);
        const ok = await store().saveActiveFileAs(selected);
        if (ok) await store().setEditing(false);
        setTimeout(() => setIsSaving(false), 400);
      }
    } catch (e) {
      console.error("Failed to save as:", e);
    }
  };

  useKeyBindings({
    onSave: handleSave,
    onSaveAs: handleSaveAs,
    onDone: handleDone,
    onNewFile: handleNewFile,
    onPrint: handlePrint,
    isSaving,
  });

  useEffect(() => {
    // Restore the previous session first, then open files passed on the command line (F-07).
    // `initialize` is idempotent, so StrictMode double-invocation is harmless.
    store().initialize()
      .catch((e) => console.error("Initialization failed:", e))
      .finally(() => { void openInitialArgs(); });
  }, []);

  useEffect(() => {
    // Apply initial skin and theme from store
    const { skin, theme } = store();
    document.documentElement.setAttribute('data-skin', skin);
    document.documentElement.setAttribute('data-theme', theme);
  }, []);

  const toggleSidebar = () => store().setSidebarCollapsed(!isCollapsed);
  const useSource = !isMarkdownPath(activePath) || editorMode === 'source';

  return (
    <>
      <TitleBar
        onSave={handleSave}
        onSaveAs={handleSaveAs}
        onDone={handleDone}
        onEdit={() => { void store().setEditing(true); }}
        onPrint={handlePrint}
        isSaving={isSaving}
      />
      <div className="layout-container">
        <LeftRibbon />

        {/* Sidebar */}
        <aside className={`sidebar ${isCollapsed ? 'collapsed' : ''}`}>
          {!isCollapsed && (
            <div className="sidebar-content">
              {sidebarView === 'explorer' && (
                <ExplorerView
                  handleNewFile={handleNewFile}
                  handleOpenFile={handleOpenFile}
                  handleOpenVault={handleOpenVault}
                  handleResetExplorer={store().resetExplorer}
                />
              )}
              {sidebarView === 'search' && <SearchView />}
              {sidebarView === 'bookmarks' && <BookmarksView />}
            </div>
          )}
          {!isCollapsed && showSidebarLogo && (
            <div className="sidebar-brand-mark">
              <img src={sidebarLogo} alt="" />
            </div>
          )}
        </aside>

        <div
          className={`sidebar-toggle-handle ${isCollapsed ? 'collapsed' : ''}`}
          onClick={toggleSidebar}
          title={isCollapsed ? "Expand Sidebar" : "Collapse Sidebar"}
        >
          {isCollapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
        </div>

        {/* Main Viewer */}
        <main className="main-viewer">
          <FindBar />
          <section className={`viewer-content ${isEditing ? 'editing' : ''}`}>
            <ErrorBoundary key={`${activePath}:${isEditing}:${editSession}`}>
              {isEditing ? (
                useSource
                  ? <PlainTextEditor key={`source:${editSession}`} />
                  : <MarkdownEditor key={`wysiwyg:${editSession}`} />
              ) : (
                <div className="markdown-container">
                  <MarkdownViewer />
                </div>
              )}
            </ErrorBoundary>
          </section>
        </main>
        {sidePanel && <SidePanel />}
      </div>
      <Footer />
      <ViewerSettingsOverlay />
      <SettingsModal />
      <HistoryModal />
      <QuickOpen />
      <ConflictModal />
      <ConfirmModal />
      <Toasts />
    </>
  );
};

export default App;
