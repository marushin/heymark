export interface FileNode {
  name: string;
  path: string;
  is_dir: boolean;
  children?: FileNode[];
}

/** How a file is stored on disk, needed to write it back the same way. */
export interface DocMeta {
  /** "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "cp949" */
  encoding: string;
  crlf: boolean;
  /** Changes whenever the bytes on disk change. */
  version: string;
}

/** Result of `read_file` and `read_history`. `content` always uses "\n". */
export interface DiskDocument extends DocMeta {
  content: string;
}

export type WriteOutcome =
  | { status: "saved"; version: string }
  | { status: "conflict" }
  | { status: "missing" }
  | { status: "unencodable" };

export interface HistoryEntry {
  id: string;
  timestamp: number;
  size: number;
}

export interface SearchHit {
  line: number;
  occurrence: number;
  before: string;
  matched: string;
  after: string;
}

export interface SearchResult {
  files: { path: string; hits: SearchHit[]; total: number }[];
  truncated: boolean;
}

export interface FileLinks {
  path: string;
  links: { kind: "wiki" | "md"; target: string; line: number; context: string }[];
}

/** One entry of the `fs-changed` event. */
export interface FsChange {
  path: string;
  exists: boolean;
  is_dir: boolean;
}

export type LlmProvider = 'local' | 'openai' | 'claude' | 'gemini';

export interface LlmConfig {
  provider: LlmProvider;
  endpoint: string;
  apiKey: string;
  model: string;
}

export interface DragDropPayload {
  paths: string[];
  position?: { x: number; y: number };
}

export type OpenFilePayload = string[];
