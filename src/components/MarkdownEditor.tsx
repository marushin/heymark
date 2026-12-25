import React, { useEffect, useRef, useState } from "react";
import { Crepe } from "@milkdown/crepe";
import { Milkdown, MilkdownProvider, useEditor } from "@milkdown/react";
import { useVaultStore } from "../store/useVaultStore";
import { $prose, getMarkdown, insert } from "@milkdown/kit/utils";
import { editorViewCtx, parserCtx, remarkCtx, serializerCtx } from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Slice, type Node as ProseNode } from "@milkdown/kit/prose/model";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import { uploadConfig } from "@milkdown/kit/plugin/upload";
import { Image as ImageIcon } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AIFloatingMenu, type AiTarget } from "./AIFloatingMenu";
import { literalPattern, usePendingTarget } from "./PlainTextEditor";
import {
  prepareMarkdownForEditor,
  cleanMarkdownFromEditor,
  splitFrontmatter,
  toAssetUrl,
} from "../lib/editorMarkdown";
import { createPreserver, type SyntaxTree } from "../lib/preserveOriginal";
import { registerView } from "../lib/editorBridge";
import { joinPath } from "../lib/links";
import { parentDirOf, safeDecode } from "../lib/pathUtils";

import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";
import "../styles/editor.css";

// Re-exported for existing imports/tests; the implementations live in lib/editorMarkdown.
export { prepareMarkdownForEditor, cleanMarkdownFromEditor };

// --- Find -------------------------------------------------------------------

interface Match {
  from: number;
  to: number;
}
interface FindState {
  pattern: RegExp | null;
  matches: Match[];
  current: number;
}
const NO_FIND: FindState = { pattern: null, matches: [], current: -1 };
const findKey = new PluginKey<FindState>("heymark-find");

/** Matches inside each text block, as document positions. */
export const findMatches = (doc: ProseNode, pattern: RegExp): Match[] => {
  const matches: Match[] = [];
  doc.descendants((block, pos) => {
    if (!block.isTextblock) return true;
    // One character per document position, so an offset in `text` is an offset in the block.
    let text = "";
    block.descendants((node, offset) => {
      text = text.padEnd(offset, "\ufffc");
      if (node.isText) text += node.text;
    });
    for (const m of text.matchAll(pattern)) {
      matches.push({ from: pos + 1 + m.index, to: pos + 1 + m.index + m[0].length });
    }
    return false;
  });
  return matches;
};

const findPlugin = $prose(
  () =>
    new Plugin<FindState>({
      key: findKey,
      state: {
        init: () => NO_FIND,
        apply: (tr, value) => {
          const next: FindState = tr.getMeta(findKey) ?? value;
          return tr.docChanged && next.pattern ? { ...next, matches: findMatches(tr.doc, next.pattern) } : next;
        },
      },
      props: {
        decorations: (state) => {
          const find = findKey.getState(state);
          if (!find || find.matches.length === 0) return null;
          return DecorationSet.create(
            state.doc,
            find.matches.map((m, i) =>
              Decoration.inline(m.from, m.to, { class: i === find.current ? "find-match current" : "find-match" })
            )
          );
        },
      },
    })
);

const scrollToPosition = (view: EditorView, pos: number) => {
  const { node } = view.domAtPos(pos);
  const element = node instanceof Element ? node : node.parentElement;
  element?.scrollIntoView({ block: "center" });
};

// --- Editor -----------------------------------------------------------------

/** One mounted editor for one file. */
interface Session {
  crepe: Crepe;
  /** The document as it should be saved. */
  content: () => string;
  alive: boolean;
}

const EditorInner: React.FC<{ onSession: (session: Session | null) => void }> = ({ onSession }) => {
  const editContent = useVaultStore((s) => s.editContent);
  const updateEditContent = useVaultStore((s) => s.updateEditContent);
  const handleImageUpload = useVaultStore((s) => s.handleImageUpload);
  const activePath = useVaultStore((s) => s.editPath);
  const sessionRef = useRef<Session | null>(null);

  useEffect(
    () => () => {
      if (sessionRef.current) sessionRef.current.alive = false;
      onSession(null);
    },
    [onSession]
  );

  // This component is remounted per file and per editing session (see the key in
  // MarkdownEditor), so reading `editContent` once, here, is correct.
  useEditor((root) => {
    // The editor only sees the body; the YAML frontmatter is kept aside and re-attached on
    // every change, because the commonmark preset would mangle it (F-04).
    const { frontmatter, body } = splitFrontmatter(editContent);

    const crepe = new Crepe({
      root,
      defaultValue: prepareMarkdownForEditor(body, activePath),
      featureConfigs: {
        [Crepe.Feature.ImageBlock]: {
          onUpload: async (file: File) => {
            const link = await handleImageUpload(file);
            if (link) {
              // handleImageUpload returns "![name](assets/name.png)"
              // Extract the relative src and convert to Tauri asset URL
              const match = link.match(/!\[.*?\]\((.*?)\)/);
              const relativeSrc = match ? safeDecode(match[1]) : '';

              // Build absolute path for Tauri asset protocol
              const parentDir = activePath ? parentDirOf(activePath) : null;
              if (parentDir !== null && relativeSrc) {
                return toAssetUrl(joinPath(parentDir, relativeSrc));
              }
              return relativeSrc;
            }
            return '';
          },
        },
      },
    });

    crepe.editor.use(findPlugin);
    crepe.editor.config((ctx) => {
      ctx.update(uploadConfig.key, (prev) => ({
        ...prev,
        // Let the upload plugin handle pasted images that arrive with an HTML flavour too,
        // so there is exactly one paste path (F-15).
        enableHtmlFileUploader: true,
        uploader: async (files, schema) => {
          const images = Array.from(files).filter(file => file.type.includes('image'));

          return await Promise.all(
            images.map(async (image) => {
              const link = await handleImageUpload(image);
              if (link) {
                const match = link.match(/!\[.*?\]\((.*?)\)/);
                const relativeSrc = match ? match[1] : link;

                const preparedSrc = prepareMarkdownForEditor(`![alt](${relativeSrc})`, activePath);
                const srcMatch = preparedSrc.match(/!\[.*?\]\((.*?)\)/);
                const finalSrc = srcMatch ? srcMatch[1] : relativeSrc;

                return schema.nodes.image.createAndFill({
                  src: finalSrc,
                  alt: image.name
                })!;
              }
              return schema.nodes.image.createAndFill({
                src: "",
                alt: image.name
              })!;
            })
          );
        }
      }));
    });

    /** Editor output -> file content; replaced once the editor can say what it writes unedited. */
    let toContent = (markdown: string) => frontmatter + cleanMarkdownFromEditor(markdown, activePath);
    const session: Session = {
      crepe,
      content: () => toContent(crepe.editor.action(getMarkdown())),
      alive: true,
    };
    sessionRef.current = session;

    crepe.on((listener) => {
      listener.mounted((ctx: Ctx) => {
        if (!session.alive) return;
        const clean = (markdown: string) => cleanMarkdownFromEditor(markdown, activePath);
        const remark = ctx.get(remarkCtx);
        const preserve = createPreserver(body, clean(getMarkdown()(ctx)), (md) => remark.parse(md) as SyntaxTree);
        toContent = (markdown) => frontmatter + preserve(clean(markdown));
        onSession(session);
      });
      listener.markdownUpdated((_ctx, markdown, prevMarkdown) => {
        if (session.alive && markdown !== prevMarkdown) updateEditContent(toContent(markdown));
      });
    });

    return crepe;
  }, []);

  return <Milkdown />;
};

// --- AI: the selected text as markdown, and putting an answer back ------------

/** The selection as an AI target, or null if there is nothing usable selected. */
export const captureAiTarget = (ctx: Ctx, activePath: string | null): AiTarget | null => {
  const view = ctx.get(editorViewCtx);
  const { doc, selection } = view.state;
  const { from, to, $from, $to } = selection;
  if (selection.empty) return null;

  const isInline = $from.sameParent($to) && $from.parent.isTextblock;
  const isCode = isInline && !!$from.parent.type.spec.code;
  /** Nothing of the first and last top-level blocks is left outside the selection. */
  const isWholeBlocks =
    $from.depth > 0 &&
    $to.depth > 0 &&
    (!isInline || $from.depth === 1) &&
    doc.textBetween($from.start(1), from, null, "\ufffc") === "" &&
    doc.textBetween(to, $to.end(1), null, "\ufffc") === "";

  let markdown: string;
  if (isCode) {
    markdown = doc.textBetween(from, to, "\n");
  } else if (isInline) {
    // Only the text itself: a word inside a list item or heading must not bring its marker along.
    const inline = $from.parent.content.cut($from.parentOffset, $to.parentOffset);
    const paragraph = doc.type.schema.nodes.paragraph.create(null, inline);
    markdown = ctx.get(serializerCtx)(doc.type.create(null, paragraph));
  } else {
    markdown = getMarkdown({ from, to })(ctx);
  }
  // Also keeps absolute paths on this computer (asset URLs) out of the request.
  markdown = isCode ? markdown : cleanMarkdownFromEditor(markdown, activePath).trim();
  if (!markdown.trim()) return null;

  const parse = (text: string) => ctx.get(parserCtx)(prepareMarkdownForEditor(text, activePath));
  /** Change the document, but only if it is still the one the request was made for (F-19). */
  const change = (edit: (text: string) => void) => (text: string): boolean => {
    if (view.isDestroyed || !view.state.doc.eq(doc)) return false;
    edit(text);
    return true;
  };

  return {
    markdown,
    apply: change((text) => {
      const { tr } = view.state;
      if (isCode) {
        view.dispatch(tr.insertText(text, from, to).scrollIntoView());
        return;
      }
      const result = parse(text);
      if (!result) return;
      const only = result.childCount === 1 ? result.firstChild : null;
      if (isInline && only?.type.name === "paragraph") {
        tr.replaceWith(from, to, only.content);
      } else if (isWholeBlocks) {
        tr.replaceWith($from.before(1), $to.after(1), result.content);
      } else {
        // Join the ends with the surrounding text no deeper than the selection was open.
        const selected = doc.slice(from, to, true);
        const open = Slice.maxOpen(result.content);
        tr.replace(
          from,
          to,
          new Slice(
            result.content,
            Math.min(selected.openStart, open.openStart),
            Math.min(selected.openEnd, open.openEnd)
          )
        );
      }
      view.dispatch(tr.scrollIntoView());
    }),
    insertBelow: change((text) => {
      const result = isCode ? null : parse(text);
      const below = $to.depth > 0 ? $to.after(1) : to;
      const content = result
        ? result.content
        : doc.type.schema.nodes.code_block.create($from.parent.attrs, doc.type.schema.text(text));
      view.dispatch(view.state.tr.insert(below, content).scrollIntoView());
    }),
  };
};

// --- Component ----------------------------------------------------------------

export const MarkdownEditor: React.FC = () => {
  const handleImageUpload = useVaultStore((s) => s.handleImageUpload);
  const updateEditContent = useVaultStore((s) => s.updateEditContent);
  const activePath = useVaultStore((s) => s.editPath);
  const editSession = useVaultStore((s) => s.editSession);
  const viewerSettings = useVaultStore((s) => s.viewerSettings);
  const [session, setSession] = useState<Session | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [aiPosition, setAiPosition] = useState<{ top: number; left: number } | null>(null);

  const withView = <T,>(use: (view: EditorView) => T, fallback: T): T =>
    session?.alive ? session.crepe.editor.action((ctx) => use(ctx.get(editorViewCtx))) : fallback;

  const goToHeading = (index: number) =>
    withView((view) => {
      let seen = 0;
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === "heading" && seen++ === index) scrollToPosition(view, pos + 1);
        return !node.isTextblock;
      });
    }, undefined);

  useEffect(() => {
    if (!session) return;
    const setFind = (view: EditorView, state: FindState) => view.dispatch(view.state.tr.setMeta(findKey, state));
    const current = (view: EditorView) => findKey.getState(view.state) ?? NO_FIND;

    return registerView({
      flush: () => {
        if (session.alive) updateEditContent(session.content());
      },
      goToHeading,
      find: {
        search: (query, caseSensitive) =>
          withView((view) => {
            const pattern = query ? literalPattern(query, caseSensitive) : null;
            const matches = pattern ? findMatches(view.state.doc, pattern) : [];
            setFind(view, { pattern, matches, current: current(view).current });
            return matches.length;
          }, 0),
        goTo: (index) =>
          withView((view) => {
            const find = current(view);
            if (!find.matches[index]) return;
            setFind(view, { ...find, current: index });
            scrollToPosition(view, find.matches[index].from);
            // Only exists for a match outside code blocks, which draw their own text.
            view.dom.querySelector(".find-match.current")?.scrollIntoView({ block: "center" });
          }, undefined),
        replace: (index, text) =>
          withView((view) => {
            const match = current(view).matches[index];
            if (!match) return false;
            view.dispatch(view.state.tr.insertText(text, match.from, match.to));
            return true;
          }, false),
        replaceAll: (text) =>
          withView((view) => {
            const { matches } = current(view);
            if (matches.length === 0) return 0;
            const { tr } = view.state;
            // Last first, so the earlier positions stay valid.
            for (const m of [...matches].reverse()) tr.insertText(text, m.from, m.to);
            view.dispatch(tr);
            return matches.length;
          }, 0),
        clear: () => withView((view) => setFind(view, NO_FIND), undefined),
      },
    });
    // The callbacks only depend on the session and store actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  usePendingTarget(session !== null, goToHeading);

  useEffect(() => {
    const handleSelectionChange = () => {
      // If focus is inside the AI menu (e.g., typing in the prompt input), do not close the menu
      if (document.activeElement?.closest('.ai-floating-menu, .ai-compare-modal')) {
        return;
      }

      const selection = window.getSelection();
      const isInEditor =
        !!selection &&
        !selection.isCollapsed &&
        !!wrapperRef.current?.contains(selection.anchorNode) &&
        selection.toString().trim() !== "";
      if (!isInEditor) {
        setAiPosition(null);
        return;
      }
      try {
        const rect = selection.getRangeAt(0).getBoundingClientRect();
        setAiPosition({ top: rect.bottom, left: rect.left });
      } catch {
        // Range might be invalid
      }
    };

    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, []);

  /** Copy an image into assets/ and insert it at the cursor. */
  const insertImageFromPath = async (path: string) => {
    const link = await handleImageUpload(path);
    if (link && session?.alive) {
      session.crepe.editor.action(insert(prepareMarkdownForEditor(link, activePath)));
    }
  };

  const handleImageInsert = async () => {
    const selected = await openDialog({
      multiple: false,
      filters: [{
        name: 'Image',
        extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']
      }]
    });

    if (selected && typeof selected === 'string') {
      await insertImageFromPath(selected);
    }
  };

  // Images dropped from the OS arrive as a Tauri drag-drop event (useAppEvents), not as an
  // HTML5 drop, so they are forwarded here (F-15).
  useEffect(() => {
    const onInsertImage = (e: Event) => {
      const path = (e as CustomEvent<string>).detail;
      if (typeof path === "string") void insertImageFromPath(path);
    };
    window.addEventListener("heymark:insert-image", onInsertImage);
    return () => window.removeEventListener("heymark:insert-image", onInsertImage);
  });

  return (
    <div
      ref={wrapperRef}
      className="markdown-editor-wrapper"
      style={{
        position: "relative",
        height: "100%",
        overflowY: "auto",
        ['--viewer-letter-spacing' as any]: `${viewerSettings?.letterSpacing ?? 0}em`,
        ['--viewer-line-height' as any]: viewerSettings?.lineHeight ?? 1.6,
        ['--viewer-font-scale' as any]: viewerSettings?.fontScale ?? 1.0,
      }}
    >
      <div className="editor-toolbar-mini">
        <button
          className="editor-toolbar-btn"
          onClick={handleImageInsert}
          title="Insert Image"
        >
          <ImageIcon size={16} />
        </button>
      </div>
      {/* Remount per file and session so the editor content always matches the file (F-08) */}
      <MilkdownProvider key={`${editSession}:${activePath ?? ""}`}>
        <EditorInner onSession={setSession} />
      </MilkdownProvider>
      <AIFloatingMenu
        position={aiPosition}
        getTarget={() =>
          session?.alive ? session.crepe.editor.action((ctx) => captureAiTarget(ctx, activePath)) : null
        }
        onClose={() => setAiPosition(null)}
      />
    </div>
  );
};
