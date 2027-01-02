/**
 * The scan requests of the bridge. The page sends text, so every field is
 * checked here. No answer holds a token or a deck code.
 */
import type { ScanQueue, ScanOpts, ScanSettings } from "../scan/queue.ts";
import type { ScanAccountReader } from "../scan/account.ts";
import type { ScanEngine, UnlinkedClone } from "./api.ts";

const noAccount: ScanAccountReader = {
  get: () => Promise.resolve({ scanAccount: null, scanAccountState: "unknown", scanAccountAt: 0 }),
  refresh: () =>
    Promise.resolve({ scanAccount: null, scanAccountState: "unknown", scanAccountAt: 0 }),
  peek: () => ({ scanAccount: null, scanAccountState: "unknown", scanAccountAt: 0 }),
  clear: () => {},
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const text = (v: unknown, max: number): string => {
  if (typeof v !== "string" || v.length > max) {
    throw new Error("bad request");
  }
  return v;
};

/** ParseOpts checks the options of a scan that came from a page. */
export const parseOpts = (v: unknown): ScanOpts => {
  if (!isObj(v) || (v["mode"] !== "add" && v["mode"] !== "refile")) {
    throw new Error("bad request");
  }
  const opts: ScanOpts = { mode: v["mode"], fileAway: v["fileAway"] === true };
  if (v["reservedBox"] !== undefined) {
    opts.reservedBox = text(v["reservedBox"], 16);
  }
  return opts;
};

/** ParseScanSettings checks the layout text and the fill option. */
export const parseScanSettings = (v: unknown): ScanSettings => {
  if (!isObj(v)) {
    throw new Error("bad request");
  }
  return { layout: text(v["layout"], 20_000), fillGaps: v["fillGaps"] === true };
};

/** DesktopEngine is the ScanEngine of the extension: the queue plus the stored settings. */
export const desktopEngine = (
  q: ScanQueue,
  settings: { get(): Promise<ScanSettings>; set(s: ScanSettings): Promise<void> },
  account: ScanAccountReader = noAccount,
): ScanEngine => ({
  scan: async (t, opts) => {
    const item = await q.scan(text(t, 2_000), parseOpts(opts));
    // The queue starts: ask who the cookie is, without holding the scan.
    void account.refresh().catch(() => undefined);
    return item;
  },
  // A worker that just started has not read its storage: wait for it.
  queue: async () => {
    await q.load();
    return q.queue();
  },
  retry: async (id) => q.retry(text(id, 32)),
  retryAll: () => q.retryAll(),
  dismissAll: () => q.dismissAll(),
  dismiss: async (id) => q.dismiss(text(id, 32)),
  setLocation: async (id, value) => {
    // The page sends any value: a wrong type or length is a refusal, not a throw.
    if (
      typeof id !== "string" ||
      id.length > 32 ||
      typeof value !== "string" ||
      value.length > 200
    ) {
      return { ok: false, error: "Bad request" };
    }
    return q.setLocation(id, value);
  },
  status: async () => {
    await q.load();
    return { ...q.status(), ...(await account.get()) };
  },
  refreshAccount: () => account.refresh(),
  linkClone: async (copyId, target) => {
    // The page sends any value: check it.
    const to: unknown = target;
    if (!isObj(to)) {
      throw new Error("bad request");
    }
    return q.linkClone(
      text(copyId, 80),
      typeof to["deckId"] === "string"
        ? { deckId: text(to["deckId"], 64) }
        : { code: text(to["code"], 200) },
    );
  },
  unlinkedClones: async (): Promise<UnlinkedClone[]> => {
    await q.load();
    return q
      .allCopies()
      .filter((c) => c.clone && c.deckId === null)
      .map((c) => ({ copyId: c.copyId, slot: c.slot, status: c.status }));
  },
  scanSettings: async (next) => {
    if (next !== undefined) {
      await settings.set(parseScanSettings(next));
    }
    return settings.get();
  },
  onChange: (cb) => q.onChange((s) => cb({ ...s, ...account.peek() })),
});
