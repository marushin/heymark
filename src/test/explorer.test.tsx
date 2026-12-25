import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { BookmarksView } from "../components/BookmarksView";
import { ConfirmModal } from "../components/ConfirmModal";
import { ConflictModal } from "../components/ConflictModal";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { ExplorerView } from "../components/ExplorerView";
import { documentStats, Footer, isNewerVersion } from "../components/Footer";
import { HistoryModal } from "../components/HistoryModal";
import { SettingsModal } from "../components/SettingsModal";
import { Toasts } from "../components/Toasts";
import { useVaultStore, VaultState } from "../store/useVaultStore";
import { FileNode } from "../types/tauri";

const updateChannels = vi.hoisted(() => [] as { onmessage?: (m: unknown) => void }[]);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (p: string) => p,
  Channel: class {
    onmessage?: (m: unknown) => void;
    constructor() {
      updateChannels.push(this);
    }
  },
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "2.3.0") }));
const openUrl = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-shell", () => ({ open: openUrl }));

const file = (path: string): FileNode => ({ name: path.split("/").pop()!, path, is_dir: false });
const dir = (path: string, ...children: FileNode[]): FileNode => ({
  name: path.split("/").pop()!,
  path,
  is_dir: true,
  children,
});

let root = 0;
/** A new vault per test, because open folders are remembered per vault. */
const vault = (build: (r: string) => FileNode[]) => {
  const path = `C:/v${root++}`;
  return { path, vaults: [{ path, name: "vault", tree: build(path) }] };
};

const initial = useVaultStore.getState();
const setState = (s: Record<string, unknown>) => useVaultStore.setState(s as Partial<VaultState>);
const noop = () => {};
const renderExplorer = () =>
  render(<ExplorerView handleNewFile={noop} handleOpenFile={noop} handleOpenVault={noop} handleResetExplorer={noop} />);
const names = () => screen.getAllByRole("treeitem").map((e) => e.textContent);

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  openUrl.mockReset();
  updateChannels.length = 0;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: "v2.3.0" }) })));
  useVaultStore.setState(initial, true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("explorer tree", () => {
  it("opens every folder on the way to the active file", () => {
    const { path, vaults } = vault((r) => [dir(`${r}/a`, dir(`${r}/a/b`, dir(`${r}/a/b/c`, file(`${r}/a/b/c/deep.md`))))]);
    setState({ vaults, tabs: [`${path}/a/b/c/deep.md`], activeTabIndex: 0 });
    renderExplorer();
    expect(names()).toEqual(["a", "b", "c", "deep.md"]);
    expect(screen.getAllByRole("treeitem")[3]).toHaveAttribute("aria-selected", "true");
  });

  it("keeps open folders when a new folder appears, and closed ones closed", () => {
    const { path, vaults } = vault((r) => [dir(`${r}/m`, file(`${r}/m/x.md`)), dir(`${r}/z`, file(`${r}/z/y.md`))]);
    setState({ vaults, tabs: [`${path}/z/y.md`], activeTabIndex: 0 });
    renderExplorer();
    fireEvent.click(screen.getByRole("treeitem", { name: "m" }));
    fireEvent.click(screen.getByRole("treeitem", { name: "z" }));
    expect(names()).toEqual(["m", "x.md", "z"]);
    const tree = [dir(`${path}/assets`, file(`${path}/assets/n.md`)), ...vaults[0].tree];
    act(() => setState({ vaults: [{ ...vaults[0], tree }] }));
    expect(names()).toEqual(["assets", "m", "x.md", "z"]);
  });

  it("filters at any depth without touching the search view's query", () => {
    const { vaults } = vault((r) => [
      dir(`${r}/a`, dir(`${r}/a/b`, file(`${r}/a/b/회의록.md`), file(`${r}/a/b/other.md`))),
      file(`${r}/readme.md`),
    ]);
    setState({ vaults, searchQuery: "readme" });
    renderExplorer();
    fireEvent.change(screen.getByLabelText("파일 이름으로 거르기"), { target: { value: "회의" } });
    expect(names()).toEqual(["a", "b", "회의록.md"]);
    fireEvent.change(screen.getByLabelText("파일 이름으로 거르기"), { target: { value: "" } });
    expect(names()).toEqual(["a", "readme.md"]);
  });

  it("lists the content of a folder whose name matches", () => {
    const { vaults } = vault((r) => [dir(`${r}/회의`, file(`${r}/회의/jan.md`)), file(`${r}/etc.md`)]);
    setState({ vaults, explorerFilter: "회의" });
    renderExplorer();
    fireEvent.click(screen.getByText("회의"));
    expect(names()).toEqual(["회의", "jan.md"]);
  });
});

describe("explorer context menu", () => {
  const setup = () => {
    const v = vault((r) => [dir(`${r}/sub`), file(`${r}/note.md`)]);
    const actions = {
      createFileIn: vi.fn(async () => true),
      createFolderIn: vi.fn(async () => true),
      renamePath: vi.fn(async () => true),
      trashPath: vi.fn(async () => true),
    };
    setState({ vaults: v.vaults, ...actions });
    renderExplorer();
    return { path: v.path, ...actions };
  };
  const pick = (on: string, item: string) => {
    fireEvent.contextMenu(screen.getByText(on));
    fireEvent.click(screen.getByRole("menuitem", { name: item }));
  };
  const enter = async (value: string) => {
    const input = screen.getByLabelText("이름");
    fireEvent.change(input, { target: { value } });
    await act(async () => void fireEvent.submit(input.closest("form")!));
  };

  it("creates files and folders in the clicked folder", async () => {
    const { path, createFileIn, createFolderIn } = setup();
    pick("sub", "새 파일");
    await enter("할 일");
    expect(createFileIn).toHaveBeenCalledWith(`${path}/sub`, "할 일.md");
    expect(screen.queryByRole("dialog")).toBeNull();
    pick("note.md", "새 폴더");
    await enter("자료");
    expect(createFolderIn).toHaveBeenCalledWith(path, "자료");
  });

  it("renames, keeping the extension, and refuses invalid names", async () => {
    const { path, renamePath } = setup();
    pick("note.md", "이름 변경");
    await enter("a/b");
    expect(renamePath).not.toHaveBeenCalled();
    await enter("새 이름");
    expect(renamePath).toHaveBeenCalledWith(`${path}/note.md`, `${path}/새 이름.md`);
  });

  it("deletes only after confirmation", () => {
    const { path, trashPath } = setup();
    render(<ConfirmModal />);
    pick("note.md", "삭제");
    expect(trashPath).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "삭제" }));
    expect(trashPath).toHaveBeenCalledWith(`${path}/note.md`);
  });

  it("does not offer renaming or deleting a vault itself", () => {
    setup();
    fireEvent.contextMenu(screen.getByText("VAULT"));
    expect(screen.getAllByRole("menuitem").map((e) => e.textContent)).toEqual(["새 파일", "새 폴더", "경로 복사"]);
  });
});

describe("dialogs", () => {
  it("confirm dialog shows its labels in every skin and may open another dialog", () => {
    const { rerender } = render(<ConfirmModal />);
    for (const skin of ["modern", "norton", "terminal"] as const) {
      const again = vi.fn(() => useVaultStore.getState().showConfirm({ title: "둘째", message: "" }));
      act(() => {
        setState({ skin });
        useVaultStore.getState().showConfirm({ title: "저장 실패", message: "m", confirmLabel: "다시 시도", onConfirm: again, onDiscard: noop });
      });
      rerender(<ConfirmModal />);
      expect(screen.getByRole("button", { name: /변경 내용 버리기/ })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /다시 시도/ }));
      expect(again).toHaveBeenCalled();
      expect(screen.getByRole("alertdialog", { name: "둘째" })).toBeInTheDocument();
      act(() => void fireEvent.keyDown(window, { key: "Escape" }));
      expect(screen.queryByRole("alertdialog")).toBeNull();
    }
  });

  it("conflict dialog compares both sides and passes on the choice", async () => {
    const resolveConflict = vi.fn(async () => {});
    setState({
      conflict: { path: "C:/v/a.md", kind: "changed", diskContent: "공통\n디스크" },
      isEditing: true,
      editContent: "공통\n내 글",
      resolveConflict,
    });
    render(<ConflictModal />);
    fireEvent.click(screen.getByRole("button", { name: "비교" }));
    expect(screen.getByText("디스크").parentElement).toHaveClass("diff-remove");
    expect(screen.getByText("내 글").parentElement).toHaveClass("diff-add");
    for (const [label, choice] of [["내 것 유지", "mine"], ["디스크 버전", "disk"], ["나중에", "later"]]) {
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: label })));
      expect(resolveConflict).toHaveBeenLastCalledWith(choice);
    }
  });

  it("history restores the selected version of the active file only", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string, args: any) => {
      if (cmd === "list_history") return [{ id: "20", timestamp: 20, size: 3 }, { id: "10", timestamp: 10, size: 3 }];
      if (cmd === "read_history") return { content: `v${args.id}` };
      return undefined;
    });
    const replaceContent = vi.fn(async () => true);
    setState({ historyPath: "C:/v/a.md", tabs: ["C:/v/a.md", "C:/v/b.md"], activeTabIndex: 0, fileContent: "now", replaceContent });
    render(<HistoryModal />);
    expect(await screen.findByText("v20")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("option")[1]);
    expect(await screen.findByText("v10")).toBeInTheDocument();
    const restore = screen.getByRole("button", { name: "이 버전으로 되돌리기" });

    act(() => setState({ activeTabIndex: 1 }));
    expect(restore).toBeDisabled();
    act(() => setState({ activeTabIndex: 0 }));
    await act(async () => void fireEvent.click(restore));
    expect(replaceContent).toHaveBeenCalledWith("v10");
    expect(useVaultStore.getState().historyPath).toBeNull();
  });

  it("a crash saves the document and can be retried", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const flushPendingSave = vi.fn(async () => true);
    setState({ flushPendingSave });
    let broken = true;
    const Part = () => {
      if (broken) throw new Error("boom");
      return <p>정상</p>;
    };
    render(<ErrorBoundary><Part /></ErrorBoundary>);
    expect(flushPendingSave).toHaveBeenCalled();
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(screen.getByText("정상")).toBeInTheDocument();
  });

  it("toasts and bookmarks render", () => {
    setState({ toasts: [{ id: 1, message: "알림", kind: "error" }], bookmarks: ["C:/v/별.md"] });
    render(<><Toasts /><BookmarksView /></>);
    expect(screen.getByText("별.md")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Dismiss"));
    expect(screen.queryByText("알림")).toBeNull();
  });
});

describe("footer", () => {
  it("counts characters and reading time", () => {
    expect(documentStats("가나 다\n")).toEqual({ characters: 3, minutes: 1 });
    expect(documentStats("가".repeat(1500)).minutes).toBe(3);
    expect(documentStats("word ".repeat(400)).minutes).toBe(2);
    expect(documentStats("  \n")).toEqual({ characters: 0, minutes: 0 });
    expect(isNewerVersion("v2.10.0", "2.9.9")).toBe(true);
    expect(isNewerVersion("v2.3.0", "2.3.0")).toBe(false);
  });

  it("offers to convert a CP949 file", async () => {
    const convertToUtf8 = vi.fn(async () => {});
    setState({
      tabs: ["C:/v/a.txt"], activeTabIndex: 0, fileContent: "한글", convertToUtf8,
      docMeta: { encoding: "cp949", crlf: true, version: "1" },
    });
    render(<><Footer /><ConfirmModal /></>);
    expect(await screen.findByText(/2자/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "CP949 · CRLF" }));
    fireEvent.click(screen.getByRole("button", { name: "변환" }));
    expect(convertToUtf8).toHaveBeenCalled();
  });
});

describe("updates", () => {
  const openSettings = () => {
    setState({ isSettingsOpen: true });
    render(<SettingsModal />);
    fireEvent.click(screen.getByRole("button", { name: "업데이트 확인" }));
  };

  it("saves first, then installs and shows progress", async () => {
    const order: string[] = [];
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      order.push(cmd);
      if (cmd === "check_update") return { version: "2.4.0", notes: "새 기능" };
      if (cmd === "install_update") return new Promise(() => {});
      return undefined;
    });
    setState({ flushPendingSave: vi.fn(async () => { order.push("saved"); return true; }) });
    openSettings();
    fireEvent.click(await screen.findByRole("button", { name: "지금 설치" }));
    await waitFor(() => expect(order).toEqual(["check_update", "saved", "install_update"]));
    act(() => updateChannels[0].onmessage?.({ downloaded: 50, total: 200 }));
    expect(screen.getByText(/25%/)).toBeInTheDocument();
  });

  it("does not install over unsaved work", async () => {
    vi.mocked(invoke).mockResolvedValue({ version: "2.4.0", notes: "" });
    setState({ flushPendingSave: vi.fn(async () => false) });
    openSettings();
    const install = await screen.findByRole("button", { name: "지금 설치" });
    await act(async () => void fireEvent.click(install));
    expect(invoke).not.toHaveBeenCalledWith("install_update", expect.anything());
    expect(useVaultStore.getState().toasts).toHaveLength(1);
  });

  it("falls back to the release page when it cannot update itself", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(invoke).mockRejectedValue("no latest.json");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: "v2.4.0" }) })));
    openSettings();
    fireEvent.click(await screen.findByRole("button", { name: "릴리스 페이지 열기" }));
    expect(openUrl).toHaveBeenCalledWith("https://github.com/marushin/heymark/releases/");
  });
});
