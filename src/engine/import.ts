/**
 * The import requests of the bridge. The page sends text, so every field is
 * checked here. No answer holds a token or a deck code.
 */
import { isSeparator, limits, type Separator } from "../import/archivist.ts";
import type { ImportQueue, ImportStatus } from "../import/queue.ts";

const sep = (v: unknown): Separator => {
  if (v === undefined) {
    return "space";
  }
  if (!isSeparator(v)) {
    throw new Error("bad request");
  }
  return v;
};

const file = (v: unknown): string => {
  // The parser checks the size in bytes; this stops a huge value early.
  if (typeof v !== "string" || v.length > limits.bytes + 1) {
    throw new Error("bad request");
  }
  return v;
};

export const importEngine = (q: ImportQueue) => ({
  parse: async (text: unknown, separator?: unknown) => q.parse(file(text), sep(separator)),
  start: async (text: unknown, separator?: unknown) => q.start(file(text), sep(separator)),
  status: (): Promise<ImportStatus> => q.getStatus(),
  cancel: (): Promise<ImportStatus> => q.cancel(),
});
