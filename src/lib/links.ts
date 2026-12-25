// Links between documents: finding what a link points to, and keeping links working when files move.
import type { FileNode } from "../types/tauri";
import { encodeLinkPath, safeDecode } from "./pathUtils";

export type LinkKind = "wiki" | "md";

export interface ResolvedLink {
  /** The vault file the link opens, or null if none matches. */
  path: string | null;
  /** Text after `#`, decoded. */
  anchor: string | null;
  /** Exact path to try on disk (before `path`) because it is not among the vault files. */
  candidate: string | null;
}

const DOCUMENT_EXTENSIONS = [".md", ".txt", ".json", ".svg"];
const hasDocumentExtension = (path: string): boolean => /\.(md|txt|json|svg)$/i.test(path);
/** `https:`, `mailto:`, `data:`, ... but not a drive letter. */
const hasScheme = (target: string): boolean => /^[a-z][a-z0-9+.-]+:/i.test(target);

const keyOf = (path: string): string => path.replace(/\\/g, "/").replace(/(.)\/+$/, "$1").toLowerCase();
export const samePath = (a: string, b: string): boolean => keyOf(a) === keyOf(b);

export const dirOf = (path: string): string => {
  const sep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return sep < 0 ? "" : path.slice(0, sep);
};

export const flattenFiles = (nodes: FileNode[]): string[] =>
  nodes.flatMap((n) => (n.is_dir ? flattenFiles(n.children ?? []) : [n.path]));

/** The part `..` cannot climb above (`C:`, `//server/share` or `/`), and the segments below it. */
const splitRoot = (path: string): { root: string; parts: string[] } => {
  const p = path.replace(/\\/g, "/");
  const root = /^(?:\/\/[^/]+\/[^/]+|[a-z]:|\/)/i.exec(p)?.[0] ?? "";
  return { root, parts: p.slice(root.length).split("/").filter((s) => s !== "" && s !== ".") };
};

/**
 * `relative` seen from `dir`, with `.` and `..` resolved (Tauri's asset protocol refuses `..`).
 * An absolute `relative` replaces `dir`. The result uses the separator style of `dir`.
 */
export const joinPath = (dir: string, relative: string): string => {
  const isAbsolute = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(relative);
  const { root, parts } = splitRoot(isAbsolute ? relative : `${dir}/${relative}`);
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else out.push(part);
  }
  const joined = root === "" || root === "/" ? root + out.join("/") : [root, ...out].join("/");
  return dir.includes("\\") ? joined.replace(/\//g, "\\") : joined;
};

/** Path from `dir` to `path` with forward slashes, or null if they are on different drives. */
const relativePath = (dir: string, path: string): string | null => {
  const from = splitRoot(dir);
  const to = splitRoot(path);
  if (from.root.toLowerCase() !== to.root.toLowerCase()) return null;
  let shared = 0;
  while (
    shared < from.parts.length &&
    shared < to.parts.length - 1 &&
    from.parts[shared].toLowerCase() === to.parts[shared].toLowerCase()
  ) shared++;
  return [...from.parts.slice(shared).map(() => ".."), ...to.parts.slice(shared)].join("/");
};

const indexes = new WeakMap<string[], Map<string, string>>();
const indexOf = (files: string[]): Map<string, string> => {
  let index = indexes.get(files);
  if (!index) {
    index = new Map(files.map((f) => [keyOf(f), f]));
    indexes.set(files, index);
  }
  return index;
};

const isInside = (path: string, root: string): boolean => keyOf(path).startsWith(`${keyOf(root)}/`);

const splitTarget = (target: string, kind: LinkKind): { path: string; anchor: string | null } => {
  // [[page#heading|shown text]]
  const raw = (kind === "wiki" ? target.split("|")[0] : target).trim();
  const hash = raw.indexOf("#");
  const decode = kind === "md" ? safeDecode : (s: string) => s;
  return {
    path: decode(hash < 0 ? raw : raw.slice(0, hash)).trim().replace(/\\/g, "/"),
    anchor: hash < 0 ? null : safeDecode(raw.slice(hash + 1)).trim() || null,
  };
};

export const resolveLink = (
  target: string,
  kind: LinkKind,
  fromPath: string,
  files: string[],
  roots: string[]
): ResolvedLink => {
  const { path: wanted, anchor } = splitTarget(target, kind);
  if (!wanted) return { path: fromPath || null, anchor, candidate: null };

  const index = indexOf(files);
  const find = (path: string): string | null => {
    const names = hasDocumentExtension(path) ? [path] : [path, ...DOCUMENT_EXTENSIONS.map((e) => path + e)];
    for (const name of names) {
      const hit = index.get(keyOf(name));
      if (hit) return hit;
    }
    return null;
  };

  // The document's own vault first, for paths written from the top of the vault.
  const orderedRoots = [...roots].sort((a, b) => Number(isInside(fromPath, b)) - Number(isInside(fromPath, a)));
  const fromTop = orderedRoots.map((root) => joinPath(root, wanted.replace(/^\/+/, "")));
  const besides = joinPath(dirOf(fromPath), wanted);
  const exact = wanted.startsWith("/") ? fromTop : kind === "wiki" ? [besides, ...fromTop] : [besides];
  for (const path of exact) {
    const hit = find(path);
    if (hit) return { path: hit, anchor, candidate: null };
  }

  const first = exact[0] ?? besides;
  const needsExtension = kind === "wiki" ? !hasDocumentExtension(first) : !/\.[^./\\]+$/.test(first);
  const candidate = needsExtension ? `${first}.md` : first;

  // Otherwise look for the name anywhere, but only accept it if there is no doubt which file is meant.
  const name = wanted.replace(/^(?:\.?\/)+/, "").toLowerCase();
  if (name.startsWith("../")) return { path: null, anchor, candidate };
  const suffixes = hasDocumentExtension(name) ? [name] : DOCUMENT_EXTENSIONS.map((e) => name + e);
  for (const suffix of suffixes) {
    const matches = files.filter((f) => keyOf(f).endsWith(`/${suffix}`));
    const own = matches.filter((f) => orderedRoots.length > 0 && isInside(fromPath, orderedRoots[0]) && isInside(f, orderedRoots[0]));
    const hits = own.length > 0 ? own : matches;
    if (hits.length === 1) return { path: hits[0], anchor, candidate };
    if (hits.length > 1) break;
  }
  return { path: null, anchor, candidate };
};

// --- Rewriting -----------------------------------------------------------------

/** Replace link targets, leaving code alone. `replace` returns the new target, or null to keep it. */
const mapLinks = (content: string, replace: (target: string, kind: LinkKind) => string | null): string => {
  let fence: string | null = null;
  return content
    .split("\n")
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
        return line;
      }
      if (fence) return line;

      // Blank out inline code without changing positions, then edit the original from the right.
      const visible = line.replace(/(`+)(?!`).*?[^`]\1(?!`)/g, (code) => "\0".repeat(code.length));
      const edits: { start: number; end: number; text: string }[] = [];
      const collect = (pattern: RegExp, kind: LinkKind) => {
        for (const m of visible.matchAll(pattern)) {
          const start = m.index + m[0].length - m[2].length;
          const text = replace(m[2], kind);
          if (text !== null && text !== m[2]) edits.push({ start, end: start + m[2].length, text });
        }
      };
      collect(/(\[\[)([^[\]\n]+)(?=\]\])/g, "wiki");
      collect(/(\]\(\s*)(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))+)/g, "md");
      collect(/^( {0,3}\[(?!\^)[^\]]+\]:\s*)(<[^>\n]*>|\S+)/g, "md");
      return edits
        .sort((a, b) => b.start - a.start)
        .reduce((text, e) => text.slice(0, e.start) + e.text + text.slice(e.end), line);
    })
    .join("\n");
};

const rewriteMarkdownTarget = (
  target: string,
  oldFrom: string,
  newFrom: string,
  moved: (path: string) => string,
  files: string[],
  roots: string[],
  newFiles: string[]
): string | null => {
  const bracketed = target.startsWith("<");
  const inner = bracketed ? target.slice(1, -1) : target;
  if (!inner || inner.startsWith("#") || inner.startsWith("/") || hasScheme(inner)) return null;

  const old = resolveLink(inner, "md", oldFrom, files, roots);
  // Images and other files are not in `files`; the path they were written with still says where they are.
  const isDocument = old.path !== null;
  const destination = moved(old.path ?? joinPath(dirOf(oldFrom), splitTarget(inner, "md").path));
  const now = isDocument
    ? resolveLink(inner, "md", newFrom, newFiles, roots).path
    : joinPath(dirOf(newFrom), splitTarget(inner, "md").path);
  if (now && samePath(now, destination)) return null;

  let path = relativePath(dirOf(newFrom), destination);
  if (path === null) return null;
  const written = splitTarget(inner, "md").path;
  if (isDocument && !hasDocumentExtension(written)) path = path.replace(/\.[^./]+$/, "");
  if (written.startsWith("./") && !path.startsWith("../")) path = `./${path}`;
  const hash = inner.indexOf("#");
  const anchor = hash < 0 ? "" : inner.slice(hash);
  return bracketed ? `<${path}${anchor}>` : encodeLinkPath(path) + anchor;
};

const rewriteWikiTarget = (
  target: string,
  oldFrom: string,
  newFrom: string,
  moved: (path: string) => string,
  files: string[],
  roots: string[],
  newFiles: string[]
): string | null => {
  const written = splitTarget(target, "wiki").path;
  const old = written ? resolveLink(target, "wiki", oldFrom, files, roots).path : null;
  if (!old) return null;
  const destination = moved(old);
  const pointsThere = (candidate: string): boolean => {
    const now = resolveLink(candidate, "wiki", newFrom, newFiles, roots).path;
    return now !== null && samePath(now, destination);
  };
  if (pointsThere(target)) return null;

  const rest = /[#|].*$/.exec(target)?.[0] ?? "";
  const shorten = (path: string) => (hasDocumentExtension(written) ? path : path.replace(/\.[^./]+$/, ""));
  const normalized = destination.replace(/\\/g, "/");
  const root = roots.find((r) => isInside(destination, r));
  const options = [
    normalized.slice(normalized.lastIndexOf("/") + 1),
    root ? relativePath(root, destination) : null,
    relativePath(dirOf(newFrom), destination),
  ];
  for (const option of options) {
    if (option && pointsThere(shorten(option))) return shorten(option) + rest;
  }
  return null;
};

/**
 * Update the links in one document after files moved.
 *
 * `oldFrom`/`newFrom`: where the document was and is. `moved`: new path of any old path (the same
 * path if it did not move). `files`: the vault files before the move. Links that still open the
 * same file are left exactly as written.
 */
export const rewriteLinks = (
  content: string,
  oldFrom: string,
  newFrom: string,
  moved: (path: string) => string,
  files: string[],
  roots: string[]
): string => {
  const newFiles = files.map(moved);
  return mapLinks(content, (target, kind) =>
    (kind === "wiki" ? rewriteWikiTarget : rewriteMarkdownTarget)(target, oldFrom, newFrom, moved, files, roots, newFiles)
  );
};
