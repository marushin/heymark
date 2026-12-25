import { StateCreator } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { DiskDocument, DocMeta, FileLinks, FileNode, FsChange } from "../types/tauri";
import { VaultState } from "./useVaultStore";
import { setStoreValue } from "../lib/tauriStore";
import { encodeLinkPath, isSupportedFile } from "../lib/pathUtils";
import { enqueue, metaOf, readDocument, writeDocument } from "../lib/documents";
import { flushEditor, detachView } from "../lib/editorBridge";
import { flattenFiles, resolveLink, rewriteLinks, samePath } from "../lib/links";

export interface Vault {
  path: string;
  name: string;
  tree: FileNode[];
}

export interface Conflict {
  path: string;
  kind: 'changed' | 'deleted';
  diskContent: string;
}

/** Where to go once `path` is on screen. */
export interface PendingTarget {
  path: string;
  anchor?: string;
  find?: { query: string; occurrence: number };
}

export interface FileSlice {
  vaultPaths: string[]; // List of root paths
  vaults: Vault[];      // Detailed vault info including trees
  tabs: string[];
  activeTabIndex: number;
  fileContent: string;
  /** Set when the active file could not be read. Editing and Save As are blocked while set. */
  loadError: string | null;
  /** Last save failure (auto-save included), cleared by the next successful save. */
  saveError: string | null;
  searchQuery: string;
  isEditing: boolean;
  editContent: string;
  /** The file the edit buffer belongs to. Saves always go here, never to "the active tab". */
  editPath: string | null;
  /** Text of the edit buffer as it was last read or saved. Equal to `editContent` = nothing to save. */
  editBase: string;
  editMeta: DocMeta | null;
  /** The file on screen; null while it is loading or unreadable. */
  docMeta: DocMeta | null;
  /** Changes when the editor must be rebuilt with new content. */
  editSession: number;
  conflict: Conflict | null;
  pendingTarget: PendingTarget | null;

  setVaultPath: (path: string) => Promise<void>;
  removeVault: (path: string) => Promise<void>;
  setActiveFile: (path: string) => Promise<void>;
  safeSetFile: (path: string) => Promise<void>;
  setActiveTab: (index: number) => Promise<void>;
  closeTab: (index: number) => Promise<void>;
  safeSetTab: (index: number) => Promise<void>;
  safeCloseTab: (index: number) => Promise<void>;
  refreshVault: () => Promise<void>;
  _loadContent: (path: string) => Promise<void>;
  setSearchQuery: (query: string) => void;
  setEditing: (editing: boolean) => Promise<void>;
  updateEditContent: (content: string) => void;
  saveActiveFile: () => Promise<boolean>;
  saveActiveFileAs: (path: string) => Promise<boolean>;
  flushPendingSave: () => Promise<boolean>;
  createNewFile: (path: string) => Promise<void>;
  closeAllTabs: () => Promise<void>;
  resetExplorer: () => Promise<void>;
  handleImageUpload: (fileOrPath: File | string) => Promise<string | null>;
  openAt: (path: string, target?: Omit<PendingTarget, 'path'>) => Promise<void>;
  clearPendingTarget: () => void;
  resolveConflict: (choice: 'mine' | 'disk' | 'later') => Promise<void>;
  toggleTask: (line: number) => Promise<void>;
  replaceContent: (content: string) => Promise<boolean>;
  convertToUtf8: () => Promise<void>;
  reloadActiveFile: () => Promise<void>;
  createFileIn: (dir: string, name: string) => Promise<boolean>;
  createFolderIn: (dir: string, name: string) => Promise<boolean>;
  renamePath: (from: string, to: string) => Promise<boolean>;
  trashPath: (path: string) => Promise<boolean>;
  reopenClosedTab: () => Promise<void>;
  cycleTab: (delta: 1 | -1) => Promise<void>;
  /** Save, then run `proceed` (close the window, quit). Asks the user if saving fails. */
  leaveSafely: (proceed: () => Promise<void>) => Promise<boolean>;
  /** Compare the open file with the disk and take over changes made elsewhere. */
  checkActiveFile: () => Promise<void>;
  handleFsChanges: (changes: FsChange[]) => void;
}

let autoSaveTimeout: ReturnType<typeof setTimeout> | null = null;
// Incremented for every load / tab reset so a slow, superseded read can be recognised and dropped.
let loadSeq = 0;

// The file a superseded load can be told apart from: clicking the active tab cancels it.
let loadingPath: string | null = null;
let refreshTimeout: ReturnType<typeof setTimeout> | null = null;
// What the user was doing when a dialog about the edit buffer came up. Runs once it is settled.
let resume: (() => Promise<void>) | null = null;
// "Later" in the conflict dialog: auto-save leaves this file alone until an explicit save.
let deferredPath: string | null = null;
let conflictMeta: DocMeta | null = null;
let closedTabs: string[] = [];

const TASK_RE = /^(\s*(?:>\s?)*\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]/;
const INVALID_NAME_RE = /[\\/:*?"<>|\u0000-\u001f]/;

const clearAutoSave = () => {
  if (autoSaveTimeout) {
    clearTimeout(autoSaveTimeout);
    autoSaveTimeout = null;
  }
};

const childPath = (dir: string, name: string) =>
  `${dir.replace(/[/\\]$/, "")}${dir.includes("\\") ? "\\" : "/"}${name}`;

/** `path` after `from` (a file or folder) was renamed to `to`. */
const movedPath = (path: string, from: string, to: string): string => {
  if (samePath(path, from)) return to;
  const head = path.slice(0, from.length);
  return samePath(head, from) && /^[/\\]/.test(path.slice(from.length)) ? to + path.slice(from.length) : path;
};

type SaveResult = 'ok' | 'failed' | 'asked'; // asked: a dialog about it is open

export const createFileSlice: StateCreator<VaultState, [], [], FileSlice> = (set, get) => {
  const activePathOf = () => get().tabs[get().activeTabIndex] as string | undefined;

  const persist = async (key: string, value: unknown) => {
    try {
      await setStoreValue(key, value);
    } catch (error) {
      console.error(`Failed to persist ${key}:`, error);
    }
  };

  /** Replace the edit buffer. The editor on screen still holds the old text, so stop listening to it. */
  const resetBuffer = (path: string, content: string, meta: DocMeta) => {
    detachView();
    clearAutoSave();
    set((s) => ({
      editContent: content,
      editBase: content,
      editMeta: meta,
      editSession: s.editSession + 1,
      ...(activePathOf() === path ? { fileContent: content, docMeta: meta } : {}),
    }));
  };

  /** The edited file is not what we last read. Take it over if there is nothing to lose, else ask. */
  const reconcile = async (path: string): Promise<SaveResult> => {
    let disk: DiskDocument | null = null;
    try {
      disk = await readDocument(path);
    } catch (error) {
      const info = await invoke<{ exists: boolean }>("path_info", { path });
      if (info.exists) {
        set({ saveError: `${path}: ${String(error)}` });
        return 'failed';
      }
    }
    flushEditor();
    const { isEditing, editPath, editContent, editBase, editMeta } = get();
    if (!isEditing || editPath !== path) return 'ok';
    if (disk && disk.version === editMeta?.version) return 'ok';
    if (disk && disk.content === editContent) {
      set({ editBase: editContent, editMeta: metaOf(disk) });
      return 'ok';
    }
    if (disk && editContent === editBase) {
      resetBuffer(path, disk.content, metaOf(disk));
      return 'ok';
    }
    conflictMeta = disk && metaOf(disk);
    clearAutoSave();
    set({ conflict: { path, kind: disk ? 'changed' : 'deleted', diskContent: disk?.content ?? "" } });
    return 'asked';
  };

  const askForUtf8 = (path: string) => {
    get().showConfirm({
      title: "UTF-8로 저장할까요?",
      message: `${path} 파일의 인코딩으로는 저장할 수 없는 글자(이모지 등)가 있습니다. UTF-8로 바꾸면 그대로 저장됩니다.`,
      confirmLabel: "UTF-8로 저장",
      onConfirm: () => {
        const { editPath, editMeta } = get();
        if (editPath !== path || !editMeta) return;
        set({ editMeta: { ...editMeta, encoding: "utf-8" } });
        void continueAfterSave();
      },
    });
  };

  /** Write the buffer to its own file once, if it differs from what is there. */
  const saveOnce = (options: { force?: boolean; alwaysSnapshot?: boolean } = {}): Promise<SaveResult> =>
    enqueue(async () => {
      const { isEditing, editPath: path, editContent: content, editBase, editMeta: meta, conflict } = get();
      if (!isEditing || !path) return 'ok';
      if (conflict) return 'asked';
      if (content === editBase && !options.force) {
        if (get().saveError) set({ saveError: null });
        return 'ok';
      }
      try {
        const outcome = await writeDocument(path, content, {
          expected: meta?.version,
          encoding: meta?.encoding,
          crlf: meta?.crlf,
          alwaysSnapshot: options.alwaysSnapshot,
        });
        if (outcome.status === "unencodable") {
          set({ saveError: `${path}: 이 인코딩으로 저장할 수 없는 글자가 있습니다.` });
          askForUtf8(path);
          return 'asked';
        }
        if (outcome.status !== "saved") return await reconcile(path);

        const saved: DocMeta = {
          encoding: meta?.encoding ?? "utf-8",
          crlf: meta?.crlf ?? false,
          version: outcome.version,
        };
        set({
          saveError: null,
          ...(get().editPath === path ? { editBase: content, editMeta: saved } : {}),
          // Only refresh the displayed content if the saved file is the one on screen.
          ...(activePathOf() === path ? { fileContent: content, docMeta: saved } : {}),
        });
        return 'ok';
      } catch (error) {
        console.error("Failed to save file:", error);
        set({ saveError: `${path}: ${String(error)}` });
        return 'failed';
      }
    });

  /** Save, and save again if something was typed while the write was running. */
  const saveAll = async (): Promise<SaveResult> => {
    deferredPath = null;
    for (;;) {
      flushEditor();
      clearAutoSave();
      const result = await saveOnce();
      if (result !== 'ok') return result;
      flushEditor();
      if (!get().isEditing || get().editContent === get().editBase) {
        clearAutoSave();
        return 'ok';
      }
    }
  };

  /** Go on with what a dialog interrupted, or just save if nothing was. */
  const continueAfterSave = async () => {
    const next = resume;
    resume = null;
    if (next) await next();
    else await saveAll();
  };

  const endEditing = () => {
    set({ isEditing: false, editPath: null, editMeta: null, conflict: null });
  };

  /** Ask the user what to do when the edit buffer could not be written. */
  const showSaveFailure = (path: string, proceed: () => Promise<void>) => {
    get().showConfirm({
      title: "저장 실패",
      message: `${path} 파일을 저장하지 못했습니다. 다시 시도하거나, 변경 내용을 버리고 계속할 수 있습니다.`,
      confirmLabel: "다시 시도",
      onConfirm: () => {
        // Retry: run the whole guarded transition again (save first, then proceed).
        void transition(proceed);
      },
      onDiscard: () => {
        clearAutoSave();
        if (get().editPath === path) endEditing();
        void proceed();
      },
    });
  };

  /**
   * Flush the edit buffer to its own file, end the edit session, then run `proceed`.
   * If the write fails nothing is discarded: a dialog is shown instead and `proceed` only
   * runs once the user has settled it (returns false).
   */
  const transition = async (proceed: () => Promise<void>): Promise<boolean> => {
    clearAutoSave();
    if (get().isEditing) {
      const path = get().editPath ?? "";
      const result = await saveAll();
      if (result === 'asked') {
        resume = async () => { await transition(proceed); };
        return false;
      }
      if (result === 'failed') {
        showSaveFailure(path, proceed);
        return false;
      }
      if (get().editPath === path) endEditing();
    }
    await proceed();
    return true;
  };

  /** Change the displayed file while reading (task checkbox, restore, encoding). */
  const rewriteViewed = (
    change: (content: string) => string | null,
    options: { encoding?: string; alwaysSnapshot?: boolean } = {}
  ): Promise<boolean> =>
    enqueue(async () => {
      const path = activePathOf();
      const { docMeta, fileContent, showToast } = get();
      if (!path || !docMeta) return false;
      const content = change(fileContent);
      if (content === null) return false;
      const encoding = options.encoding ?? docMeta.encoding;
      try {
        const outcome = await writeDocument(path, content, {
          expected: docMeta.version,
          encoding,
          crlf: docMeta.crlf,
          alwaysSnapshot: options.alwaysSnapshot,
        });
        if (outcome.status === "saved") {
          if (activePathOf() === path) {
            set({ fileContent: content, docMeta: { ...docMeta, encoding, version: outcome.version } });
          }
          return true;
        }
        if (outcome.status === "unencodable") {
          showToast("이 파일의 인코딩으로 저장할 수 없는 글자가 있습니다. 먼저 UTF-8로 바꿔 주세요.", 'error');
          return false;
        }
        showToast("파일이 다른 곳에서 바뀌어 다시 불러왔습니다. 한 번 더 시도해 주세요.", 'error');
        await get()._loadContent(path);
      } catch (error) {
        showToast(`저장하지 못했습니다. ${String(error)}`, 'error');
      }
      return false;
    });

  const isInside = (path: string, parent: string) => movedPath(path, parent, "\0") !== path;

  /** Point links at the new location after `from` became `to`. `files` is the list from before. */
  const updateLinks = async (from: string, to: string, files: string[]): Promise<number> => {
    const roots = get().vaultPaths;
    const moved = (p: string) => movedPath(p, from, to);
    const scanned = (await invoke<FileLinks[]>("scan_links", { roots })) ?? [];
    let changed = 0;
    for (const { path, links } of scanned) {
      const oldPath = movedPath(path, to, from);
      const affected = oldPath !== path || links.some((l) => {
        const target = resolveLink(l.target, l.kind, oldPath, files, roots).path;
        return target !== null && moved(target) !== target;
      });
      if (!affected) continue;
      const doc = await readDocument(path);
      const content = rewriteLinks(doc.content, oldPath, path, moved, files, roots);
      if (content === doc.content) continue;
      const outcome = await writeDocument(path, content, {
        expected: doc.version,
        encoding: doc.encoding,
        crlf: doc.crlf,
        alwaysSnapshot: true,
      });
      if (outcome.status === "saved") changed++;
    }
    return changed;
  };

  return {
  vaultPaths: [],
  vaults: [],
  tabs: [],
  activeTabIndex: -1,
  fileContent: "",
  loadError: null,
  saveError: null,
  searchQuery: "",
  isEditing: false,
  editContent: "",
  editPath: null,
  editBase: "",
  editMeta: null,
  docMeta: null,
  editSession: 0,
  conflict: null,
  pendingTarget: null,

  setVaultPath: async (path) => {
    if (get().vaultPaths.includes(path)) return;

    try {
      const tree = await invoke<FileNode[]>("open_vault", { path });
      if (get().vaultPaths.includes(path)) return;
      const name = path.split(/[/\\]/).filter(Boolean).pop() || path;
      set((s) => ({ vaultPaths: [...s.vaultPaths, path], vaults: [...s.vaults, { path, name, tree }] }));
      await persist("vaultPaths", get().vaultPaths);
    } catch (error) {
      console.error("Failed to open vault:", error);
      get().showToast(`폴더를 열지 못했습니다. ${String(error)}`, 'error');
    }
  },

  removeVault: async (path) => {
    const { vaultPaths, vaults } = get();
    const newVaultPaths = vaultPaths.filter(p => p !== path);
    const newVaults = vaults.filter(v => v.path !== path);

    await setStoreValue("vaultPaths", newVaultPaths);
    set({ vaultPaths: newVaultPaths, vaults: newVaults });
  },

  setActiveFile: async (path) => {
    // Update `tabs` synchronously, before any await, so concurrent opens each see the
    // tabs the previous call added (F-07).
    if (!get().tabs.includes(path)) {
      set({ tabs: [...get().tabs, path] });
    }
    try {
      await setStoreValue("tabs", get().tabs);
    } catch (error) {
      console.error("Failed to persist tabs:", error);
    }
    await get()._loadContent(path);
  },

  safeSetFile: async (path: string) => {
    if (path === activePathOf() && !get().loadError) {
      // Coming back to the file on screen cancels a slow load of another one.
      if (loadingPath !== null && loadingPath !== path) {
        loadSeq++;
        loadingPath = null;
      }
      return;
    }
    await transition(() => get().setActiveFile(path));
  },

  setActiveTab: async (index) => {
    const { tabs } = get();
    if (index < 0 || index >= tabs.length) return;
    await get()._loadContent(tabs[index]);
  },

  // The tab index is computed when the read completes, not when it starts, so closing or
  // opening tabs while a slow read is in flight cannot point it at a different tab (F-07).
  _loadContent: async (path: string) => {
    const seq = ++loadSeq;
    loadingPath = path;
    let doc: DiskDocument | null = null;
    let loadError: string | null = null;
    try {
      doc = await readDocument(path);
    } catch (error) {
      console.error(`Failed to read file at ${path}:`, error);
      loadError = String(error);
    }
    if (seq !== loadSeq) return;
    loadingPath = null;
    const index = get().tabs.indexOf(path);
    if (index === -1) return;
    // Never put an error message into fileContent: it could be saved over the original (F-02).
    set({
      activeTabIndex: index,
      fileContent: doc?.content ?? "",
      docMeta: doc && metaOf(doc),
      loadError,
    });
    await persist("activeTabIndex", index);
  },

  closeTab: async (index) => {
    const { tabs, activeTabIndex, setActiveTab } = get();
    const newTabs = tabs.filter((_, i) => i !== index);
    if (tabs[index]) closedTabs = [...closedTabs.filter((p) => p !== tabs[index]), tabs[index]].slice(-20);

    let newActiveIndex = activeTabIndex;
    if (index < activeTabIndex) {
      newActiveIndex = activeTabIndex - 1;
    } else if (index === activeTabIndex) {
      newActiveIndex = Math.min(newTabs.length - 1, activeTabIndex);
    }

    await setStoreValue("tabs", newTabs);
    await setStoreValue("activeTabIndex", newActiveIndex);

    if (newTabs.length === 0) {
      loadSeq++;
      set({ tabs: [], activeTabIndex: -1, fileContent: "", docMeta: null, loadError: null });
    } else if (index === activeTabIndex) {
      // Blank until the next file is read, so the closed file's text cannot be edited as its own.
      set({ tabs: newTabs, activeTabIndex: newActiveIndex, fileContent: "", docMeta: null, loadError: null });
      await setActiveTab(newActiveIndex);
    } else {
      // The displayed file did not change; only its index moved.
      set({ tabs: newTabs, activeTabIndex: newActiveIndex });
    }
  },

  safeSetTab: async (index: number) => {
    const { tabs, safeSetFile } = get();
    if (index < 0 || index >= tabs.length) return;
    await safeSetFile(tabs[index]);
  },

  safeCloseTab: async (index: number) => {
    const { tabs, isEditing, editPath } = get();
    const path = tabs[index];
    if (path === undefined) return;

    const closeByPath = async () => {
      const i = get().tabs.indexOf(path);
      if (i !== -1) await get().closeTab(i);
    };

    if (isEditing && path === editPath) {
      await transition(closeByPath);
    } else {
      await closeByPath();
    }
  },

  closeAllTabs: async () => {
    const { tabs } = get();
    if (tabs.length === 0) return;

    await transition(async () => {
      loadSeq++;
      await setStoreValue("tabs", []);
      await setStoreValue("activeTabIndex", -1);
      set({
        tabs: [],
        activeTabIndex: -1,
        fileContent: "",
        docMeta: null,
        loadError: null,
        isEditing: false,
        editContent: "",
        editPath: null,
        editBase: "",
        editMeta: null,
      });
    });
  },

  resetExplorer: async () => {
    const { tabs, vaultPaths } = get();

    if (tabs.length === 0 && vaultPaths.length === 0) return;

    await transition(async () => {
      loadSeq++;
      await setStoreValue("tabs", []);
      await setStoreValue("activeTabIndex", -1);
      await setStoreValue("vaultPaths", []);
      set({
        tabs: [],
        activeTabIndex: -1,
        vaultPaths: [],
        vaults: [],
        fileContent: "",
        docMeta: null,
        loadError: null,
        isEditing: false,
        editContent: "",
        editPath: null,
        editBase: "",
        editMeta: null,
      });
    });
  },

  refreshVault: async () => {
    const { vaultPaths } = get();
    if (vaultPaths.length === 0) return;

    const trees = await Promise.all(vaultPaths.map(async (path) => {
      try {
        return await invoke<FileNode[]>("open_vault", { path });
      } catch (error) {
        console.error(`Failed to refresh ${path}:`, error);
        return null;
      }
    }));
    // A vault that cannot be read right now (drive offline) keeps the tree it had.
    set((s) => ({
      vaults: s.vaultPaths.map((path) => {
        const i = vaultPaths.indexOf(path);
        const old = s.vaults.find((v) => v.path === path);
        const name = path.split(/[/\\]/).filter(Boolean).pop() || path;
        return { path, name, tree: (i >= 0 ? trees[i] : null) ?? old?.tree ?? [] };
      }),
    }));
  },

  setSearchQuery: (query) => set({ searchQuery: query }),

  setEditing: async (editing) => {
    if (editing) {
      const { isEditing, docMeta, fileContent } = get();
      const path = activePathOf();
      if (isEditing || !path || !docMeta) return;
      set((s) => ({
        isEditing: true,
        editContent: fileContent,
        editBase: fileContent,
        editMeta: docMeta,
        editPath: path,
        editSession: s.editSession + 1,
      }));
      return;
    }
    if (get().isEditing) await transition(async () => {});
  },

  updateEditContent: (content) => {
    // Ignore late emissions from an editor that is already gone, and no-op changes.
    const state = get();
    if (!state.isEditing || content === state.editContent) return;
    set({ editContent: content });
    clearAutoSave();
    if (state.conflict || deferredPath === state.editPath) return;
    autoSaveTimeout = setTimeout(() => {
      autoSaveTimeout = null;
      void saveOnce();
    }, 1000);
  },

  saveActiveFile: async () => (await saveAll()) === 'ok',

  flushPendingSave: async () => {
    if (!get().isEditing) return true;
    return (await saveAll()) === 'ok';
  },

  leaveSafely: (proceed) => transition(proceed),

  saveActiveFileAs: async (path: string) => {
    flushEditor();
    clearAutoSave();
    return enqueue(async () => {
      const { isEditing, editContent, fileContent, docMeta, editMeta } = get();
      const source = isEditing ? editMeta : docMeta;
      if (!source) return false;
      // Reading mode saves the displayed file; editing mode saves the edit buffer (F-03).
      const content = isEditing ? editContent : fileContent;
      try {
        let encoding = source.encoding;
        const write = () => writeDocument(path, content, { encoding, crlf: source.crlf, alwaysSnapshot: true });
        let outcome = await write();
        if (outcome.status === "unencodable") {
          encoding = "utf-8";
          outcome = await write();
        }
        if (outcome.status !== "saved") throw new Error(outcome.status);
        const meta: DocMeta = { encoding, crlf: source.crlf, version: outcome.version };
        loadSeq++;
        set((s) => {
          const tabs = s.tabs.includes(path) ? s.tabs : [...s.tabs, path];
          return {
            tabs,
            activeTabIndex: tabs.indexOf(path),
            fileContent: content,
            docMeta: meta,
            loadError: null,
            saveError: null,
            conflict: null,
            // Text typed during the write stays in the buffer and is saved to the new file.
            ...(s.isEditing ? { editPath: path, editBase: content, editMeta: meta } : {}),
          };
        });
        await persist("tabs", get().tabs);
        await persist("activeTabIndex", get().activeTabIndex);
        void get().refreshVault();
        return true;
      } catch (error) {
        console.error("Failed to save file as:", error);
        get().showConfirm({
          title: "저장 실패",
          message: `${path} 파일을 저장하지 못했습니다.\n${String(error)}`,
        });
        return false;
      }
    });
  },

  createNewFile: async (path: string) => {
    await transition(async () => {
      try {
        // The save dialog already asked before replacing an existing file.
        await enqueue(() => writeDocument(path, "", { alwaysSnapshot: true }));
        await get().setActiveFile(path);
        if (activePathOf() === path) await get().setEditing(true);
        await get().refreshVault();
      } catch (error) {
        console.error("Failed to create new file:", error);
        get().showToast(`파일을 만들지 못했습니다. ${String(error)}`, 'error');
      }
    });
  },

  openAt: async (path, target = {}) => {
    await get().safeSetFile(path);
    if (activePathOf() === path && (target.anchor || target.find)) set({ pendingTarget: { path, ...target } });
  },
  clearPendingTarget: () => set({ pendingTarget: null }),

  resolveConflict: async (choice) => {
    const { conflict } = get();
    if (!conflict) return;
    const { path } = conflict;

    if (choice === 'later') {
      deferredPath = path;
      resume = null;
      set({ conflict: null, saveError: `${path}: 디스크의 내용이 달라 저장을 미뤘습니다.` });
      return;
    }

    if (choice === 'mine') {
      // Overwrite exactly the version the user was shown; if it changed again, ask again.
      const meta = conflictMeta ?? get().editMeta;
      if (conflictMeta) {
        set({ conflict: null, editBase: conflict.diskContent, editMeta: meta });
        await saveOnce({ force: true, alwaysSnapshot: true });
      } else {
        const { editContent, editMeta } = get();
        const outcome = await enqueue(() =>
          writeDocument(path, editContent, { encoding: editMeta?.encoding, crlf: editMeta?.crlf })
        ).catch((error) => {
          get().showToast(`저장하지 못했습니다. ${String(error)}`, 'error');
          return null;
        });
        if (outcome?.status !== "saved") return;
        const saved: DocMeta = {
          encoding: editMeta?.encoding ?? "utf-8",
          crlf: editMeta?.crlf ?? false,
          version: outcome.version,
        };
        set({
          conflict: null,
          saveError: null,
          editBase: editContent,
          editMeta: saved,
          ...(activePathOf() === path ? { fileContent: editContent, docMeta: saved } : {}),
        });
      }
      await continueAfterSave();
      return;
    }

    // Take the disk version. My text goes to the history first, so nothing is lost for good.
    flushEditor();
    try {
      await invoke("add_history", { path, content: get().editContent });
    } catch (error) {
      get().showToast(`내 편집 내용을 이력에 보관하지 못해 그대로 두었습니다. ${String(error)}`, 'error');
      return;
    }
    const next = resume;
    resume = null;
    set({ saveError: null, conflict: null });
    if (conflictMeta) {
      resetBuffer(path, conflict.diskContent, conflictMeta);
    } else {
      clearAutoSave();
      endEditing();
      if (activePathOf() === path) await get()._loadContent(path);
    }
    if (next) await next();
  },

  toggleTask: async (line) => {
    if (get().isEditing) return;
    await rewriteViewed((content) => {
      const lines = content.split("\n");
      if (!TASK_RE.test(lines[line] ?? "")) return null;
      lines[line] = lines[line].replace(TASK_RE, (_, head, mark) => `${head}[${mark === " " ? "x" : " "}]`);
      return lines.join("\n");
    });
  },

  replaceContent: async (content) => {
    if (!get().isEditing) return rewriteViewed(() => content, { alwaysSnapshot: true });
    // Put the current text on disk first, so that the history keeps it.
    if ((await saveAll()) !== 'ok') return false;
    const { editPath, editMeta } = get();
    if (!editPath || !editMeta) return false;
    const previous = get().editBase;
    resetBuffer(editPath, content, editMeta);
    set({ editBase: previous });
    return (await saveOnce({ alwaysSnapshot: true })) === 'ok';
  },

  convertToUtf8: async () => {
    const { isEditing, editMeta } = get();
    let ok: boolean;
    if (isEditing && editMeta) {
      flushEditor();
      set({ editMeta: { ...editMeta, encoding: "utf-8" } });
      ok = (await saveOnce({ force: true, alwaysSnapshot: true })) === 'ok';
    } else {
      ok = await rewriteViewed((content) => content, { encoding: "utf-8", alwaysSnapshot: true });
    }
    if (ok) get().showToast("UTF-8로 바꿔 저장했습니다.");
  },

  reloadActiveFile: async () => {
    const path = activePathOf();
    if (!path) return;
    if (get().isEditing) await get().checkActiveFile();
    else await get()._loadContent(path);
  },

  checkActiveFile: async () => {
    const { isEditing, editPath } = get();
    if (isEditing && editPath) {
      if (get().conflict || deferredPath === editPath) return;
      await enqueue(async () => {
        // A deleted file only matters once there is something to save.
        const info = await invoke<{ exists: boolean }>("path_info", { path: editPath });
        flushEditor();
        if (info.exists || get().editContent !== get().editBase) await reconcile(editPath);
      }).catch((error) => console.error("Failed to check the open file:", error));
      return;
    }
    const path = activePathOf();
    if (!path || loadingPath !== null) return;
    const seq = loadSeq;
    await enqueue(async () => {
      let doc: DiskDocument | null = null;
      let loadError: string | null = null;
      try {
        doc = await readDocument(path);
      } catch (error) {
        loadError = String(error);
      }
      const s = get();
      if (seq !== loadSeq || s.isEditing || activePathOf() !== path) return;
      if (doc ? doc.version === s.docMeta?.version : loadError === s.loadError) return;
      set({ fileContent: doc?.content ?? "", docMeta: doc && metaOf(doc), loadError });
    });
  },

  handleFsChanges: (changes) => {
    const { editPath, isEditing } = get();
    const open = isEditing ? editPath : activePathOf();
    if (open && changes.some((c) => isInside(open, c.path))) void get().checkActiveFile();

    const known = new Set(get().vaults.flatMap((v) => flattenFiles(v.tree)));
    const treeChanged = changes.some((c) => c.is_dir || !c.exists || !known.has(c.path));
    if (!treeChanged) return;
    if (refreshTimeout) clearTimeout(refreshTimeout);
    refreshTimeout = setTimeout(() => {
      refreshTimeout = null;
      void get().refreshVault();
    }, 300);
  },

  createFileIn: async (dir, name) => {
    const trimmed = name.trim();
    if (!trimmed || INVALID_NAME_RE.test(trimmed)) {
      get().showToast("파일 이름에 쓸 수 없는 문자가 있습니다.", 'error');
      return false;
    }
    const path = childPath(dir, isSupportedFile(trimmed) ? trimmed : `${trimmed}.md`);
    try {
      await invoke("create_file", { path });
    } catch (error) {
      get().showToast(`파일을 만들지 못했습니다. ${String(error)}`, 'error');
      return false;
    }
    await get().refreshVault();
    await transition(async () => {
      await get().setActiveFile(path);
      if (activePathOf() === path) await get().setEditing(true);
    });
    return true;
  },

  createFolderIn: async (dir, name) => {
    const trimmed = name.trim();
    if (!trimmed || INVALID_NAME_RE.test(trimmed)) {
      get().showToast("폴더 이름에 쓸 수 없는 문자가 있습니다.", 'error');
      return false;
    }
    try {
      await invoke("create_dir", { path: childPath(dir, trimmed) });
    } catch (error) {
      get().showToast(`폴더를 만들지 못했습니다. ${String(error)}`, 'error');
      return false;
    }
    await get().refreshVault();
    return true;
  },

  renamePath: async (from, to) => {
    if (from === to) return true;
    if (INVALID_NAME_RE.test(to.split(/[/\\]/).pop() ?? "")) {
      get().showToast("이름에 쓸 수 없는 문자가 있습니다.", 'error');
      return false;
    }
    // Everything on disk first: links are rewritten there, and the open file is one of them.
    if ((await saveAll()) !== 'ok') return false;
    const files = get().vaults.flatMap((v) => flattenFiles(v.tree));
    try {
      await enqueue(() => invoke("rename_path", { from, to }));
    } catch (error) {
      get().showToast(`이름을 바꾸지 못했습니다. ${String(error)}`, 'error');
      return false;
    }
    const moved = (p: string) => movedPath(p, from, to);
    closedTabs = closedTabs.map(moved);
    set((s) => ({ tabs: s.tabs.map(moved), editPath: s.editPath && moved(s.editPath) }));
    await persist("tabs", get().tabs);
    if (get().bookmarks.some((p) => moved(p) !== p)) await get().setBookmarks(get().bookmarks.map(moved));
    try {
      const count = await enqueue(() => updateLinks(from, to, files));
      if (count > 0) get().showToast(`이름을 바꾸고, 이 문서를 가리키는 링크를 파일 ${count}개에서 고쳤습니다.`);
    } catch (error) {
      get().showToast(`이름은 바꿨지만 링크를 모두 고치지 못했습니다. ${String(error)}`, 'error');
    }
    await get().refreshVault();
    await get().checkActiveFile();
    return true;
  },

  trashPath: async (path) => {
    let done = false;
    const remove = async () => {
      const vaultRoot = get().vaultPaths.find((root) => isInside(path, root) && !samePath(path, root)) ?? null;
      try {
        const where = await enqueue(() => invoke<'system' | 'vault'>("trash_path", { path, vaultRoot }));
        get().showToast(where === 'vault'
          ? "네트워크 드라이브에는 휴지통이 없어 볼트의 .trash 폴더로 옮겼습니다."
          : "휴지통으로 옮겼습니다.");
      } catch (error) {
        get().showToast(`삭제하지 못했습니다. ${String(error)}`, 'error');
        return;
      }
      done = true;
      for (const tab of get().tabs.filter((p) => isInside(p, path))) {
        await get().closeTab(get().tabs.indexOf(tab));
      }
      closedTabs = closedTabs.filter((p) => !isInside(p, path));
      const bookmarks = get().bookmarks.filter((p) => !isInside(p, path));
      if (bookmarks.length !== get().bookmarks.length) await get().setBookmarks(bookmarks);
      await get().refreshVault();
    };
    const { isEditing, editPath } = get();
    if (isEditing && editPath && isInside(editPath, path)) await transition(remove);
    else await remove();
    return done;
  },

  reopenClosedTab: async () => {
    const path = closedTabs.pop();
    if (path) await get().safeSetFile(path);
  },

  cycleTab: async (delta) => {
    const { tabs, activeTabIndex } = get();
    if (tabs.length < 2) return;
    await get().safeSetTab((activeTabIndex + delta + tabs.length) % tabs.length);
  },

  handleImageUpload: async (fileOrPath: File | string): Promise<string | null> => {
    const { tabs, activeTabIndex, refreshVault } = get();
    if (activeTabIndex === -1) return null;

    const activePath = tabs[activeTabIndex];
    // Cross-platform directory path derivation
    const lastSep = Math.max(activePath.lastIndexOf('/'), activePath.lastIndexOf('\\'));
    if (lastSep === -1) return null;

    const parentDir = activePath.substring(0, lastSep);
    const assetsDir = `${parentDir}/assets`;

    try {
      let fileName = "";

      if (typeof fileOrPath === 'string') {
        const srcPath = fileOrPath;
        const lastSrcSep = Math.max(srcPath.lastIndexOf('/'), srcPath.lastIndexOf('\\'));
        const desiredName = srcPath.substring(lastSrcSep + 1);
        const destPath = `${assetsDir}/${desiredName}`;

        // The backend picks a free name (name-1.ext, ...) and returns the final file name (F-16).
        fileName = await invoke<string>("save_image", { src: srcPath, dest: destPath });
      } else {
        const file = fileOrPath;
        const ext = file.name.split('.').pop() || 'png';
        const timestamp = new Date().getTime();
        fileName = `pasted_image_${timestamp}.${ext}`;
        const destPath = `${assetsDir}/${fileName}`;

        const arrayBuffer = await file.arrayBuffer();
        const data = Array.from(new Uint8Array(arrayBuffer));

        await invoke("write_binary_file", { path: destPath, data });
      }

      await refreshVault();
      return `![${fileName}](assets/${encodeLinkPath(fileName)})`;
    } catch (error) {
      console.error("Failed to upload image:", error);
      return null;
    }
  },
  };
};
