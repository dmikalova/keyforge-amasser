/**
 * The scan requests of the bridge. The page sends text, so every field is
 * checked here. No answer holds a token or a deck code.
 */
import type { ScanQueue, ScanOpts } from "../scan/queue.ts";
import { parseScanSettings, type ScanSettings } from "../scan/settings.ts";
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

/**
 * ParseOpts reads the options that an old page sends with a scan. The Archivist settings decide
 * now, so they are ignored; only "refile" is kept (this scan takes a new slot). A new page sends
 * none. A value of a wrong type is a bad request.
 */
export const parseOpts = (v: unknown): ScanOpts => {
  if (v === undefined || v === null) {
    return {};
  }
  if (!isObj(v) || (v["mode"] !== undefined && v["mode"] !== "add" && v["mode"] !== "refile")) {
    throw new Error("bad request");
  }
  const o: ScanOpts = v["mode"] === "refile" ? { mode: "refile" } : {};
  // An old page still sends these with each scan: honour them for that scan.
  if (v["fileAway"] === false) {
    o.fileAway = false;
  }
  if (typeof v["reservedBox"] === "string" && v["reservedBox"] !== "") {
    o.reservedBox = text(v["reservedBox"], 16);
  }
  return o;
};

/** DesktopEngine is the ScanEngine of the extension: the queue plus the stored settings. */
export const desktopEngine = (
  q: ScanQueue,
  settings: { get(): Promise<ScanSettings>; set(s: ScanSettings): Promise<void> },
  account: ScanAccountReader = noAccount,
): ScanEngine => {
  let settingsChain: Promise<void> = Promise.resolve();
  return {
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
    scanSettings: (next) => {
      // One read-merge-write at a time: two patches that arrive together both persist. (Only this
      // handler writes the settings; the queue only reads them.)
      const run = settingsChain.then(async () => {
        if (next !== undefined) {
          await settings.set(parseScanSettings(next, await settings.get()));
        }
        // The old page reads fillGaps from the answer: it must see its own choice.
        const now = await settings.get();
        return { ...now, fillGaps: now.fill === "lowest" };
      });
      // A failed patch does not stop the next one.
      settingsChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    assign: () => q.assign(),
    archivist: () => q.archivist(),
    onChange: (cb) => q.onChange((s) => cb({ ...s, ...account.peek() })),
  };
};
