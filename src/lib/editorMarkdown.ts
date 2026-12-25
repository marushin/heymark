import { convertFileSrc } from "@tauri-apps/api/core";
import { joinPath } from "./links";
import { encodeLinkPath, parentDirOf, safeDecode } from "./pathUtils";

// Pure helpers that bridge the file's markdown and the WYSIWYG (Milkdown) editor.

// ![alt](src "title") where src may contain spaces and one level of balanced parentheses.
// src is lazy so an optional trailing title is captured separately and never treated as path.
const IMAGE_RE = /!\[(.*?)\]\(((?:[^()\n]|\([^()\n]*\))*?)(\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

const isRemoteOrAsset = (src: string): boolean =>
  src.startsWith("http") ||
  src.startsWith("data:") ||
  src.startsWith("asset:") ||
  src.startsWith("http://asset.localhost") ||
  src.startsWith("https://asset.localhost");

/** Absolute (forward-slash) file path -> Tauri asset URL. Parentheses are encoded so the
 * URL survives a markdown round trip (encodeURIComponent leaves them alone). */
export const toAssetUrl = (absolutePath: string): string =>
  convertFileSrc(absolutePath.replace(/\\/g, "/"))
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");

/** The file path inside a Tauri asset URL, or null for any other URL. */
const pathFromAssetUrl = (src: string): string | null => {
  const m = safeDecode(src).match(/^(?:https?:\/\/asset\.localhost|asset:\/\/localhost)\/(.*)$/);
  return m ? m[1].replace(/\\/g, "/") : null;
};

/** `target` as seen from `dir`, using `../` where needed. Null if they are on different drives. */
export const relativePath = (dir: string, target: string): string | null => {
  const from = dir.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  const to = target.replace(/\\/g, "/").split("/");
  let same = 0;
  while (same < from.length && same < to.length - 1 && from[same].toLowerCase() === to[same].toLowerCase()) same++;
  // The common part must include the drive ("C:"), or server and share ("//server/share").
  const root = from[0] === "" && from[1] === "" ? 4 : from[0] === "" ? 2 : 1;
  if (same < root && same < from.length) return null;
  return [...from.slice(same).map(() => ".."), ...to.slice(same)].join("/");
};

/** Convert relative image paths to Tauri asset URLs for editor rendering. */
export const prepareMarkdownForEditor = (content: string, activePath: string | null): string => {
  if (!activePath) return content;

  const parentDir = parentDirOf(activePath);
  if (parentDir === null) return content;

  return content.replace(IMAGE_RE, (match, alt, src: string, title?: string) => {
    if (isRemoteOrAsset(src)) return match;

    // The file stores percent-encoded paths (F-11); the filesystem path is the decoded form.
    // The asset protocol refuses paths that contain `..`, so they are resolved here.
    const absolutePath = joinPath(parentDir, safeDecode(src).replace(/\\/g, "/"));

    return `![${alt}](${toAssetUrl(absolutePath)}${title ?? ""})`;
  });
};

/** Restore `[[wikilink]]` text that the commonmark serializer escaped as `\[\[...]]`. */
export const restoreWikilinks = (content: string): string =>
  content.replace(/\\\[\\\[([^\n]*?)\\?\]\\?\]/g, (_m, inner: string) =>
    `[[${inner.replace(/\\([\\`*_{}\[\]()#+\-.!~<>|])/g, "$1")}]]`
  );

/** Convert Tauri asset URLs back to relative paths and undo serializer escaping. */
export const cleanMarkdownFromEditor = (content: string, activePath: string | null): string => {
  let result = content;

  const parentDirRaw = activePath ? parentDirOf(activePath) : null;
  if (activePath && parentDirRaw !== null) {
    result = result.replace(IMAGE_RE, (match, alt, src: string, title?: string) => {
      const path = pathFromAssetUrl(src);
      const relative = path && relativePath(parentDirRaw, path);
      return relative ? `![${alt}](${encodeLinkPath(relative)}${title ?? ""})` : match;
    });
  }

  return restoreWikilinks(result);
};

// --- YAML frontmatter -------------------------------------------------------
// The commonmark preset has no frontmatter support: it would turn `---` into `***` and
// mangle the YAML. The editor only ever sees the body; the block is re-attached on save.

export const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

export const splitFrontmatter = (content: string): { frontmatter: string; body: string } => {
  const m = content.match(FRONTMATTER_RE);
  if (!m) return { frontmatter: "", body: content };
  return { frontmatter: m[0], body: content.slice(m[0].length) };
};
