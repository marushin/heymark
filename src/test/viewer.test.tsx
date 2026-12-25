import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { MarkdownViewer } from "../components/MarkdownViewer";
import { getView } from "../lib/editorBridge";
import { useVaultStore } from "../store/useVaultStore";

vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn(() => Promise.resolve()) }));

const actions = {
  openAt: vi.fn(() => Promise.resolve()),
  toggleTask: vi.fn(() => Promise.resolve()),
  showToast: vi.fn(),
  openFind: vi.fn(),
  clearPendingTarget: vi.fn(() => useVaultStore.setState({ pendingTarget: null })),
};
const file = (path: string) => ({ name: path.split("/").pop()!, path, is_dir: false });

const show = (path: string, content: string, more: object = {}) =>
  useVaultStore.setState({
    tabs: [path], activeTabIndex: 0, fileContent: content, loadError: null, isEditing: false, pendingTarget: null,
    docMeta: { encoding: "utf-8", crlf: false, version: "1" },
    vaultPaths: ["/v"], vaults: [{ path: "/v", tree: [file("/v/a.md"), file("/v/b.md")] }],
    ...actions, ...more,
  } as any);

const mount = async () => {
  const view = render(<section className="viewer-content"><MarkdownViewer /></section>);
  await waitFor(() => expect(view.container.querySelector(".markdown-body")).not.toBeNull());
  return view.container;
};

beforeAll(() => {
  // jsdom has no layout
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(invoke).mockResolvedValue({ exists: false, is_dir: false });
});

describe("MarkdownViewer", () => {
  it("opens links, scrolls to anchors and reports missing targets", async () => {
    show("/v/a.md", "# 제목 하나\n\n[b](b.md#x) [[b|비]] [here](#제목-하나) [[#제목 하나]] [gone](gone.md)");
    const root = await mount();
    const [b, wiki, here, wikiHere, gone] = root.querySelectorAll("a");

    fireEvent.click(b);
    await waitFor(() => expect(actions.openAt).toHaveBeenCalledWith("/v/b.md", { anchor: "x" }));
    fireEvent.click(wiki);
    await waitFor(() => expect(actions.openAt).toHaveBeenCalledWith("/v/b.md", undefined));

    fireEvent.click(here);
    fireEvent.click(wikiHere);
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(2));

    fireEvent.click(gone);
    await waitFor(() => expect(actions.showToast).toHaveBeenCalledWith(expect.stringContaining("gone.md"), "error"));
    expect(actions.openAt).toHaveBeenCalledTimes(2);
  });

  it("opens a file that exists on disk but is not in a vault", async () => {
    show("/other/x.md", "[n](sub/n.md)");
    vi.mocked(invoke).mockResolvedValue({ exists: true, is_dir: false });
    fireEvent.click((await mount()).querySelector("a")!);
    await waitFor(() => expect(actions.openAt).toHaveBeenCalledWith("/other/sub/n.md", undefined));
  });

  it("asks the store to toggle a task instead of changing the box itself", async () => {
    show("/v/a.md", "text\n\n- [ ] do");
    const box = (await mount()).querySelector<HTMLInputElement>("input")!;
    fireEvent.click(box);
    expect(actions.toggleTask).toHaveBeenCalledWith(2);
    expect(box.checked).toBe(false);
  });

  it("shows .txt as written and .svg as an image", async () => {
    show("/v/n.txt", "a\nb *c*");
    expect((await mount()).querySelector("pre")?.textContent).toBe("a\nb *c*");
    act(() => show("/v/i.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'));
    await waitFor(() => expect(document.querySelector("img.svg-document")?.getAttribute("src")).toMatch(/^data:image\/svg/));
    expect(document.querySelector("script")).toBeNull();
  });

  it("finds text across inline formatting but not across paragraphs", async () => {
    show("/v/a.md", "Hello **wor**ld hello\n\nab\n\ncd");
    await mount();
    const find = getView()!.find!;
    expect(find.search("hello", false)).toBe(2);
    expect(find.search("hello", true)).toBe(1);
    expect(find.search("world h", false)).toBe(1);
    expect(find.search("abcd", false)).toBe(0);
    expect(find.search("(", false)).toBe(0);
    find.goTo(0);
    find.clear();
  });

  it("goes to the pending heading or match once the document is on screen", async () => {
    show("/v/a.md", "# One\n\n## Two", { pendingTarget: { path: "/v/a.md", anchor: "two" } });
    const root = await mount();
    await waitFor(() => expect(actions.clearPendingTarget).toHaveBeenCalled());
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(root.querySelector("h2"));
    act(() => useVaultStore.setState({ pendingTarget: { path: "/v/a.md", find: { query: "Two", occurrence: 0 } } }));
    await waitFor(() => expect(actions.openFind).toHaveBeenCalledWith("Two", 0));
  });

  it("remembers the scroll position of each document", async () => {
    show("/v/a.md", "A");
    const root = await mount();
    const scroller = root.querySelector<HTMLElement>(".viewer-content")!;
    scroller.scrollTop = 800;
    fireEvent.scroll(scroller);
    act(() => show("/v/b.md", "B"));
    await waitFor(() => expect(root.textContent).toContain("B"));
    expect(scroller.scrollTop).toBe(0);
    act(() => show("/v/a.md", "A"));
    await waitFor(() => expect(root.textContent).toContain("A"));
    expect(scroller.scrollTop).toBe(800);
  });

  it("never shows one document's content under another's path while loading", async () => {
    show("/v/a.md", "A text");
    const root = await mount();
    act(() => useVaultStore.setState({ tabs: ["/v/b.md"], docMeta: null }));
    expect(root.querySelector(".viewer-loading")).not.toBeNull();
    expect(root.textContent).not.toContain("A text");
  });
});