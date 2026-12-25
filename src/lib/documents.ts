// Reading and writing documents through the backend.
import { invoke } from "@tauri-apps/api/core";
import { DiskDocument, DocMeta, WriteOutcome } from "../types/tauri";

export interface WriteOptions {
  /** Version last read. If the file on disk differs, nothing is written. Null skips the check. */
  expected?: string | null;
  encoding?: string;
  crlf?: boolean;
  /** Keep the replaced content in the history even if a copy was made moments ago. */
  alwaysSnapshot?: boolean;
}

export const readDocument = (path: string): Promise<DiskDocument> =>
  invoke<DiskDocument>("read_file", { path });

export const writeDocument = (path: string, content: string, options: WriteOptions = {}): Promise<WriteOutcome> =>
  invoke<WriteOutcome>("write_file", {
    path,
    content,
    options: {
      expected: options.expected ?? null,
      encoding: options.encoding ?? "utf-8",
      crlf: options.crlf ?? false,
      alwaysSnapshot: options.alwaysSnapshot ?? false,
    },
  });

export const metaOf = ({ encoding, crlf, version }: DocMeta): DocMeta => ({ encoding, crlf, version });

let chain: Promise<unknown> = Promise.resolve();

/**
 * Run disk work strictly one after another. Each save compares the version the previous one
 * produced, so two at once would look like a conflict with ourselves.
 */
export const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
  const result = chain.then(work, work);
  chain = result.catch(() => {});
  return result;
};
