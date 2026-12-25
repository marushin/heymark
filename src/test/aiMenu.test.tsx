import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Editor, rootCtx, defaultValueCtx, editorViewCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { getMarkdown } from "@milkdown/kit/utils";
import { TextSelection } from "@milkdown/kit/prose/state";
import { AIFloatingMenu, stripOuterFence, type AiTarget } from "../components/AIFloatingMenu";
import { captureAiTarget, findMatches } from "../components/MarkdownEditor";
import { literalPattern } from "../components/PlainTextEditor";
import { useVaultStore } from "../store/useVaultStore";

vi.mock("../components/DiffView", () => ({
  DiffView: ({ before, after }: { before: string; after: string }) => <pre>{before}{after}</pre>,
}));

const answer = (text: string, extra = {}) =>
  new Response(JSON.stringify({ content: [{ type: "text", text }], stop_reason: "end_turn", ...extra }));

const fetchMock = vi.fn();
const target = (): AiTarget & { apply: ReturnType<typeof vi.fn>; insertBelow: ReturnType<typeof vi.fn> } => ({
  markdown: "**원문** 텍스트",
  apply: vi.fn(() => true),
  insertBelow: vi.fn(() => true),
});

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  useVaultStore.setState({ activeLlmId: "claude", isProcessing: false, toasts: [], aiPresets: [], aiTranslateLanguage: "한국어" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = (t: AiTarget) =>
  render(<AIFloatingMenu position={{ top: 0, left: 0 }} getTarget={() => t} onClose={() => {}} />);

describe("AI menu", () => {
  it("shows the suggestion first and applies it only when asked", async () => {
    fetchMock.mockImplementation(async () => answer("**수정** 텍스트"));
    const t = target();
    show(t);
    fireEvent.change(screen.getByLabelText("번역할 언어"), { target: { value: "English" } });
    fireEvent.click(screen.getByText("번역"));
    await screen.findByRole("dialog");
    expect(t.apply).not.toHaveBeenCalled();

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.system).toContain("Keep the Markdown formatting");
    expect(body.messages[0].content).toContain("English");
    expect(body.messages[0].content).toContain("**원문** 텍스트");

    fireEvent.click(screen.getByText("다시 생성"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText("적용")).toBeEnabled());
    fireEvent.click(screen.getByText("적용"));
    expect(t.apply).toHaveBeenCalledWith("**수정** 텍스트");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("can insert below or be cancelled", async () => {
    fetchMock.mockImplementation(async () => answer("결과"));
    const t = target();
    show(t);
    fireEvent.click(screen.getByText("줄이기"));
    fireEvent.click(await screen.findByText("아래에 삽입"));
    expect(t.insertBelow).toHaveBeenCalledWith("결과");

    fireEvent.click(screen.getByText("줄이기"));
    fireEvent.click(await screen.findByText("취소"));
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.insertBelow).toHaveBeenCalledTimes(1);
  });

  it("reports failures as toasts and never offers a cut-off answer", async () => {
    fetchMock.mockResolvedValueOnce(answer("잘린", { stop_reason: "max_tokens" }));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 }));
    show(target());
    fireEvent.click(screen.getByText("줄이기"));
    await waitFor(() => expect(useVaultStore.getState().toasts).toHaveLength(1));
    fireEvent.click(await screen.findByText("줄이기"));
    await waitFor(() => expect(useVaultStore.getState().toasts).toHaveLength(2));
    expect(useVaultStore.getState().toasts[1].message).toContain("bad key");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("saves, uses and deletes instructions", async () => {
    fetchMock.mockImplementation(async () => answer("결과"));
    show(target());
    fireEvent.click(screen.getByText("고치기"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "더 정중하게" } });
    fireEvent.click(screen.getByTitle("자주 쓰는 지시문으로 저장"));
    expect(useVaultStore.getState().aiPresets).toEqual(["더 정중하게"]);
    fireEvent.click(screen.getByText("더 정중하게"));
    await screen.findByRole("dialog");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).messages[0].content).toContain("더 정중하게");
    fireEvent.click(screen.getByText("취소"));
    fireEvent.click(await screen.findByTitle("지시문 삭제"));
    expect(useVaultStore.getState().aiPresets).toEqual([]);
  });

  it("unwraps an answer in a code fence unless the text was code", () => {
    expect(stripOuterFence("```markdown\n# a\n```", "# b")).toBe("# a");
    expect(stripOuterFence("```js\na\n```", "```js\nb\n```")).toBe("```js\na\n```");
    expect(stripOuterFence("a\n```\nb\n```", "a")).toBe("a\n```\nb\n```");
  });
});

describe("AI target in the editor", () => {
  /** Select from the start of `first` to the end of `last` and run `use` on the target. */
  const withSelection = async (md: string, first: string, last: string, use: (t: AiTarget) => void) => {
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.createElement("div"));
        ctx.set(defaultValueCtx, md);
      })
      .use(commonmark)
      .use(gfm)
      .create();
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const from = findMatches(view.state.doc, literalPattern(first, true))[0].from;
      const to = findMatches(view.state.doc, literalPattern(last, true))[0].to;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
      use(captureAiTarget(ctx, null)!);
    });
    const out = editor.action(getMarkdown()).trim();
    await editor.destroy();
    return out;
  };

  it("sends formatting and puts an inline answer back in place", async () => {
    const out = await withSelection("* 앞 **굵은** 글 뒤\n", "굵은", "글", (t) => {
      expect(t.markdown).toBe("**굵은** 글");
      expect(t.apply("**새** 말")).toBe(true);
    });
    expect(out).toBe("* 앞 **새** 말 뒤");
  });

  it("replaces several blocks and keeps the rest", async () => {
    const out = await withSelection("# 제목\n\n하나\n\n둘\n\n끝\n", "하나", "둘", (t) => {
      expect(t.markdown).toBe("하나\n\n둘");
      t.apply("* 가\n* 나");
    });
    expect(out).toBe("# 제목\n\n* 가\n* 나\n\n끝");
  });

  it("inserts below the block and refuses once the document changed", async () => {
    const out = await withSelection("하나\n\n둘\n", "하나", "하나", (t) => {
      expect(t.insertBelow("새 문단")).toBe(true);
      expect(t.apply("늦은 답")).toBe(false);
    });
    expect(out).toBe("하나\n\n새 문단\n\n둘");
  });
});
