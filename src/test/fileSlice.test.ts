import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useVaultStore } from "../store/useVaultStore";
import { registerView } from "../lib/editorBridge";

// In-memory file system behind the mocked `invoke`, so these tests pin the save logic
// (which file gets which content) without Tauri.
const A = "D:/vault/A.md";
const B = "D:/vault/B.md";
const C = "D:/vault/C.md";

let files: Map<string, string>;
let writes: { path: string; content: string }[];
let failWritesTo: Set<string>;
let encodings: Map<string, string>;
let writeOptions: any[];
let history: { path: string; content: string }[];
let trees: Record<string, any[]>;
let links: any[];
// Runs in the middle of the next write (to type, or change the file, while it is in flight).
let duringWrite: (() => void) | null;
const versionOf = (path: string) => `${encodings.get(path) ?? "utf-8"}:${files.get(path)}`;
// First read of a path blocks until its gate is released (to simulate a slow disk).
let readGates: Map<string, { promise: Promise<void>; release: () => void }>;

const addGate = (path: string) => {
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  readGates.set(path, { promise, release });
  return release;
};

const state = () => useVaultStore.getState();
const activePath = () => state().tabs[state().activeTabIndex] ?? null;
const writesTo = (path: string) => writes.filter((w) => w.path === path);

beforeEach(() => {
  vi.useFakeTimers();
  files = new Map([[A, "content A"], [B, "content B"], [C, "content C"]]);
  writes = [];
  failWritesTo = new Set();
  encodings = new Map();
  writeOptions = [];
  history = [];
  trees = {};
  links = [];
  duringWrite = null;
  readGates = new Map();

  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((async (cmd: string, args: any) => {
    switch (cmd) {
      case "read_file": {
        const gate = readGates.get(args.path);
        if (gate) {
          readGates.delete(args.path); // only the first read is slow
          await gate.promise;
        }
        if (!files.has(args.path)) throw `os error 2: ${args.path}`;
        return {
          content: files.get(args.path),
          encoding: encodings.get(args.path) ?? "utf-8",
          crlf: false,
          version: versionOf(args.path),
        };
      }
      case "write_file":
        if (failWritesTo.has(args.path)) throw "os error 5: access denied";
        writeOptions.push(args.options);
        if (args.options.expected !== null) {
          if (!files.has(args.path)) return { status: "missing" };
          if (versionOf(args.path) !== args.options.expected) return { status: "conflict" };
        }
        if (args.options.encoding === "cp949" && args.content.includes("😀")) return { status: "unencodable" };
        if (duringWrite) {
          const hook = duringWrite;
          duringWrite = null;
          hook();
        }
        writes.push({ path: args.path, content: args.content });
        files.set(args.path, args.content);
        encodings.set(args.path, args.options.encoding);
        return { status: "saved", version: versionOf(args.path) };
      case "path_info":
        return { exists: files.has(args.path), is_dir: false };
      case "add_history":
        history.push({ path: args.path, content: args.content });
        return undefined;
      case "rename_path":
        for (const [path, content] of [...files]) {
          if (path === args.from || path.startsWith(args.from + "/")) {
            files.delete(path);
            files.set(args.to + path.slice(args.from.length), content);
          }
        }
        return undefined;
      case "trash_path":
        files.delete(args.path);
        return "vault";
      case "create_file":
        if (files.has(args.path)) throw "exists";
        files.set(args.path, "");
        return undefined;
      case "scan_links":
        return links;
      case "open_vault":
        if (trees[args.path] === undefined && args.path.includes("offline")) throw "offline";
        return trees[args.path] ?? [];
      default:
        return undefined;
    }
  }) as any);

  useVaultStore.setState({
    tabs: [],
    activeTabIndex: -1,
    fileContent: "",
    loadError: null,
    saveError: null,
    isEditing: false,
    editContent: "",
    editPath: null,
    editBase: "",
    editMeta: null,
    docMeta: null,
    conflict: null,
    pendingTarget: null,
    bookmarks: [],
    toasts: [],
    vaultPaths: [],
    vaults: [],
    confirmModal: { isOpen: false, title: "", message: "" },
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const openAndEdit = async (path: string, text: string) => {
  await state().setActiveFile(path);
  await state().setEditing(true);
  state().updateEditContent(text);
};

describe("F-01: the edit buffer is saved to its own file", () => {
  it("switching files via safeSetFile saves the buffer to the old file, never the new one", async () => {
    await openAndEdit(A, "edited A");
    await state().safeSetFile(B);

    expect(writesTo(A)).toEqual([{ path: A, content: "edited A" }]);
    expect(writesTo(B)).toEqual([]);
    expect(files.get(B)).toBe("content B");
    expect(activePath()).toBe(B);
    expect(state().fileContent).toBe("content B");
    expect(state().isEditing).toBe(false);
    expect(state().editPath).toBeNull();
  });

  it("even if a file is opened behind the editor's back, auto-save and Done still target the edited file", async () => {
    await openAndEdit(A, "edited A");
    await state().setActiveFile(B); // bypasses safeSetFile, like the old Open File / drop paths did
    await vi.advanceTimersByTimeAsync(1000); // auto-save fires

    expect(writesTo(B)).toEqual([]);
    expect(files.get(B)).toBe("content B");
    expect(files.get(A)).toBe("edited A");
    expect(state().fileContent).toBe("content B"); // the screen still shows B

    await state().setEditing(false);
    expect(writesTo(B)).toEqual([]);
  });

  it("setEditing(true) records which file the buffer belongs to", async () => {
    await state().setActiveFile(A);
    await state().setEditing(true);
    expect(state().editPath).toBe(A);
    expect(state().editContent).toBe("content A");
  });

  it("Done without any change does not write", async () => {
    await state().setActiveFile(A);
    await state().setEditing(true);
    await state().setEditing(false);
    expect(writes).toEqual([]);
    expect(state().isEditing).toBe(false);
  });

  it("closeAllTabs saves the buffer to its file before clearing", async () => {
    await openAndEdit(A, "edited A");
    await state().closeAllTabs();
    expect(files.get(A)).toBe("edited A");
    expect(state().tabs).toEqual([]);
    expect(state().isEditing).toBe(false);
  });
});

describe("F-02: a failed read never becomes file content", () => {
  it("keeps fileContent empty, sets loadError, and refuses to edit", async () => {
    files.delete(A);
    await state().setActiveFile(A);

    expect(state().loadError).toContain("os error 2");
    expect(state().fileContent).toBe("");
    expect(state().fileContent).not.toContain("Error");

    await state().setEditing(true);
    expect(state().isEditing).toBe(false);
    expect(writes).toEqual([]);
  });

  it("Save As is blocked while the file is unreadable", async () => {
    files.delete(A);
    await state().setActiveFile(A);
    const ok = await state().saveActiveFileAs("D:/vault/copy.md");
    expect(ok).toBe(false);
    expect(writes).toEqual([]);
  });

  it("loadError clears when a readable file is opened", async () => {
    files.delete(A);
    await state().setActiveFile(A);
    await state().safeSetFile(B);
    expect(state().loadError).toBeNull();
    expect(state().fileContent).toBe("content B");
  });
});

describe("F-03: Save As in reading mode", () => {
  it("writes the displayed file, not the (empty) edit buffer", async () => {
    await state().setActiveFile(A);
    expect(state().editContent).toBe(""); // initial buffer
    const ok = await state().saveActiveFileAs("D:/vault/copy.md");

    expect(ok).toBe(true);
    expect(writesTo("D:/vault/copy.md")).toEqual([{ path: "D:/vault/copy.md", content: "content A" }]);
    expect(state().isEditing).toBe(false);
  });

  it("does not write a stale buffer from an earlier editing session", async () => {
    await openAndEdit(A, "old edit");
    await state().safeSetFile(B);
    await state().saveActiveFileAs("D:/vault/copy.md");
    expect(files.get("D:/vault/copy.md")).toBe("content B");
  });

  it("in editing mode it writes the buffer and moves the session to the new file", async () => {
    await openAndEdit(A, "edited A");
    await state().saveActiveFileAs("D:/vault/copy.md");

    expect(files.get("D:/vault/copy.md")).toBe("edited A");
    expect(state().editPath).toBe("D:/vault/copy.md");
    expect(activePath()).toBe("D:/vault/copy.md");
    expect(files.get(A)).toBe("content A"); // the original is untouched
  });
});

describe("F-05: no delayed write to a different tab", () => {
  it("a late setEditing(false) after switching tabs writes nothing", async () => {
    await openAndEdit(A, "edited A");
    expect(await state().saveActiveFile()).toBe(true); // Ctrl+S
    await state().safeSetFile(B); // user clicks another tab within 400 ms
    writes.length = 0;

    await state().setEditing(false); // the old delayed call
    expect(writes).toEqual([]);
    expect(files.get(B)).toBe("content B");
  });
});

describe("F-06: a failed write keeps the edit buffer", () => {
  it("does not switch files, keeps the buffer, and asks the user", async () => {
    await openAndEdit(A, "edited A");
    failWritesTo.add(A);
    await state().safeSetFile(B);

    expect(activePath()).toBe(A);
    expect(state().isEditing).toBe(true);
    expect(state().editContent).toBe("edited A");
    expect(state().saveError).toContain("access denied");
    expect(state().confirmModal.isOpen).toBe(true);
    expect(files.get(A)).toBe("content A");
  });

  it("Discard in the dialog continues to the target file", async () => {
    await openAndEdit(A, "edited A");
    failWritesTo.add(A);
    await state().safeSetFile(B);

    state().confirmModal.onDiscard!();
    await vi.waitFor(() => expect(activePath()).toBe(B));
    expect(state().isEditing).toBe(false);
    expect(files.get(A)).toBe("content A");
  });

  it("Retry succeeds once the file is writable again", async () => {
    await openAndEdit(A, "edited A");
    failWritesTo.add(A);
    await state().safeSetFile(B);

    failWritesTo.delete(A);
    state().confirmModal.onConfirm!();
    await vi.waitFor(() => expect(activePath()).toBe(B));
    expect(files.get(A)).toBe("edited A");
    expect(state().saveError).toBeNull();
  });

  it("closing a tab with a failing save keeps the tab and the buffer", async () => {
    await openAndEdit(A, "edited A");
    failWritesTo.add(A);
    await state().safeCloseTab(0);
    expect(state().tabs).toEqual([A]);
    expect(state().editContent).toBe("edited A");
  });
});

describe("F-07: concurrent opens and slow reads", () => {
  it("opening several files without awaiting keeps every tab and ends consistent", async () => {
    const releaseA = addGate(A);
    const pa = state().setActiveFile(A);
    const pb = state().setActiveFile(B);
    const pc = state().setActiveFile(C);
    await Promise.all([pb, pc]);
    releaseA(); // A's read finishes last
    await pa;

    expect(state().tabs).toEqual([A, B, C]);
    expect(activePath()).toBe(C);
    expect(state().fileContent).toBe("content C"); // the slow, superseded read was dropped
  });

  it("the tab index is computed when the read completes, not when it started", async () => {
    await state().setActiveFile(A);
    await state().setActiveFile(B);
    await state().setActiveFile(C);
    await state().setActiveTab(1); // B is shown, index 1
    expect(activePath()).toBe(B);

    const releaseC = addGate(C);
    const loading = state().setActiveTab(2); // slow read of C (index 2 when started)
    await state().closeTab(0); // tabs become [B, C] while the read is in flight
    releaseC();
    await loading;

    expect(state().tabs).toEqual([B, C]);
    expect(state().activeTabIndex).toBe(1);
    expect(activePath()).toBe(C);
    expect(state().fileContent).toBe("content C");
  });

  it("opening the same file twice does not duplicate the tab", async () => {
    await Promise.all([state().setActiveFile(A), state().setActiveFile(A)]);
    expect(state().tabs).toEqual([A]);
  });
});

describe("F-08: creating a file while editing", () => {
  it("flushes the previous edit to its file and starts clean in the new file", async () => {
    const N = "D:/vault/new.md";
    await openAndEdit(A, "unsaved edit in A");
    await state().createNewFile(N);

    expect(files.get(A)).toBe("unsaved edit in A");
    expect(writesTo(N).every((w) => w.content === "")).toBe(true);
    expect(files.get(N)).toBe("");
    expect(state().editPath).toBe(N);
    expect(state().editContent).toBe("");
    expect(state().isEditing).toBe(true);
    expect(activePath()).toBe(N);

    // typing in the new file saves to the new file only
    state().updateEditContent("hello");
    await vi.advanceTimersByTimeAsync(1000);
    expect(files.get(N)).toBe("hello");
    expect(files.get(A)).toBe("unsaved edit in A");
  });
});

describe("auto-save", () => {
  it("ignores edits when not editing and no-op updates", async () => {
    await state().setActiveFile(A);
    state().updateEditContent("typed in reading mode");
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes).toEqual([]);

    await state().setEditing(true);
    state().updateEditContent("content A"); // identical to the buffer
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes).toEqual([]);
  });

  it("flushPendingSave writes the debounced edit immediately (window close, F-13)", async () => {
    await openAndEdit(A, "last words");
    expect(files.get(A)).toBe("content A");
    expect(await state().flushPendingSave()).toBe(true);
    expect(files.get(A)).toBe("last words");
    await vi.advanceTimersByTimeAsync(1000);
    expect(writesTo(A)).toHaveLength(1); // the timer was cancelled, no second write
  });

  it("flushPendingSave reports failure so the window is not closed", async () => {
    await openAndEdit(A, "last words");
    failWritesTo.add(A);
    expect(await state().flushPendingSave()).toBe(false);
  });
});

describe("changes made outside the app", () => {
  it("never overwrites them: asks, and keeps both sides intact meanwhile", async () => {
    await openAndEdit(A, "mine");
    files.set(A, "theirs");
    await vi.advanceTimersByTimeAsync(1000); // auto-save

    expect(files.get(A)).toBe("theirs");
    expect(state().conflict).toEqual({ path: A, kind: "changed", diskContent: "theirs" });
    expect(state().editContent).toBe("mine");
  });

  it("'mine' writes my text over exactly the version shown, then continues to the other file", async () => {
    await openAndEdit(A, "mine");
    files.set(A, "theirs");
    await state().safeSetFile(B);
    expect(activePath()).toBe(A); // waits for the answer

    await state().resolveConflict("mine");
    expect(files.get(A)).toBe("mine");
    expect(writeOptions[writeOptions.length - 1].alwaysSnapshot).toBe(true);
    expect(activePath()).toBe(B);
  });

  it("'disk' keeps my text in the history and shows the disk version", async () => {
    await openAndEdit(A, "mine");
    files.set(A, "theirs");
    await state().saveActiveFile();
    const session = state().editSession;
    await state().resolveConflict("disk");

    expect(history).toEqual([{ path: A, content: "mine" }]);
    expect(state().editContent).toBe("theirs");
    expect(state().editSession).toBeGreaterThan(session); // the editor is rebuilt
    expect(files.get(A)).toBe("theirs");
  });

  it("'later' stops auto-save from asking again, but an explicit save asks", async () => {
    await openAndEdit(A, "mine");
    files.set(A, "theirs");
    await state().saveActiveFile();
    await state().resolveConflict("later");
    state().updateEditContent("mine 2");
    await vi.advanceTimersByTimeAsync(5000);
    expect(state().conflict).toBeNull();
    expect(files.get(A)).toBe("theirs");

    expect(await state().saveActiveFile()).toBe(false);
    expect(state().conflict?.diskContent).toBe("theirs");
  });

  it("a deleted file is only written again if I say so", async () => {
    await openAndEdit(A, "mine");
    files.delete(A);
    expect(await state().saveActiveFile()).toBe(false);
    expect(state().conflict?.kind).toBe("deleted");
    expect(files.has(A)).toBe(false);
    await state().resolveConflict("mine");
    expect(files.get(A)).toBe("mine");
    expect(state().conflict).toBeNull();
  });

  it("shows them at once while reading, and in an editor without unsaved text", async () => {
    await state().setActiveFile(A);
    files.set(A, "v2");
    state().handleFsChanges([{ path: A, exists: true, is_dir: false }]);
    await vi.waitFor(() => expect(state().fileContent).toBe("v2"));

    await state().setEditing(true);
    files.set(A, "v3");
    await state().checkActiveFile();
    expect(state().editContent).toBe("v3");
    expect(state().conflict).toBeNull();
  });

  it("retries a file that could not be read", async () => {
    files.delete(A);
    await state().setActiveFile(A);
    expect(state().loadError).not.toBeNull();
    files.set(A, "back");
    await state().safeSetFile(A);
    expect(state().fileContent).toBe("back");
    expect(state().loadError).toBeNull();
  });
});

describe("what is written", () => {
  it("includes text typed while a save was running", async () => {
    await openAndEdit(A, "first");
    duringWrite = () => state().updateEditContent("first and more");
    await state().safeSetFile(B);
    expect(files.get(A)).toBe("first and more");
  });

  it("includes text the editor has not reported yet", async () => {
    await state().setActiveFile(A);
    await state().setEditing(true);
    const unregister = registerView({ flush: () => state().updateEditContent("last key") });
    await state().safeSetFile(B);
    unregister();
    expect(files.get(A)).toBe("last key");
  });

  it("is nothing if only tabs were switched", async () => {
    await state().setActiveFile(A);
    await state().setEditing(true);
    await state().safeSetFile(B);
    expect(writes).toEqual([]);
  });

  it("overlapping saves are not a conflict with ourselves", async () => {
    await openAndEdit(A, "one");
    const first = state().saveActiveFile();
    state().updateEditContent("two");
    expect(await Promise.all([first, state().saveActiveFile()])).toEqual([true, true]);
    expect(state().conflict).toBeNull();
    expect(files.get(A)).toBe("two");
  });

  it("keeps the encoding, and offers UTF-8 for text it cannot hold", async () => {
    encodings.set(A, "cp949");
    await openAndEdit(A, "한글");
    await state().saveActiveFile();
    expect(encodings.get(A)).toBe("cp949");

    state().updateEditContent("😀");
    expect(await state().saveActiveFile()).toBe(false);
    expect(files.get(A)).toBe("한글");
    state().confirmModal.onConfirm!();
    await vi.waitFor(() => expect(files.get(A)).toBe("😀"));
    expect(encodings.get(A)).toBe("utf-8");
  });
});

describe("tasks, tabs and files", () => {
  it("toggleTask changes only the clicked box", async () => {
    files.set(A, "- [ ] a\n  1. [x] b\ntext [ ]");
    await state().setActiveFile(A);
    await state().toggleTask(0);
    await state().toggleTask(1);
    await state().toggleTask(2);
    expect(files.get(A)).toBe("- [x] a\n  1. [ ] b\ntext [ ]");
    expect(state().fileContent).toBe(files.get(A));
  });

  it("two quick toggles both count", async () => {
    files.set(A, "- [ ] a\n- [ ] b");
    await state().setActiveFile(A);
    await Promise.all([state().toggleTask(0), state().toggleTask(1)]);
    expect(files.get(A)).toBe("- [x] a\n- [x] b");
  });

  it("replaceContent while editing saves the current text before replacing it", async () => {
    await openAndEdit(A, "current");
    expect(await state().replaceContent("restored")).toBe(true);
    expect(writesTo(A).map((w) => w.content)).toEqual(["current", "restored"]);
    expect(state().editContent).toBe("restored");
  });

  it("reopens closed tabs and cycles through them", async () => {
    await state().setActiveFile(A);
    await state().setActiveFile(B);
    await state().cycleTab(1);
    expect(activePath()).toBe(A);
    await state().cycleTab(-1);
    expect(activePath()).toBe(B);
    await state().safeCloseTab(1);
    await state().reopenClosedTab();
    expect(activePath()).toBe(B);
  });

  it("renaming moves the tab, the edit session, the bookmark and links in other files", async () => {
    const V = "D:/vault";
    trees[V] = [A, B].map((path) => ({ name: path.split("/").pop(), path, is_dir: false }));
    files.set(B, "see [[A]] and [a](A.md)");
    links = [{ path: B, links: [
      { kind: "wiki", target: "A", line: 1, context: "" },
      { kind: "md", target: "A.md", line: 1, context: "" },
    ] }];
    await state().setVaultPath(V);
    await openAndEdit(A, "typed");
    await state().toggleBookmark(A);
    const N = "D:/vault/New.md";
    expect(await state().renamePath(A, N)).toBe(true);

    expect(files.get(N)).toBe("typed");
    expect(files.has(A)).toBe(false);
    expect(state().editPath).toBe(N);
    expect(state().bookmarks).toEqual([N]);
    expect(files.get(B)).toBe("see [[New]] and [a](New.md)");
    state().updateEditContent("typed more");
    await vi.advanceTimersByTimeAsync(1000);
    expect(files.get(N)).toBe("typed more");
    expect(files.has(A)).toBe(false);
  });

  it("deleting closes the tab; creating refuses bad names and existing files", async () => {
    await state().setActiveFile(A);
    expect(await state().trashPath(A)).toBe(true);
    expect(state().tabs).toEqual([]);
    expect(await state().createFileIn("D:/vault", "sub/x")).toBe(false);
    expect(await state().createFileIn("D:/vault", "B")).toBe(false);
    expect(files.get(B)).toBe("content B");
    expect(await state().createFileIn("D:/vault", "새 문서")).toBe(true);
    expect(state().editPath).toBe("D:/vault/새 문서.md");
  });

  it("an offline vault keeps its tree and does not block the others", async () => {
    const tree = [{ name: "x.md", path: "Z:/offline/x.md", is_dir: false }];
    useVaultStore.setState({
      vaultPaths: ["Z:/offline", "D:/vault"],
      vaults: [{ path: "Z:/offline", name: "offline", tree }],
    });
    trees["D:/vault"] = [{ name: "A.md", path: A, is_dir: false }];
    await state().refreshVault();
    expect(state().vaults.map((v) => v.tree.length)).toEqual([1, 1]);
  });
});
