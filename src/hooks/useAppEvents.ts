import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useVaultStore } from "../store/useVaultStore";
import { DragDropPayload, FsChange, OpenFilePayload } from "../types/tauri";
import { isImageFile, isSupportedFile, parentDirOf } from "../lib/pathUtils";

/** Wait for session restoration; a failed restore must not block opening files. */
const waitForInit = async () => {
  try {
    await useVaultStore.getState().initialize();
  } catch (e) {
    console.error("Initialization failed:", e);
  }
};

/**
 * Open the files the app was launched with (explorer double-click, file association).
 * Runs after `initialize`, otherwise the restored session overwrites them (F-07).
 */
export const openInitialArgs = async (): Promise<void> => {
  await waitForInit();
  try {
    const args = await invoke<string[]>("get_initial_args");
    for (const arg of args) {
      if (isSupportedFile(arg)) {
        await useVaultStore.getState().safeSetFile(arg);
      }
    }
  } catch (e) {
    console.error("Failed to get initial args:", e);
  }
};

export const useAppEvents = () => {
  useEffect(() => {
    // Listen for files opened while app is running (e.g., from second instance).
    // Files are opened one after another and through safeSetFile, so an edit in progress is
    // saved to its own file first (F-01, F-07).
    const unlistenOpenFile = listen<OpenFilePayload>("open-file", async (event) => {
      await waitForInit();
      for (const path of event.payload) {
        if (isSupportedFile(path)) {
          await useVaultStore.getState().safeSetFile(path);
        }
      }
    });

    // Listen for drag and drop
    // In Tauri v2, the payload for tauri://drag-drop is { paths: string[], position: {x,y} }
    const unlistenDrop = listen<DragDropPayload>("tauri://drag-drop", async (event) => {
      const { paths } = event.payload;
      if (!paths || paths.length === 0) return;
      await waitForInit();

      for (const path of paths) {
        const store = useVaultStore.getState();
        if (store.isEditing && isImageFile(path)) {
          // OS file drops never reach the webview's HTML5 drop event (dragDropEnabled),
          // so hand the image to the editor (F-15).
          window.dispatchEvent(new CustomEvent("heymark:insert-image", { detail: path }));
        } else if (isSupportedFile(path)) {
          await store.safeSetFile(path);
        } else {
          try {
            const info = await invoke<{ is_dir: boolean }>("path_info", { path });
            if (info.is_dir) {
              await store.setVaultPath(path);
            }
          } catch (e) {
            console.error("Failed to check directory status for dropped path:", e);
          }
        }
      }
    });

    // Save before the window closes or the app quits (F-13). The default close is always
    // cancelled and done here instead: an error while saving must not leave a window that
    // cannot be closed, and must not close it either without the user knowing.
    const appWindow = getCurrentWindow();
    const leave = (proceed: () => Promise<void>) =>
      useVaultStore.getState().leaveSafely(async () => {
        // A key typed just before closing is still waiting to be stored.
        await useVaultStore.getState().flushApiKeys().catch((e) => console.error("Failed to store API keys:", e));
        await proceed();
      }).catch((e) => {
        console.error("Failed to save before closing:", e);
        useVaultStore.getState().showConfirm({
          title: "저장 실패",
          message: "편집 중인 파일을 저장하지 못했습니다. 지금 닫으면 변경 내용이 사라집니다.",
          confirmLabel: "다시 시도",
          onConfirm: () => { void leave(proceed); },
          onDiscard: () => { void proceed(); },
        });
      });
    const unlistenClose = appWindow.onCloseRequested((event) => {
      event.preventDefault();
      void leave(() => appWindow.destroy());
    });
    const unlistenQuit = listen("heymark:quit-requested", () => {
      void leave(() => invoke("exit_app"));
    });

    const unlistenChanges = listen<FsChange[]>("fs-changed", (event) => {
      useVaultStore.getState().handleFsChanges(event.payload);
    });

    // Watch the vaults, and the folders of open files outside them.
    let watched = "";
    let unwatchable: string[] = [];
    const updateWatch = () => {
      const { vaultPaths, tabs } = useVaultStore.getState();
      const inVault = (path: string) => vaultPaths.some((v) => path.startsWith(v));
      const folders = new Set(tabs.filter((t) => !inVault(t)).map(parentDirOf).filter((d): d is string => !!d));
      const targets = [
        ...vaultPaths.map((path) => ({ path, recursive: true })),
        ...[...folders].map((path) => ({ path, recursive: false })),
      ];
      const key = JSON.stringify(targets);
      if (key === watched) return;
      watched = key;
      invoke<string[]>("watch_paths", { targets })
        .then((failed) => { unwatchable = failed ?? []; })
        .catch((e) => {
          unwatchable = vaultPaths;
          console.error("Failed to watch folders:", e);
        });
    };
    const unsubscribe = useVaultStore.subscribe((s, prev) => {
      if (s.vaultPaths !== prev.vaultPaths || s.tabs !== prev.tabs) updateWatch();
    });
    void waitForInit().then(updateWatch);

    // Some network drives do not report changes, so also look when the user comes back.
    const onFocus = () => {
      const s = useVaultStore.getState();
      void s.checkActiveFile();
      if (unwatchable.length > 0) void s.refreshVault();
    };
    const onBlur = () => {
      const s = useVaultStore.getState();
      if (s.isEditing && !s.conflict && !s.saveError) void s.flushPendingSave();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);

    return () => {
      unlistenOpenFile.then(u => u());
      unlistenDrop.then(u => u());
      unlistenClose.then(u => u());
      unlistenQuit.then(u => u());
      unlistenChanges.then(u => u());
      unsubscribe();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
};
