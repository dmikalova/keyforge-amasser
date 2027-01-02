import { MvPacer } from "../src/mvpace.ts";
import type { LogFields } from "../src/log.ts";
import type { Fetch } from "../src/http.ts";
import { Dok } from "../src/sites/dok.ts";
import { Kfc } from "../src/sites/kfc.ts";
import { Mv } from "../src/sites/mv.ts";
import { Tco } from "../src/sites/tco.ts";
import { type KV, Store } from "../src/store.ts";
import { Engine, type Pace } from "../src/sync.ts";
import type { Status } from "../src/types.ts";

/** MemoryKV is chrome.storage.local in memory. */
export class MemoryKV implements KV {
  data: Record<string, unknown> = {};

  get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
    const copy = structuredClone(this.data);
    if (keys === undefined || keys === null) {
      return Promise.resolve(copy);
    }
    const out: Record<string, unknown> = {};
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      if (k in copy) {
        out[k] = copy[k];
      }
    }
    return Promise.resolve(out);
  }

  set(items: Record<string, unknown>): Promise<void> {
    Object.assign(this.data, structuredClone(items));
    return Promise.resolve();
  }

  remove(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      delete this.data[k];
    }
    return Promise.resolve();
  }
}

export interface Call {
  method: string;
  url: string;
  body: unknown;
  auth: string;
  xauth: string;
  credentials: string;
}

export type Handler = (
  c: Call,
) => { status?: number; json?: unknown; headers?: Record<string, string> } | undefined;

/** FakeFetch answers each call with the first handler that returns an answer. */
export class FakeFetch {
  calls: Call[] = [];
  handlers: Handler[] = [];
  /** While set, each answer waits for it: a test holds a sync in its first call. */
  hold: Promise<void> | null = null;

  on(
    method: string,
    url: string | RegExp,
    answer: (c: Call) => { status?: number; json?: unknown; headers?: Record<string, string> },
  ): this {
    this.handlers.push((c) => {
      const hit = typeof url === "string" ? c.url === url : url.test(c.url);
      return c.method === method && hit ? answer(c) : undefined;
    });
    return this;
  }

  fetch: Fetch = (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = init?.body;
    const c: Call = {
      method: init?.method ?? "GET",
      url,
      body: typeof raw === "string" ? (JSON.parse(raw) as unknown) : null,
      auth: headers["authorization"] ?? "",
      xauth: headers["x-authorization"] ?? "",
      credentials: init?.credentials ?? "",
    };
    this.calls.push(c);
    for (const h of this.handlers) {
      const a = h(c);
      if (a !== undefined) {
        // A 204 must have a null body.
        const body = a.json === undefined ? null : JSON.stringify(a.json);
        const res = new Response(body, { status: a.status ?? 200, headers: a.headers ?? {} });
        const hold = this.hold;
        if (hold === null) {
          return Promise.resolve(res);
        }
        // A held call ends with the signal of its caller, like a real fetch.
        return new Promise((resolve, reject) => {
          const sig = init?.signal;
          const stop = () => reject(sig?.reason ?? new Error("aborted"));
          if (sig?.aborted) {
            stop();
          }
          sig?.addEventListener("abort", stop, { once: true });
          void hold.then(() => resolve(res));
        });
      }
    }
    return Promise.resolve(
      new Response(JSON.stringify({ message: `no fake for ${c.method} ${url}` }), { status: 599 }),
    );
  };

  count(method: string, url: string | RegExp): number {
    return this.calls.filter(
      (c) => c.method === method && (typeof url === "string" ? c.url === url : url.test(c.url)),
    ).length;
  }
}

export const fastPace: Pace = {
  mvPage: 0,
  mvRetry: 0,
  dokRetry: 0,
  tco: 0,
  tcoMaxBackoff: 8,
  heartbeat: 1,
  stale: 1,
  library: 1_000_000,
  notes: 1_000_000,
  recordPushes: 50,
  recordPages: 8,
  noteReads: 30,
  record: 1_000_000,
  mvNotes: 1_000_000,
};

export interface Rig {
  kv: MemoryKV;
  store: Store;
  net: FakeFetch;
  engine: Engine;
  statuses: Status[];
  reports: LogFields[][];
  mvToken: { value: string | null };
  /** The sites that the person did not grant access to. */
  noAccess: Set<string>;
  /** The one MV pace of the engine (and, in the extension, of the scan queue). */
  pacer: MvPacer;
}

export const rig = (
  limits: { base: number; max: number } = { base: 0, max: 0 },
  /** The sleep of the MV pace: the default ends at once; a test can give a real one. */
  pacerSleep: (ms: number, signal?: AbortSignal) => Promise<void> = () => Promise.resolve(),
): Rig => {
  const kv = new MemoryKV();
  const store = new Store(kv);
  const net = new FakeFetch();
  const statuses: Status[] = [];
  const reports: LogFields[][] = [];
  const mvToken = { value: null as string | null };
  let clock = 1_000;
  const noAccess = new Set<string>();
  const pacer = new MvPacer(
    () => clock,
    (ms, signal) => {
      clock += ms;
      return pacerSleep(ms, signal);
    },
    limits,
  );
  const engine = new Engine(
    {
      store,
      mv: new Mv(net.fetch),
      dok: new Dok(net.fetch),
      tco: new Tco(net.fetch),
      kfc: new Kfc(net.fetch, () => clock),
      access: (site) => Promise.resolve(!noAccess.has(site)),
      mvToken: () => Promise.resolve(mvToken.value),
      now: () => (clock += 1),
      sleep: (_ms, signal) => (signal.aborted ? Promise.reject(signal.reason) : Promise.resolve()),
      log: (text, fields) => void store.note(clock, text, fields),
      report: (errors) => {
        reports.push(errors);
        return Promise.resolve();
      },
      notify: (s) => statuses.push(s),
      pacer,
    },
    fastPace,
  );
  return { kv, store, net, engine, statuses, reports, mvToken, noAccess, pacer };
};

/** MvDecks answers the Master Vault deck pages from a newest-first list of deck IDs. */
/** MvDecks serves the deck list of a user, with the accolade links of each deck. */
export const mvDecks = (
  net: FakeFetch,
  user: string,
  ids: () => string[],
  accolades: () => Record<string, number> = () => ({}),
  casual: () => Record<string, Record<string, unknown>> = () => ({}),
): void => {
  net.on("GET", new RegExp(`/api/users/v2/${user}/decks/`), (c) => {
    const page = Number(new URL(c.url).searchParams.get("page"));
    const all = ids();
    const counts = accolades();
    const record = casual();
    return {
      json: {
        count: all.length,
        data: all.slice((page - 1) * 25, page * 25).map((id) => ({
          id,
          ...record[id],
          _links: {
            accolades: Array.from({ length: counts[id] ?? 0 }, (_, i) => `link-${i}`),
          },
        })),
      },
    };
  });
};

export const deckIds = (n: number, prefix = "d"): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`);
