import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { FindBar, useMatchCase } from "../components/FindBar";
import { QuickOpen } from "../components/QuickOpen";
import { SearchView } from "../components/SearchView";
import { SidePanel } from "../components/SidePanel";
import { FindAdapter, registerView } from "../lib/editorBridge";
import { fuzzyMatch } from "../lib/fuzzy";
import { useVaultStore, VaultState } from "../store/useVaultStore";
import { FileNode } from "../types/tauri";

vi.mock("../lib/links", () => ({
  flattenFiles: (nodes: FileNode[]): string[] => {
    const walk = (list: FileNode[]): string[] =>
      list.flatMap((n) => (n.is_dir ? walk(n.children ?? []) : [n.path]));
    return walk(nodes);
  },
  samePath: (a: string, b: string) => a.toLowerCase() === b.toLowerCase(),
  resolveLink: (target: string, _kind: string, _from: string, files: string[]) => ({
    path: files.find((f) => f.endsWith(`/${target}.md`)) ?? null,
    anchor: null,
    candidate: null,
  }),
}));
vi.mock("../lib/markdown", () => ({
  extractHeadings: (content: string) =>
    content
      .split("\n")
      .map((text, line) => ({ text, line }))
      .filter((l) => l.text.startsWith("#"))
      .map((l) => ({ level: l.text.indexOf(" "), text: l.text.replace(/^#+ /, ""), slug: "", line: l.line })),
}));

const file = (path: string): FileNode => ({ name: path.split("/").pop()!, path, is_dir: false });
const openAt = vi.fn(async () => {});
const mockInvoke = vi.mocked(invoke);
const initial = useVaultStore.getState();
let cleanups: (() => void)[] = [];

/** Stand-in for a view: finds `query` in `text`. */
const fakeFind = (text: { value: string }, editable: boolean) => {
  let query = "";
  const adapter = {
    search: vi.fn((q: string, matchCase: boolean) => {
      query = q;
      return matchCase
        ? text.value.split(q).length - 1
        : text.value.toLowerCase().split(q.toLowerCase()).length - 1;
    }),
    goTo: vi.fn(),
    clear: vi.fn(),
    ...(editable && {
      replace: vi.fn((index: number, by: string) => {
        const parts = text.value.split(query);
        text.value =
          parts.slice(0, index + 1).join(query) + by + parts.slice(index + 1).join(query);
        return true;
      }),
      replaceAll: vi.fn((by: string) => {
        const parts = text.value.split(query);
        text.value = parts.join(by);
        return parts.length - 1;
      }),
    }),
  } satisfies FindAdapter;
  return adapter;
};
const mountView = (find: FindAdapter, goToHeading?: (i: number) => void) => {
  const unregister = registerView({ find, goToHeading });
  cleanups.push(unregister);
};

beforeEach(() => {
  vi.clearAllMocks();
  useMatchCase.setState({ matchCase: false });
  useVaultStore.setState(
    {
      ...initial,
      openAt,
      vaultPaths: ["C:/v"],
      vaults: [{ path: "C:/v", name: "v", tree: [file("C:/v/회의록.md"), file("C:/v/a.md"), file("C:/v/sub/beta.md")] }],
      tabs: ["C:/v/a.md", "D:/loose.txt"],
      activeTabIndex: 0,
    } as Partial<VaultState>,
    false
  );
});
afterEach(() => {
  cleanup();
  cleanups.forEach((c) => c());
  cleanups = [];
  vi.useRealTimers();
});

describe("fuzzyMatch", () => {
  it("matches Korean initials, scattered letters and separate words", () => {
    expect(fuzzyMatch("ㅎㅇㄹ", "회의록.md")?.positions).toEqual([0, 1, 2]);
    expect(fuzzyMatch("회ㅇ", "주간 회의록")?.positions).toEqual([3, 4]);
    expect(fuzzyMatch("rdm", "README.md")).not.toBeNull();
    expect(fuzzyMatch("md read", "README.md")).not.toBeNull();
    expect(fuzzyMatch("xyz", "README.md")).toBeNull();
    // macOS file names are decomposed
    expect(fuzzyMatch("회의", "회의록".normalize("NFD"))?.positions).toEqual([0, 1]);
  });

  it("ranks contiguous matches and word starts higher", () => {
    const score = (text: string) => fuzzyMatch("plan", text)!.score;
    expect(score("plan.md")).toBeGreaterThan(score("explanation.md"));
    expect(score("explanation.md")).toBeGreaterThan(score("p-l-a-n.md"));
  });
});

describe("FindBar", () => {
  const input = () => screen.getByLabelText("찾기") as HTMLInputElement;

  it("counts, steps with Enter / Shift+Enter and wraps around", () => {
    const find = fakeFind({ value: "a b a b a" }, false);
    mountView(find);
    act(() => useVaultStore.getState().openFind());
    render(<FindBar />);
    fireEvent.change(input(), { target: { value: "a" } });
    expect(screen.getByText("1/3")).toBeInTheDocument();
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
    expect(find.goTo).toHaveBeenLastCalledWith(2);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(find.goTo).toHaveBeenLastCalledWith(0);
    expect(screen.queryByLabelText("바꿀 내용")).toBeNull();
  });

  it("ignores the Enter that ends an IME composition", () => {
    const find = fakeFind({ value: "가 가" }, false);
    mountView(find);
    act(() => useVaultStore.getState().openFind("가"));
    render(<FindBar />);
    find.goTo.mockClear();
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
    expect(find.goTo).not.toHaveBeenCalled();
  });

  it("goes to the requested occurrence and repeats the search in a new view", () => {
    mountView(fakeFind({ value: "x x x" }, false));
    act(() => useVaultStore.getState().openFind("x", 2));
    render(<FindBar />);
    expect(screen.getByText("3/3")).toBeInTheDocument();
    const next = fakeFind({ value: "x x" }, true);
    act(() => mountView(next));
    expect(next.search).toHaveBeenCalledWith("x", false);
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(screen.getByLabelText("바꿀 내용")).toBeInTheDocument();
    act(() => useVaultStore.getState().openFind("y"));
    expect(screen.getByText("없음")).toBeInTheDocument();
  });

  it("replaces one match, moves past the inserted text, and replaces all", () => {
    const text = { value: "a b a" };
    mountView(fakeFind(text, true));
    act(() => useVaultStore.getState().openFind("a"));
    render(<FindBar />);
    fireEvent.change(screen.getByLabelText("바꿀 내용"), { target: { value: "aa" } });
    fireEvent.click(screen.getByText("바꾸기"));
    expect(text.value).toBe("aa b a");
    expect(screen.getByText("3/3")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("바꿀 내용"), { target: { value: "c" } });
    fireEvent.click(screen.getByText("모두 바꾸기"));
    expect(text.value).toBe("cc b c");
    expect(useVaultStore.getState().toasts[0].message).toBe("3개를 바꿨습니다.");
  });

  it("applies match case and clears the highlights on Escape", () => {
    const find = fakeFind({ value: "A a" }, false);
    mountView(find);
    act(() => useVaultStore.getState().openFind("a"));
    render(<FindBar />);
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Match Case"));
    expect(screen.getByText("1/1")).toBeInTheDocument();
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(useVaultStore.getState().isFindOpen).toBe(false);
    expect(find.clear).toHaveBeenCalled();
    expect(screen.queryByLabelText("찾기")).toBeNull();
  });
});

describe("SearchView", () => {
  const hits = (matched: string, truncated = false) => ({
    files: [
      {
        path: "C:/v/a.md",
        total: 2,
        hits: [
          { line: 1, occurrence: 0, before: "", matched, after: " one" },
          { line: 4, occurrence: 1, before: "", matched, after: " two" },
        ],
      },
    ],
    truncated,
  });
  const type = (value: string) =>
    fireEvent.change(screen.getByLabelText("모든 파일의 내용 검색"), { target: { value } });
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it("debounces, searches vaults and loose files, and opens the clicked match", async () => {
    vi.useFakeTimers();
    mockInvoke.mockResolvedValue(hits("회의", true));
    render(<SearchView />);
    type("회");
    await wait(100);
    type("회의");
    await wait(400);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith("search_text", {
      roots: ["C:/v"],
      files: ["D:/loose.txt"],
      query: "회의",
      options: { caseSensitive: false },
    });
    expect(screen.getByText(/일부만 표시/)).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("4번째 줄"));
    expect(openAt).toHaveBeenCalledWith("C:/v/a.md", { find: { query: "회의", occurrence: 1 } });
  });

  it("drops results of an outdated query", async () => {
    vi.useFakeTimers();
    let finishFirst: (r: unknown) => void = () => {};
    mockInvoke.mockImplementationOnce(() => new Promise((r) => (finishFirst = r)));
    mockInvoke.mockResolvedValueOnce(hits("new"));
    render(<SearchView />);
    type("old");
    await wait(400);
    type("new");
    await wait(400);
    await act(async () => finishFirst(hits("old")));
    expect(screen.getAllByText("new")).toHaveLength(2);
    expect(screen.queryByText("old")).toBeNull();
  });
});

describe("QuickOpen", () => {
  const options = () => screen.getAllByRole("option").map((o) => o.title);

  it("lists open files first, the one on screen last of them", () => {
    useVaultStore.setState({ isQuickOpenOpen: true });
    render(<QuickOpen />);
    expect(options()).toEqual(["D:/loose.txt", "C:/v/a.md", "C:/v/회의록.md", "C:/v/sub/beta.md"]);
  });

  it("filters and opens with the keyboard only", () => {
    useVaultStore.setState({ isQuickOpenOpen: true });
    render(<QuickOpen />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "ㅎㅇ" } });
    expect(options()).toEqual(["C:/v/회의록.md"]);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(openAt).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.keyDown(input, { key: "ArrowUp" }); // wraps to the end
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openAt).toHaveBeenCalledWith("C:/v/sub/beta.md");
    expect(useVaultStore.getState().isQuickOpenOpen).toBe(false);
  });
});

describe("SidePanel", () => {
  it("shows the outline and jumps to the clicked heading", () => {
    const goToHeading = vi.fn();
    mountView(fakeFind({ value: "" }, false), goToHeading);
    useVaultStore.setState({ sidePanel: "outline", fileContent: "# 하나\ntext\n## 둘" });
    render(<SidePanel />);
    fireEvent.click(screen.getByText("둘"));
    expect(goToHeading).toHaveBeenCalledWith(1);
  });

  it("lists documents linking here and rescans when files change", async () => {
    let onChange: () => void = () => {};
    vi.mocked(listen).mockImplementation(async (_event, handler) => {
      onChange = handler as unknown as () => void;
      return () => {};
    });
    const link = (target: string) => ({ kind: "wiki" as const, target, line: 1, context: `see [[${target}]]` });
    mockInvoke.mockResolvedValueOnce([
      { path: "C:/v/sub/beta.md", links: [link("a"), link("회의록")] },
      { path: "C:/v/a.md", links: [link("a")] },
    ]);
    useVaultStore.setState({ sidePanel: "backlinks" });
    render(<SidePanel />);
    expect(await screen.findByText("see [[a]]")).toBeInTheDocument();
    expect(screen.queryByText("see [[회의록]]")).toBeNull();
    fireEvent.click(screen.getByText("beta.md"));
    expect(openAt).toHaveBeenCalledWith("C:/v/sub/beta.md");

    mockInvoke.mockResolvedValueOnce([]);
    act(() => onChange());
    await waitFor(() => expect(screen.getByText(/링크한 문서가 없습니다/)).toBeInTheDocument(), { timeout: 2000 });
  });
});
