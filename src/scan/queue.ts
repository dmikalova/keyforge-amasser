/**
 * The scan queue (ADR 0001). It registers each deck code in Master Vault
 * (MV) at a safe pace, marks the deck as mine on keyforge.cards (kf.c), and
 * files the deck in a slot (ADR 0002).
 *
 * The queue has no chrome.* calls. It takes the storage, the clock and the
 * site clients as dependencies, so that a test and the app can run it too.
 * A code goes only to MV, and stays in the storage of the device until its
 * deck is registered. kf.c gets the hash of a code, never the code.
 */
import { AuthError, HttpError } from "../http.ts";
import { normalizeScanSettings, type ScanSettings } from "./settings.ts";
import { MvPacer, mvPace } from "../mvpace.ts";
import { locKey } from "../sites/kfc.ts";
import { type DeckRef, MvRateLimit, type RegisterResult, deckName } from "../sites/mv.ts";
import type { KV } from "../store.ts";
import { locationProblem } from "../import/archivist.ts";
import { codeHash, parseScan } from "./code.ts";
import {
  type Box,
  canonicalSlot,
  nextSlot,
  parseLayout,
  type Pick,
  splitSlot,
  type Taken,
} from "./layout.ts";

/** The MV pace: one call each 5 s, doubled on a 429 up to 2 min (one pace for the whole extension). */
export { mvPace };

export type ItemStatus =
  | "queued"
  | "working"
  | "owned"
  | "claimed"
  | "invalid"
  | "error"
  | "clone"
  | "filed"
  /** Registered and labelled: Decks has not loaded the deck yet. */
  | "waiting";

/** The stage of a new deck, for the page. It never holds a code. */
export type Stage = "registered" | "labelled" | "importing" | "done";

/** ScanItem is what a page sees. It never holds the code. */
export interface ScanItem {
  id: string;
  /** The first 8 characters of the hash, to tell the decks apart on the screen. */
  hash: string;
  /** The key of the copy of this scan: CLONE_LINK takes it. Empty for a scan that failed to parse. */
  copyId: string;
  /** True for a clone code (C-...). The page asks to link a clone only when this is true. */
  clone: boolean;
  status: ItemStatus;
  slot: string | null;
  deckId: string | null;
  /** The name of the deck on MV (public deck data, at most 120 characters), or null while it is not known. */
  name: string | null;
  /** Where a new deck is on its way to "done" (null for an item that has no such way). */
  stage: Stage | null;
  message: string;
  /** When the scan was made (ms). A repeat scan of the same code sets it again and moves the item to the end. */
  scannedAt: number;
}

/**
 * The options that an old page sends with a scan. They are ignored, except that "refile" makes
 * this one scan take a new slot; the Archivist settings decide the rest.
 */
export interface ScanOpts {
  mode?: "add" | "refile";
  fileAway?: boolean;
  reservedBox?: string;
}

/**
 * What an old page asked of one scan: add keeps a slot, refile takes a new one; fileAway false
 * gives no slot; reservedBox files into that box. The settings are read when the scan is placed.
 */
interface Opts {
  mode: "add" | "refile";
  fileAway: boolean;
  reservedBox?: string;
}

/**
 * Filing is what a scan does with the settings now: `file` gives a slot (the Archivist is on, the
 * settings could be read, and the page did not ask for none), `refile` takes a new slot even for
 * a deck that has one.
 */
const filing = (cfg: ScanSettings | null, o: Opts): { file: boolean; refile: boolean } => ({
  file: cfg !== null && cfg.enabled && o.fileAway,
  refile: o.mode === "refile" || cfg?.rescan === "assign",
});

/** What the page shows about the Archivist (the state of GET_STATE). */
export interface ArchivistInfo {
  /** The slot that each fill policy would give next, or null when none. */
  scanFillExamples: { lowest: string | null; last: string | null };
  /** The Archivist is on and the layout has no free slot at all, or there is no layout. */
  scanNoSlots: boolean;
  /** The items that lack a slot and that SCAN_ASSIGN would fill. */
  scanBacklog: number;
}

export interface QueueStatus {
  /** The items that wait for MV. */
  left: number;
  etaMs: number;
  banner: string;
  /** The items that wait for Decks to load their deck. */
  waiting: number;
  /** The items that Retry all would start: a failed scan that still has its code. */
  retryable: number;
  /** The items that Dismiss all would remove: every item that is not waiting or running. */
  dismissable: number;
}

export type { ScanSettings };

export interface HistoryRow {
  at: number;
  slot: string | null;
  status: string;
}

/** A copy of a deck in a place of the user (ADR 0002). */
export interface Copy {
  /** The hash of the code, or "deck:<uuid>" for a deck URL. */
  copyId: string;
  hash: string | null;
  deckId: string | null;
  slot: string | null;
  status: string;
  clone: boolean;
  /** The name of the deck from MV. It stays on this device: kf.c does not get it. */
  name?: string | null;
  history: HistoryRow[];
  /** True while kf.c has not got the last change. */
  dirty: boolean;
  /** The box and the position of the slot in the layout, for the taken ranges of kf.c. */
  box?: string | null;
  pos?: number | null;
  /** The slot that box and pos belong to: they stay while a layout cannot split that slot. */
  tracked?: string | null;
  /** True once kf.c has this copy (loaded from it, or pushed): only such a copy can be deleted there. */
  synced?: boolean;
}

/** The part of the MV client that the queue uses. */
export interface MvScan {
  register(token: string, code: string): Promise<RegisterResult>;
  /** The public codes route; with a token the second try, as the user. */
  deckForCode(code: string, signal?: AbortSignal, token?: string): Promise<DeckRef | null>;
  /** The name of a deck by its ID (GET /api/decks/v2/<id>/, as the user). Absent: not asked. */
  deckName?(token: string, deckId: string): Promise<string | null>;
}

/** The part of the kf.c client that the queue uses. None of it gets a code. */
export interface KfcScan {
  /** The deck ID of a hash in the copies of this user, or null. */
  lookup(hash: string): Promise<string | null>;
  /** The name that kf.c has for a deck of the user, or null. Absent: not asked. */
  deckName?(deckId: string): Promise<string | null>;
  mine(ids: string[]): Promise<void>;
  copies(signal?: AbortSignal): Promise<Copy[]>;
  saveCopy(c: Copy, signal?: AbortSignal): Promise<void>;
  deleteCopy(copyId: string, signal?: AbortSignal): Promise<void>;
  /** The taken positions of each box that kf.c keeps, or null if it has none. */
  taken(): Promise<Taken | null>;
  /**
   * All Location texts of the user, main and clones: the source of the taken slots. Null when the
   * server has no such route (an old one): the queue then reads the taken ranges. Absent: same.
   */
  locationTexts?(): Promise<string[] | null>;
  /**
   * Write the Location text of a deck. "unknown" means that kf.c does not have
   * the deck yet, "unsupported" that the server has no such route. Absent: unsupported.
   */
  locate?(
    items: { deckId: string; location: string }[],
  ): Promise<Map<string, "ok" | "unknown" | "invalid" | "unsupported" | "error">>;
}

export interface ScanDeps {
  kv: KV;
  mv: MvScan;
  kfc: KfcScan;
  /** The MV token, or null without site access or a sign-in. */
  token(): Promise<string | null>;
  settings(): Promise<ScanSettings>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The MV pace that the sync engine shares; without it the queue has its own. */
  pacer?: MvPacer;
  /** Called when a call of MV answers 401: the account behind the cookie is not known any more. */
  mvAuthFailed?(): void;
  /** The most time that a sync with kf.c takes, in ms (default 60 000). */
  syncBudgetMs?: number;
}

interface Entry {
  /** The key of the copy of this scan in the local map. */
  copyId: string;
  item: ScanItem;
  /** The code of a deck to register. Gone when the deck is done. */
  code: string | null;
  deckId: string | null;
  clone: boolean;
  opts: Opts;
  tries: number;
  /** False while the scan waits for its copy and slot: a stored scan that the loop must not start. */
  placed?: boolean;
  /** MV took the code (a 409 without a deck ID): a retry must not register again. */
  registered?: boolean;
  /** A new deck that waits for Decks to load it: the polls so far and the time of the next. */
  wait?: { tries: number; at: number; since?: number };
  /** The wait for Decks ended without the deck: Retry waits again. */
  waited?: boolean;
  /** The public route was asked for the name of this scan already: once is enough. */
  named?: boolean;
  /** Another user owns the deck on MV: it is marked as mine on kf.c, and ends as "claimed". */
  claimed?: boolean;
  /** The name lookups after the first one: the name was not found yet (at most maxNameTries). */
  nameTries?: number;
  /** The deck ID that kf.c was not told is mine yet (a failure of kf.c): the waiting loop tries again. */
  minePending?: string;
}

/**
 * The polls for the oldest deck that Decks loads: 5 s, then x1.3 each poll up to 60 s, at most 27
 * polls (about 20 minutes).
 */
export const decksWait = { base: 5_000, factor: 1.3, max: 60_000, tries: 27 } as const;

/** The later tries for the name of a deck: at most 6, 30 s apart, then doubled up to 5 min. */
const maxNameTries = 6;
const nameWait = 30_000;
const nameWaitMax = 300_000;

/** A deck that waits for Decks: a claimed deck keeps its status while it waits. */
const isWaiting = (x: { wait?: unknown; item: { status: ItemStatus } }): boolean =>
  x.wait !== undefined && (x.item.status === "waiting" || x.item.status === "claimed");

interface State {
  seq: number;
  /** The wait before the next MV call (kept here for a restart; the pacer holds the live value). */
  wait: number;
  lastMv: number;
  lastSlot: string | null;
  /** The copies that were merged away and that kf.c must delete. */
  deleted: string[];
  banner: string;
  /** True once kf.c served its location texts: a failed read with no good texts leaves a deck unfiled. */
  textsWork?: boolean;
  /** No poll of Decks before this time (ms): a 429 of kf.c set it. */
  decksPause?: number;
}

/** The most time that a sync with kf.c takes. */
const syncBudget = 60_000;

/** The wait between two syncs that a scan starts. */
const syncEvery = 5 * 60_000;

const key = { queue: "scan.queue", copies: "scan.copies", state: "scan.state" };

/** The queue keeps the last entries that are done; an entry to retry stays. */
const keepDone = 100;

const idle = (): State => ({
  seq: 0,
  wait: mvPace.base,
  lastMv: 0,
  lastSlot: null,
  deleted: [],
  banner: "",
});

/** The Location texts of kf.c, as the source of the taken slots. */
interface Texts {
  texts: string[];
  /** The slots among the texts for one layout, made once for each read (not for each pick). */
  used?: { layout: string; slots: Set<string> };
}

/** A read of the texts that failed, when the server serves them and none was read yet. */
const unreadable = "unreadable";
type Source = Taken | Texts | null | typeof unreadable;

const isTexts = (v: Source): v is Texts => v !== null && v !== unreadable && "texts" in v;

/** A read of the texts is used for this long (ms) unless a sync or a reset needs a new one. The server allows 120 reads a minute. */
const textsFreshMs = 60_000;

/** A failed read is tried again after this time (ms). */
const textsRetryMs = 10_000;

const isMvAuth = (e: AuthError): boolean => e.url.includes("keyforgegame.com");

export class ScanQueue {
  private entries: Entry[] = [];
  private copies = new Map<string, Copy>();
  /** The taken ranges of kf.c, the last that were read, and whether to read them again. */
  private takenStale = true;
  private takenRead: Promise<Source> = Promise.resolve(null);
  /** True once the server gave its location texts: box and pos are not sent any more. */
  private textsWork = false;
  /** When the texts were read last, whether a sync or reset needs a new read, and the last good texts. */
  private takenAt = Number.NEGATIVE_INFINITY;
  private takenMust = false;
  private goodTexts: Texts | null = null;
  /** One filing at a time: a pick must not interleave with another pick. */
  private chain: Promise<unknown> = Promise.resolve();
  /** The time of the last sync with kf.c, to run one at most every syncEvery ms. */
  private lastSync = 0;
  /** It grows when the copies are forgotten: a read that began before it must not write back. */
  private gen = 0;
  /** The copies that a push to kf.c carries now. */
  private readonly inflight = new Set<string>();
  /** The copies that a placing or a link works on: a sync leaves them alone. */
  private readonly busy = new Map<string, number>();
  /** The scans that are being placed now. */
  private readonly placing = new Set<Entry>();
  /** The last layout text and its boxes, so that a push does not parse it again. */
  private parsed: { text: string; boxes: Box[] | null } | null = null;
  /** The decks that kf.c was told are mine in this login (memory only). */
  private readonly minedIds = new Set<string>();
  private state: State = idle();
  private loop: Promise<void> | null = null;
  private readonly listeners = new Set<(s: QueueStatus) => void>();
  private loaded: Promise<void> | null = null;
  /** Set when a sign-in or access is missing: the queue waits for a retry. */
  private paused = false;
  private readonly d: ScanDeps;

  /** The one MV pace: shared with the sync engine when the caller gives it. */
  private readonly pacer: MvPacer;

  constructor(d: ScanDeps) {
    this.d = d;
    this.pacer =
      d.pacer ??
      new MvPacer(
        () => d.now(),
        (ms) => d.sleep(ms),
      );
  }

  /**
   * Load reads the queue from the storage and goes on with it. A scan that
   * cannot be placed now stays stored and unplaced, and the next scan tries
   * it again: one failure must not make every later call fail.
   */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      let got: Record<string, unknown>;
      try {
        got = await this.d.kv.get(Object.values(key));
      } catch (e) {
        // Nothing was read: try again at the next call, and never write an empty queue.
        this.loaded = null;
        throw e;
      }
      const q = got[key.queue];
      this.entries = Array.isArray(q) ? (q as Entry[]) : [];
      for (const e of this.entries) {
        // A queue stored by an older build has no name.
        e.item.name = deckName(e.item.name);
        e.item.stage ??= null;
        e.item.scannedAt ??= 0;
        if (e.item.status === "working") {
          e.item.status = "queued";
        }
      }
      const c = got[key.copies];
      this.copies = new Map(Array.isArray(c) ? (c as Copy[]).map((x) => [x.copyId, x]) : []);
      this.state = { ...idle(), ...(got[key.state] as Partial<State> | undefined) };
      this.pacer.wait = Math.max(this.pacer.wait, this.state.wait);
      this.pacer.lastMv = Math.max(this.pacer.lastMv, this.state.lastMv);
      await this.placeWaiting();
      this.kick();
      this.kickNames();
      // A deck that waited for Decks when the worker stopped goes on waiting.
      this.kickWait();
    })();
    return this.loaded;
  }

  /**
   * PlaceWaiting places the scans that were stored before their copy and slot
   * were placed (the worker stopped, or a place failed). Every decision is
   * made under the lock, after a new look at the scan: another call may have
   * placed it, or a reset may have removed it, while this one waited. A scan
   * that already has the slot on its copy keeps it: it is not picked again.
   */
  private async placeWaiting(): Promise<void> {
    let changed = false;
    for (const e of this.entries.filter((x) => x.placed === false && !this.placing.has(x))) {
      try {
        await this.exclusive(async () => {
          if (!this.entries.includes(e) || e.placed !== false || this.placing.has(e)) {
            return;
          }
          this.placing.add(e);
          try {
            const copy = this.copies.get(e.copyId);
            if (e.item.slot !== null && copy !== undefined && copy.slot === e.item.slot) {
              if (copy.dirty) {
                await this.push(copy);
              }
            } else {
              await this.place(e, e.code === null ? null : await codeHash(e.code));
            }
            if (this.entries.includes(e)) {
              delete e.placed;
              changed = true;
            }
          } finally {
            this.placing.delete(e);
          }
        });
      } catch {
        this.paused = true;
        this.state.banner = "A scan could not be filed yet: scan again to retry";
      }
    }
    if (changed) {
      await this.save().catch(() => undefined);
    }
  }

  private hold(id: string): void {
    this.busy.set(id, (this.busy.get(id) ?? 0) + 1);
  }

  private release(id: string): void {
    const n = (this.busy.get(id) ?? 1) - 1;
    if (n <= 0) {
      this.busy.delete(id);
    } else {
      this.busy.set(id, n);
    }
  }

  private async save(): Promise<void> {
    this.state.wait = this.pacer.wait;
    this.state.lastMv = this.pacer.lastMv;
    await this.d.kv.set({
      [key.queue]: this.entries,
      [key.copies]: [...this.copies.values()],
      [key.state]: this.state,
    });
    const s = this.status();
    for (const cb of this.listeners) {
      cb(s);
    }
  }

  onChange(cb: (s: QueueStatus) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  status(): QueueStatus {
    const left = this.entries.filter((e) => e.item.status === "queued").length;
    const waiting = this.entries.filter((e) => e.item.status === "waiting").length;
    const retryable = this.entries.filter((e) => this.retryable(e)).length;
    const dismissable = this.entries.filter((e) => this.dismissable(e)).length;
    return {
      left,
      waiting,
      etaMs: left * this.pacer.wait,
      banner: this.state.banner,
      retryable,
      dismissable,
    };
  }

  queue(): ScanItem[] {
    return this.entries.map((e) => ({ ...e.item, name: deckName(e.item.name) }));
  }

  /**
   * Reset forgets the queue and the copies, in memory and in the storage
   * (Reset all data). A call of MV that is on its way ends, but nothing is
   * written back.
   */
  async reset(): Promise<void> {
    this.entries = [];
    this.gen++;
    this.minedIds.clear();
    this.copies = new Map();
    this.takenRead = Promise.resolve(null);
    this.takenStale = true;
    this.takenMust = true;
    this.goodTexts = null;
    this.state = idle();
    this.pacer.fast();
    this.pacer.lastMv = 0;
    this.paused = false;
    this.loaded = Promise.resolve();
    await this.d.kv.remove(Object.values(key));
  }

  /**
   * ForgetCopies drops the copies and the changes that kf.c did not get. Call
   * it when the kf.c account goes or changes, so that the copies of one user
   * never go to another one. The scans in the queue stay.
   */
  async forgetCopies(): Promise<void> {
    await this.load();
    this.gen++;
    this.minedIds.clear();
    this.copies = new Map();
    this.takenRead = Promise.resolve(null);
    this.takenStale = true;
    this.takenMust = true;
    this.goodTexts = null;
    this.state.deleted = [];
    this.state.lastSlot = null;
    await this.save();
  }

  /** Idle resolves when the queue has nothing to do now. */
  async idle(): Promise<void> {
    while (this.loop !== null || this.waiter !== null || this.namer !== null) {
      await Promise.all([this.loop, this.waiter, this.namer]);
    }
  }

  /** The loop that polls the decks that wait for Decks. It is not the MV loop: a scan never waits for it. */
  private waiter: Promise<void> | null = null;

  /** Set when repeated 429s stopped the polls: only a new call of the user starts them again. */
  private halted = false;

  private kickWait(fresh = true): void {
    if (fresh) {
      this.halted = false;
    }
    if (this.halted || this.waiter !== null || !this.entries.some((x) => isWaiting(x))) {
      return;
    }
    this.waiter = this.pollDecks()
      .catch(() => undefined)
      .finally(() => {
        this.waiter = null;
        // A deck that began to wait while the loop ended.
        this.kickWait(false);
      });
  }

  /** The decks that wait for Decks, the oldest first: kf.c loads its queue in that order. */
  private waitingList(): Entry[] {
    return this.entries
      .filter((x) => isWaiting(x))
      .sort((p, q) => (p.wait?.since ?? 0) - (q.wait?.since ?? 0));
  }

  /** StartWait puts a registered and labelled deck in the line for kf.c to load it. */
  private startWait(e: Entry): void {
    const now = this.d.now();
    e.wait = { tries: 0, at: now + decksWait.base, since: now };
    if (e.item.status !== "claimed") {
      e.item.status = "waiting";
    }
    e.item.stage = "importing";
    delete e.waited;
  }

  /**
   * The waiting loop asks for ONE deck at a time, the oldest that waits: kf.c loads the decks it
   * was told about in order, so the older deck is done first. The first poll is 5 s after the
   * deck was accepted, then the wait grows by a factor of 1.3 up to 60 s; about 20 minutes in all.
   * When the oldest is done (or gave up) the next one is asked at once, with a new backoff.
   */
  private async pollDecks(): Promise<void> {
    let limited = 0;
    for (;;) {
      const gen = this.gen;
      const head = this.waitingList()[0];
      if (head?.wait === undefined) {
        return;
      }
      // Wait for the poll of the oldest, and for the end of a rate limit.
      const at = Math.max(head.wait.at, this.state.decksPause ?? 0);
      const gap = at - this.d.now();
      if (gap > 0) {
        await this.d.sleep(gap);
      }
      if (gen !== this.gen || !isWaiting(head)) {
        continue;
      }
      const limit = await this.pollHead(head);
      this.schedule(head);
      if (limit === null) {
        limited = 0;
      } else if (++limited >= 6) {
        // Repeated denials can end in a ban: stop. The next scan, Retry or restart goes on.
        this.halted = true;
        this.state.banner = "keyforge.cards is busy: Decks will be asked again later";
        await this.save();
        return;
      } else {
        // A 429 is not a poll: the whole loop waits for Retry-After, and doubles if it repeats.
        const wait = Math.min(Math.max(limit ?? 0, 30_000 * 2 ** (limited - 1)), 600_000);
        this.state.decksPause = this.d.now() + wait;
        await this.save();
      }
    }
  }

  // After a poll: the oldest waits longer (5 s, then x1.3 up to 60 s); when it is done, the next
  // deck is the oldest and is asked at once.
  private schedule(head: Entry): void {
    if (head.wait !== undefined && isWaiting(head)) {
      head.wait.at =
        this.d.now() +
        Math.round(Math.min(decksWait.base * decksWait.factor ** head.wait.tries, decksWait.max));
      return;
    }
    const next = this.waitingList()[0];
    if (next?.wait !== undefined) {
      next.wait.tries = 0;
      next.wait.at = this.d.now();
    }
  }

  // One request for the oldest deck. It returns null, or the wait of a 429 (0 when it has no Retry-After).
  private async pollHead(head: Entry): Promise<number | null> {
    const gen = this.gen;
    const due = [head];
    const rows: { e: Entry; deckId: string; slot: string }[] = [];
    const settle: {
      e: Entry;
      result: "ok" | "unknown" | "invalid" | "unsupported" | "error";
      /** The text that was sent: a text that changed since is not settled. */
      sent?: string | null;
    }[] = [];
    // A claimed deck that kf.c was not told about is marked first, all of them in one request
    // (the mark is what puts a deck in the line of kf.c).
    const pend = this.waitingList().filter((x) => x.minePending !== undefined);
    const unmarked = new Set<Entry>();
    if (pend.length > 0) {
      const ids = [...new Set(pend.map((x) => x.minePending as string))];
      try {
        await this.d.kfc.mine(ids);
        for (const x of pend) {
          this.minedIds.add(x.minePending as string);
          delete x.minePending;
        }
      } catch (err) {
        if (err instanceof HttpError && err.status === 429) {
          return err.retryAfterMs ?? 0;
        }
        for (const x of pend) {
          unmarked.add(x);
        }
      }
    }
    for (const e of due) {
      const slot = this.copies.get(e.copyId)?.slot ?? null;
      if (unmarked.has(e)) {
        settle.push({ e, result: "error" });
      } else if (e.item.deckId === null || slot === null || this.d.kfc.locate === undefined) {
        settle.push({ e, result: "unsupported" });
      } else {
        rows.push({ e, deckId: e.item.deckId, slot });
      }
    }
    let limit: number | null = null;
    if (rows.length > 0) {
      let results = new Map<string, "ok" | "unknown" | "invalid" | "unsupported" | "error">();
      try {
        results = await (this.d.kfc.locate as NonNullable<KfcScan["locate"]>)(
          rows.map((r) => ({ deckId: r.deckId, location: r.slot })),
        );
      } catch (err) {
        if (err instanceof HttpError && err.status === 429) {
          limit = err.retryAfterMs ?? 0;
        }
      }
      if (limit === null) {
        for (const r of rows) {
          settle.push({
            e: r.e,
            result: results.get(locKey(r.deckId)) ?? "error",
            sent: r.slot,
          });
        }
      }
    }
    if (gen !== this.gen) {
      return null;
    }
    for (const { e, result, sent } of settle) {
      const w = e.wait;
      if (w === undefined || !this.entries.includes(e) || !isWaiting(e)) {
        continue;
      }
      // The person edited the location while the poll was on its way: the next poll sends the new one.
      if (sent !== undefined && (this.copies.get(e.copyId)?.slot ?? null) !== sent) {
        continue;
      }
      if (result === "ok" || result === "unsupported") {
        delete e.wait;
        e.item.status = e.claimed === true ? "claimed" : "owned";
        e.item.stage = "done";
        // A claimed deck keeps the message of its first scan.
        if (e.claimed !== true) {
          e.item.message = "";
        }
      } else if (result === "invalid") {
        delete e.wait;
        e.item.status = "error";
        e.item.stage = "labelled";
        e.item.message = "Decks did not take this location text";
      } else if (++w.tries >= decksWait.tries) {
        delete e.wait;
        e.item.status = "error";
        e.item.stage = "importing";
        e.item.message =
          "Decks has not loaded this deck, or this account cannot claim it. Retry later";
        e.waited = true;
      }
    }
    this.prune();
    await this.save();
    return limit;
  }

  private hasWork(): boolean {
    return this.entries.some((x) => x.item.status === "queued" && x.placed !== false);
  }

  private kick(): void {
    if (this.loop !== null || this.paused) {
      return;
    }
    this.loop = this.drain()
      .catch(() => {
        // A failed write (a full storage) must not strand an entry as working.
        for (const e of this.entries) {
          if (e.item.status === "working") {
            e.item.status = "queued";
          }
        }
        this.paused = true;
        this.state.banner = "Amasser could not save the queue. Retry";
      })
      .finally(() => {
        this.loop = null;
        // A scan that came while the loop ended must not wait for the next action.
        if (!this.paused && this.hasWork()) {
          this.kick();
        }
      });
  }

  private byHash(hash: string): Copy | undefined {
    return this.copies.get(hash) ?? [...this.copies.values()].find((c) => c.hash === hash);
  }

  // Merge removes a copy that joined another one, here and on kf.c, and points
  // the entries of that copy to the one that stays.
  private async drop(gone: Copy, stays: Copy): Promise<void> {
    this.copies.delete(gone.copyId);
    this.state.deleted.push(gone.copyId);
    this.takenStale = true;
    for (const x of this.entries) {
      if (x.copyId === gone.copyId) {
        x.copyId = stays.copyId;
      }
    }
    await this.pushDirty();
  }

  private find(deckId: string | null, not: string): Copy | undefined {
    if (deckId === null) {
      return undefined;
    }
    return [...this.copies.values()].find(
      (c) => c.copyId !== not && !c.clone && c.deckId === deckId && c.slot !== null,
    );
  }

  /**
   * Scan reads the text of a scan, picks its slot now from the local copies
   * (also when MV or kf.c is not there), and queues the registration. The
   * item says "queued" until MV answers.
   */
  async scan(text: string, legacy?: ScanOpts): Promise<ScanItem> {
    await this.load();
    // The settings decide. A failed read files nothing: the item is given a slot later.
    const cfg = await this.config();
    const opts: Opts = {
      fileAway: legacy?.fileAway !== false,
      mode: legacy?.mode === "refile" ? "refile" : "add",
      ...(legacy?.reservedBox === undefined || legacy.reservedBox === ""
        ? {}
        : { reservedBox: legacy.reservedBox }),
    };
    const now = filing(cfg, opts);
    this.autoSync();
    // The scans that could not be placed before get another try.
    await this.placeWaiting();
    const p = parseScan(text);
    this.state.banner = "";
    const item: ScanItem = {
      id: String(++this.state.seq),
      hash: "",
      copyId: "",
      clone: false,
      status: "queued",
      slot: null,
      deckId: null,
      name: null,
      stage: null,
      message: "",
      scannedAt: this.d.now(),
    };
    const entry: Entry = {
      copyId: "",
      item,
      code: null,
      deckId: null,
      clone: false,
      opts,
      tries: 0,
    };
    if (p.kind === "unknown") {
      item.status = "error";
      item.message = "This is not a deck code";
      this.entries.push(entry);
      await this.save();
      return { ...item };
    }
    let hash: string | null = null;
    if (p.kind === "deck") {
      entry.deckId = p.deckId;
      entry.copyId = `deck:${p.deckId}`;
      item.hash = p.deckId.slice(0, 8);
      item.deckId = p.deckId;
    } else {
      hash = await codeHash(p.code);
      item.hash = hash.slice(0, 8);
      entry.code = p.code;
      entry.clone = p.kind === "clone";
      entry.copyId = hash;
    }
    item.copyId = entry.copyId;
    item.clone = entry.clone;
    // A code that is in the list already moves to the end (the newest), and is not added again. A
    // refile wants a new slot: it makes its own item.
    if (!(now.file && now.refile)) {
      const again = this.entries.findLast(
        (x) =>
          x.item.copyId !== "" &&
          (x.item.copyId === entry.copyId ||
            (hash !== null && this.copies.get(x.copyId)?.hash === hash)),
      );
      if (again !== undefined) {
        return this.bump(again, entry.code, opts, now.file, hash);
      }
    }
    // Store the scan before it waits for its place: a worker that stops keeps it.
    entry.placed = false;
    // This scan places itself: placeWaiting must not place it too.
    this.placing.add(entry);
    this.entries.push(entry);
    try {
      await this.save();
      await this.exclusive(async () => {
        // Look again under the lock: Reset all data may have removed the scan.
        if (!this.entries.includes(entry) || entry.placed !== false) {
          return;
        }
        await this.place(entry, hash);
        if (this.entries.includes(entry)) {
          delete entry.placed;
        }
      });
      if (!this.entries.includes(entry)) {
        // Reset all data came while it waited: nothing of this scan is written.
        return { ...item };
      }
      this.prune();
      await this.save();
    } catch (err) {
      // No stuck scan: take it out, with its code, and tell the caller. The
      // removal is best effort: if this save fails too, the stored scan is
      // placed again after a restart, as a scan that the user saw fail.
      this.entries = this.entries.filter((x) => x !== entry);
      await this.save().catch(() => undefined);
      throw err;
    } finally {
      this.placing.delete(entry);
    }
    // The answer is the item as the user queued it, before the loop starts on it.
    const queued = { ...item };
    this.paused = false;
    this.kick();
    return queued;
  }

  /**
   * Bump is a repeat scan of a code that has an item: the item goes to the end of the list with
   * a new time, and keeps its status and slot. It runs again only if it was an error.
   */
  private async bump(
    e: Entry,
    code: string | null,
    opts: Opts,
    file: boolean,
    hash: string | null,
  ): Promise<ScanItem> {
    this.entries = this.entries.filter((x) => x !== e);
    this.entries.push(e);
    e.item.scannedAt = this.d.now();
    // What the copy knows now (a name found by another scan of the deck).
    const copy = this.copies.get(e.copyId);
    e.item.name = deckName(copy?.name) ?? e.item.name;
    e.item.deckId ??= copy?.deckId ?? null;
    if (e.item.status === "error" && e.code === null && e.waited !== true && code !== null) {
      // A failed scan that dropped its code: the new scan has it.
      e.code = code;
    }
    // The row shows that the deck is claimed: a repeat scan does not say it again.
    if (e.item.status === "claimed" && e.item.message === "Claimed by another user") {
      e.item.message = "";
    }
    if (e.item.name === null) {
      e.nameTries = 0;
      this.kickNames();
    }
    const retry = this.retryable(e);
    if (retry) {
      this.again(e);
      this.paused = false;
    }
    await this.save();
    // An item that has no slot (it was scanned without filing, the layout was full, or the person
    // cleared the text) is filed by this scan: the normal place path, with the checks made again
    // under the lock.
    if (file && copy !== undefined && copy.slot === null && e.placed !== false) {
      e.opts = opts;
      // Like a new scan: stored as not placed, so that the loop leaves it alone and a restart
      // places it again, and marked as placing, so that placeWaiting does not place it too.
      e.placed = false;
      this.placing.add(e);
      try {
        await this.exclusive(async () => {
          const c = this.copies.get(e.copyId);
          if (!this.entries.includes(e) || c === undefined || c.slot !== null) {
            return;
          }
          await this.place(e, hash);
        });
        this.prune();
      } catch {
        // The scan is in the queue and saved: it is no failed scan. Say that it is not filed yet.
        e.item.message = "Could not file this scan yet: scan it again to retry";
      } finally {
        this.placing.delete(e);
        delete e.placed;
      }
      await this.save().catch(() => undefined);
    }
    // The loop and the wait always start: the scan may have been queued again by this call.
    this.paused = false;
    this.kick();
    this.kickWait();
    return { ...e.item };
  }

  // Place gives the scan its copy and its slot. A deck that has a slot keeps it
  // in Add mode. Refile keeps the old slot out of the pick, so the new slot differs.
  private async place(e: Entry, hash: string | null): Promise<void> {
    const gen = this.gen;
    const same = e.clone ? undefined : this.find(e.deckId, e.copyId);
    let copy = (hash === null ? undefined : this.byHash(hash)) ?? this.copies.get(e.copyId) ?? same;
    if (copy === undefined) {
      copy = {
        copyId: e.copyId,
        hash,
        deckId: e.deckId,
        slot: null,
        status: e.clone ? "clone" : e.deckId === null ? "pending" : "owned",
        clone: e.clone,
        history: [],
        dirty: false,
      };
      this.copies.set(e.copyId, copy);
    } else if (same !== undefined && copy === same && hash !== null) {
      copy.hash ??= hash;
    }
    e.copyId = copy.copyId;
    e.item.copyId = copy.copyId;
    this.hold(copy.copyId);
    try {
      await this.fill(e, copy, hash, gen);
    } finally {
      this.release(copy.copyId);
    }
  }

  private async fill(e: Entry, copy: Copy, hash: string | null, gen: number): Promise<void> {
    // A clone that is already linked has its deck: the page must not ask again.
    if (e.item.deckId === null && copy.deckId !== null) {
      e.item.deckId = copy.deckId;
    }
    e.item.name = deckName(copy.name) ?? e.item.name;
    // The settings are read now, not when the scan was made: a restart or a later place sees them.
    const cfg = await this.config();
    const f = filing(cfg, e.opts);
    if (copy.slot !== null && !(f.file && f.refile)) {
      // The row shows the slot already: no message.
      e.item.slot = copy.slot;
      return;
    }
    if (!f.file || cfg === null) {
      return;
    }
    const slot = await this.pick(e, copy, cfg);
    if (gen !== this.gen) {
      return this.restart(e, copy, hash);
    }
    if (slot === null) {
      return;
    }
    // The MV loop may have joined this copy to another one while the pick waited: the slot
    // must not go to a copy that kf.c is told to delete.
    if (this.copies.get(copy.copyId) !== copy) {
      return;
    }
    copy.slot = slot;
    copy.history.push({ at: this.d.now(), slot, status: copy.status });
    e.item.slot = slot;
    copy.dirty = true;
    await this.push(copy);
    if (gen !== this.gen) {
      return this.restart(e, copy, hash);
    }
  }

  /**
   * Restart is for a place whose copies were forgotten while it waited. After
   * a reset the scan is gone and nothing is placed; else it starts again on
   * the new copies (and leaves a copy that a sync of the new account loaded
   * under the same ID).
   */
  private async restart(e: Entry, copy: Copy, hash: string | null): Promise<void> {
    this.state.lastSlot = null;
    this.state.banner = "";
    if (this.copies.get(copy.copyId) === copy) {
      this.copies.delete(copy.copyId);
    }
    e.item.slot = null;
    if (this.entries.includes(e)) {
      await this.place(e, hash);
    }
  }

  /** Config reads the settings; a failed read is null, and then nothing is filed. */
  private async config(): Promise<ScanSettings | null> {
    try {
      return normalizeScanSettings(await this.d.settings());
    } catch {
      return null;
    }
  }

  private async pick(e: Entry, copy: Copy, s: ScanSettings): Promise<string | null> {
    // A blank layout turns the filing off: no slot, no error.
    if (s.layout.trim() === "") {
      return null;
    }
    const layout = parseLayout(s.layout);
    if (layout.boxes === undefined) {
      e.item.message = `Fix the box layout: ${layout.errors[0]?.message ?? ""}`.slice(0, 200);
      return null;
    }
    const state = await this.slotState(s, layout.boxes, copy);
    // The server serves the texts but none could be read yet: a blind pick could give a slot that
    // an imported text holds. The deck stays unfiled.
    if (state === unreadable) {
      e.item.message = "Could not read your locations from keyforge.cards, try again";
      return null;
    }
    const reserved = e.opts.reservedBox ?? "";
    // The policy "last" starts after the highest slot in use or taken, not after the last pick:
    // a hole that a person made is not handed out.
    const pick: Pick = nextSlot(
      layout.boxes,
      {
        used: state.used,
        last: null,
        ...(state.taken === null ? {} : { taken: state.taken }),
      },
      reserved !== "" ? { reserved } : s.fill === "lowest" ? "fillGaps" : "append",
    );
    if ("error" in pick) {
      e.item.message = pick.error;
      return null;
    }
    if (reserved === "" && s.fill === "last") {
      this.state.lastSlot = pick.slot;
    }
    if (pick.newBox) {
      this.state.banner = `Started new box ${pick.box.id}`;
    }
    return pick.slot;
  }

  /**
   * SlotState is what the layout uses now: the used slots (copies, the texts of kf.c) and the
   * taken ranges. A copy that is given frees its slot for kf.c but not for the pick (a refile
   * must not get the same slot back). No side effect.
   */
  private async slotState(
    s: ScanSettings,
    boxes: Box[],
    copy: Copy | null,
  ): Promise<{ used: Set<string>; taken: Taken | null } | typeof unreadable> {
    // A refile frees the slot that the copy had: kf.c moves it on the next write.
    if (copy !== null && copy.slot !== null) {
      this.takenStale = true;
    }
    // Every await is above this line: the used set and the pick see one state.
    const source = await this.takenRanges();
    if (source === unreadable) {
      return unreadable;
    }
    const taken = source === null || isTexts(source) ? null : source;
    const used = new Set<string>();
    // A slot that a person typed ("c1 24") is the slot "C124".
    const addUsed = (slot: string): void => {
      used.add(slot);
      const canon = this.canonical(s.layout, boxes, slot);
      if (canon !== null) {
        used.add(canon);
      }
    };
    for (const c of this.copies.values()) {
      if (c.slot !== null && c !== copy) {
        addUsed(c.slot);
      }
    }
    // Refile must not give the same slot back.
    if (copy !== null && copy.slot !== null) {
      addUsed(copy.slot);
    }
    // The texts of kf.c are the taken slots: a text that the layout can split is in use (clones
    // too). Free text and old labels are ignored.
    if (source !== null && isTexts(source)) {
      // splitSlot over thousands of texts is slow: once for each read and layout.
      if (source.used?.layout !== s.layout) {
        const slots = new Set<string>();
        for (const t of source.texts) {
          // A text that a person wrote ("c1 24") is the slot "C124".
          const slot = t.trim() === "" ? null : canonicalSlot(boxes, t);
          if (slot !== null) {
            slots.add(slot);
          }
        }
        source.used = { layout: s.layout, slots };
      }
      for (const slot of source.used.slots) {
        used.add(slot);
      }
    }
    return { used, taken };
  }

  /** True for an item that SCAN_ASSIGN would fill: no slot, a deck that is known or pending. */
  private lacksSlot(e: Entry): boolean {
    const st = e.item.status;
    if (e.item.slot !== null || st === "error" || st === "invalid") {
      return false;
    }
    return (
      e.clone || e.item.deckId !== null || st === "queued" || st === "working" || st === "waiting"
    );
  }

  /**
   * Archivist tells the page what the fill policies would give next (from the layout and the
   * taken slots), whether the layout has no free slot, and how many items lack a slot. Off: no
   * example, no "no slots", no backlog. It changes nothing.
   */
  async archivist(): Promise<ArchivistInfo> {
    await this.load();
    const none: ArchivistInfo = {
      scanFillExamples: { lowest: null, last: null },
      scanNoSlots: false,
      scanBacklog: 0,
    };
    let s: ScanSettings;
    try {
      s = normalizeScanSettings(await this.d.settings());
    } catch {
      return none;
    }
    if (!s.enabled) {
      return none;
    }
    const scanBacklog = this.entries.filter((e) => this.lacksSlot(e)).length;
    const layout = s.layout.trim() === "" ? null : parseLayout(s.layout);
    if (layout === null || layout.boxes === undefined) {
      return { ...none, scanNoSlots: true, scanBacklog };
    }
    let state;
    try {
      state = await this.slotState(s, layout.boxes, null);
    } catch {
      return { ...none, scanBacklog };
    }
    if (state === unreadable) {
      return { ...none, scanBacklog };
    }
    const next = (mode: "fillGaps" | "append"): string | null => {
      const p = nextSlot(
        layout.boxes as Box[],
        {
          used: new Set(state.used),
          last: null,
          ...(state.taken === null ? {} : { taken: state.taken }),
        },
        mode,
      );
      return "error" in p ? null : p.slot;
    };
    const lowest = next("fillGaps");
    return {
      scanFillExamples: { lowest, last: next("append") },
      scanNoSlots: lowest === null,
      scanBacklog,
    };
  }

  /**
   * Assign gives a slot now to the items that lack one, oldest first, under the same lock as a
   * scan. The Archivist must be on. A deck that is registered and marked gets its text written by
   * the waiting loop, like an edited location.
   */
  async assign(): Promise<{ ok: true; assigned: number } | { ok: false; error: string }> {
    await this.load();
    let s: ScanSettings;
    try {
      s = normalizeScanSettings(await this.d.settings());
    } catch {
      return { ok: false, error: "Could not read the settings. Try again" };
    }
    if (!s.enabled) {
      return { ok: false, error: "Archivist is off" };
    }
    let assigned = 0;
    for (const e of [...this.entries]) {
      if (!this.lacksSlot(e)) {
        continue;
      }
      try {
        await this.exclusive(async () => {
          const copy = this.copies.get(e.copyId);
          if (
            !this.entries.includes(e) ||
            copy === undefined ||
            copy.slot !== null ||
            e.placed === false ||
            this.placing.has(e)
          ) {
            return;
          }
          e.opts = { ...e.opts, fileAway: true };
          this.hold(copy.copyId);
          try {
            await this.fill(e, copy, copy.hash, this.gen);
          } finally {
            this.release(copy.copyId);
          }
          if (copy.slot === null) {
            return;
          }
          assigned++;
          const st = e.item.status;
          if (
            e.code === null &&
            !copy.clone &&
            e.item.deckId !== null &&
            (st === "owned" ||
              st === "filed" ||
              // A claimed deck that is not marked as mine gets no wait (Decks would not know it).
              (st === "claimed" && e.wait === undefined && this.minedIds.has(e.item.deckId ?? "")))
          ) {
            // The deck is in the collection of kf.c: the waiting loop writes its text.
            this.startWait(e);
          }
        });
      } catch {
        // The slot of this item is not given; the others go on.
      }
    }
    this.prune();
    await this.save();
    this.kickWait();
    return { ok: true, assigned };
  }

  /** The canonical slot of each copy slot for the last layout: one split for each slot and layout. */
  private canon: { layout: string; map: Map<string, string | null> } | null = null;

  private canonical(layout: string, boxes: readonly Box[], slot: string): string | null {
    if (this.canon?.layout !== layout) {
      this.canon = { layout, map: new Map() };
    }
    const hit = this.canon.map.get(slot);
    if (hit !== undefined || this.canon.map.has(slot)) {
      return hit ?? null;
    }
    const canon = canonicalSlot(boxes, slot);
    this.canon.map.set(slot, canon);
    return canon;
  }

  /**
   * TakenRanges returns the taken ranges of kf.c. It reads them again when a
   * run starts, after a copy is deleted or refiled, and after a sync. A
   * failed read, or a server without the route, gives null: the queue then
   * uses its own copies, and the scan goes on.
   */
  private takenRanges(): Promise<Source> {
    const age = this.d.now() - this.takenAt;
    if (this.takenStale && (this.takenMust || age >= textsFreshMs)) {
      this.takenStale = false;
      this.takenMust = false;
      this.takenAt = this.d.now();
      const gen = this.gen;
      // One read at a time: a pick that comes while it is on its way waits for it.
      this.takenRead = (async (): Promise<Source> => {
        let got: Source = null;
        try {
          const texts = (await this.d.kfc.locationTexts?.()) ?? null;
          if (texts !== null) {
            got = { texts };
            if (gen === this.gen) {
              this.textsWork = true;
              this.state.textsWork = true;
              this.goodTexts = got;
            }
          } else {
            // An old server has no texts route: its ranges are the taken slots.
            got = await this.d.kfc.taken();
          }
        } catch {
          // A failed read: the last good texts stand in. Without them, and with a server that
          // serves texts, a pick would be blind. Try the read again soon.
          this.takenAt = this.d.now() - textsFreshMs + textsRetryMs;
          this.takenStale = true;
          got = this.goodTexts ?? (this.state.textsWork === true ? unreadable : null);
        }
        // The account changed while the read was on its way: its ranges are not ours.
        if (gen !== this.gen) {
          return null;
        }
        return got;
      })();
    }
    return this.takenRead;
  }

  /** Exclusive runs f after the filings that came before it. */
  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * AutoSync starts a sync with kf.c in the background when the last one is
   * older than syncEvery, so that a copy deleted on the site frees its slot.
   * It never blocks the MV calls and swallows its errors.
   */
  private autoSync(): void {
    if (this.d.now() - this.lastSync < syncEvery) {
      return;
    }
    this.lastSync = this.d.now();
    this.sync().catch(() => undefined);
  }

  private retryable(e: Entry): boolean {
    return e.item.status === "error" && (e.code !== null || e.waited === true);
  }

  /**
   * SetLocation is the edit of a location in the list: the text goes to the copy (its slot), to
   * the item, and to kf.c. An empty text clears it. A deck that is owned or filed is written by
   * PUT /locations; when Decks does not have the deck yet, the item waits and the waiting loop
   * writes it (the poll sends the slot that the copy has then). The copy is sent too, and kf.c
   * writes its text from the slot: that is the only way for a clone, whose ordinal kf.c keeps, and
   * for a deck that another user owns.
   */
  async setLocation(
    id: string,
    text: string,
  ): Promise<{ ok: true; slot: string | null } | { ok: false; error: string }> {
    await this.load();
    const t = text.trim();
    const problem = t === "" ? null : locationProblem(t);
    if (problem !== null) {
      return { ok: false, error: problem };
    }
    const e = this.entries.find((x) => x.item.id === id);
    if (e === undefined) {
      return { ok: false, error: "This scan is not in the list any more" };
    }
    try {
      return await this.exclusive(async () => {
        const copy = this.copies.get(e.copyId);
        if (!this.entries.includes(e) || copy === undefined || e.placed === false) {
          return { ok: false as const, error: "This scan is not filed yet. Try again in a moment" };
        }
        const next = t === "" ? null : t;
        if (copy.slot === next) {
          return { ok: true as const, slot: next };
        }
        const before = {
          slot: copy.slot,
          dirty: copy.dirty,
          history: copy.history.length,
          item: e.item.slot,
        };
        this.hold(copy.copyId);
        try {
          copy.slot = next;
          copy.history.push({ at: this.d.now(), slot: next, status: copy.status });
          copy.dirty = true;
          e.item.slot = next;
          // The next pick must count the new text as taken.
          this.takenStale = true;
          const deckId = copy.deckId ?? e.item.deckId;
          // The deck is in the collection of kf.c (marked as mine), and the scan has no code left.
          const loaded =
            e.code === null &&
            (e.item.status === "owned" ||
              e.item.status === "filed" ||
              (e.item.status === "claimed" && this.minedIds.has(deckId ?? "")));
          if (deckId !== null && !copy.clone && loaded && this.d.kfc.locate !== undefined) {
            let result: "ok" | "unknown" | "invalid" | "unsupported" | "error" = "error";
            try {
              result =
                (await this.d.kfc.locate([{ deckId, location: next ?? "" }])).get(locKey(deckId)) ??
                "error";
            } catch {
              result = "error";
            }
            if (result === "invalid") {
              copy.slot = before.slot;
              copy.dirty = before.dirty;
              copy.history.length = before.history;
              e.item.slot = before.item;
              return { ok: false as const, error: "Decks did not take this location text" };
            }
            if (result === "unknown" || result === "error") {
              // Decks has not loaded the deck, or kf.c did not answer: the waiting loop writes it.
              this.startWait(e);
            }
          }
          await this.push(copy);
          await this.save();
          this.kickWait();
          return { ok: true as const, slot: next };
        } finally {
          this.release(copy.copyId);
        }
      });
    } catch {
      return { ok: false, error: "Could not save the location. Try again" };
    }
  }

  async retry(id: string): Promise<void> {
    await this.load();
    const e = this.entries.find((x) => x.item.id === id);
    if (e !== undefined && this.retryable(e)) {
      this.again(e);
    }
    this.paused = false;
    await this.save();
    this.kick();
    this.kickWait();
  }

  // A failed scan goes back to MV; a deck that Decks did not load in time waits again.
  private again(e: Entry): void {
    e.item.message = "";
    e.tries = 0;
    if (e.waited === true && e.code === null) {
      this.startWait(e);
    } else {
      e.item.status = "queued";
    }
  }

  async retryAll(): Promise<void> {
    await this.load();
    for (const e of this.entries) {
      if (this.retryable(e)) {
        this.again(e);
      }
    }
    this.paused = false;
    await this.save();
    this.kick();
    this.kickWait();
  }

  // A scan that waits for MV, or that MV works on, stays in the list.
  private dismissable(e: Entry): boolean {
    return e.item.status !== "queued" && e.item.status !== "working" && !isWaiting(e);
  }

  /**
   * DismissAll removes every entry that is not waiting or running (done,
   * owned, claimed, invalid, error, clone, filed), and the code of an error
   * with it. A waiting or running scan stays, and so do the copies.
   */
  async dismissAll(): Promise<void> {
    await this.load();
    this.entries = this.entries.filter((e) => !this.dismissable(e));
    await this.save();
  }

  /** Dismiss removes an entry of the list, and its code with it. */
  async dismiss(id: string): Promise<void> {
    await this.load();
    this.entries = this.entries.filter(
      (e) => e.item.id !== id || e.item.status === "working" || isWaiting(e),
    );
    await this.save();
  }

  // Prune drops the oldest finished entries, so that the storage does not grow.
  private prune(): void {
    let done = this.entries.filter(
      (e) => e.code === null && e.item.status !== "queued" && !isWaiting(e),
    ).length;
    this.entries = this.entries.filter((e) => {
      const finished =
        e.code === null &&
        e.item.status !== "queued" &&
        e.item.status !== "working" &&
        !isWaiting(e);
      if (finished && done > keepDone) {
        done--;
        return false;
      }
      return true;
    });
  }

  /**
   * LinkClone makes a clone a copy of a deck: scan the original (a code)
   * or pick the deck (a deck ID). It does not register the original again.
   */
  async linkClone(copyId: string, to: { code: string } | { deckId: string }): Promise<void> {
    await this.load();
    const copy = this.copies.get(copyId);
    if (copy === undefined || !copy.clone) {
      throw new Error("This is not a clone copy");
    }
    if (copy.deckId !== null) {
      throw new Error("This clone is already linked");
    }
    this.hold(copyId);
    try {
      await this.link(copy, copyId, to);
    } finally {
      this.release(copyId);
    }
  }

  private async link(
    copy: Copy,
    copyId: string,
    to: { code: string } | { deckId: string },
  ): Promise<void> {
    let deckId: string | null;
    let name: string | null = null;
    if ("deckId" in to) {
      deckId = to.deckId;
    } else {
      const p = parseScan(to.code);
      if (p.kind !== "code") {
        throw new Error("This is not a deck code");
      }
      const h = await codeHash(p.code);
      deckId = this.copies.get(h)?.deckId ?? (await this.d.kfc.lookup(h));
      if (deckId === null) {
        const ref = await this.mvCall(() => this.d.mv.deckForCode(p.code));
        deckId = ref?.id ?? null;
        name = ref?.name ?? null;
      }
    }
    if (deckId === null) {
      throw new Error("The original deck is not known");
    }
    copy.deckId = deckId;
    copy.name = name ?? copy.name ?? null;
    copy.history.push({ at: this.d.now(), slot: copy.slot, status: copy.status });
    for (const e of this.entries) {
      if (e.copyId === copyId) {
        e.item.deckId = deckId;
        e.item.name = copy.name;
      }
    }
    copy.dirty = true;
    await this.push(copy);
    await this.save();
  }

  /** AllCopies returns the local copies, for the slot picker and the unlinked list. */
  allCopies(): Copy[] {
    return [...this.copies.values()].map((c) => structuredClone(c));
  }

  /**
   * Fingerprint tells if a copy changed here: any change of what kf.c holds
   * or of what the scan sets. The merge of a read skips a copy whose
   * fingerprint is not the one it had before the read.
   */
  private fp(c: Copy, withDirty = true): string {
    return JSON.stringify([
      c.status,
      c.deckId,
      c.slot,
      c.hash,
      c.clone,
      c.history.length,
      withDirty ? c.dirty : null,
    ]);
  }

  /**
   * Sync sends the copies that kf.c did not get, then loads the copies of the
   * user. It holds no lock while it waits for kf.c, and it ends after the
   * time budget. The merge is one step with no wait: it skips a copy that
   * changed here while the read was on its way, and it prunes (a copy that
   * kf.c had and no longer has was deleted on the site) only after a whole
   * read. A read that began before a reset or a new account writes nothing.
   */
  async sync(): Promise<void> {
    await this.load();
    const gen = this.gen;
    const signal = AbortSignal.timeout(this.d.syncBudgetMs ?? syncBudget);
    await this.pushDirty(signal);
    this.takenStale = true;
    this.takenMust = true;
    const before = new Map([...this.copies].map(([id, c]) => [id, this.fp(c)]));
    const synced = new Set(
      [...this.copies.values()]
        .filter((c) => c.synced === true && !c.dirty && c.slot !== null)
        .map((c) => c.copyId),
    );
    const remote = await this.d.kfc.copies(signal);
    if (gen !== this.gen || signal.aborted) {
      return;
    }
    const unchanged = (c: Copy | undefined): boolean =>
      c !== undefined &&
      !c.dirty &&
      !this.inflight.has(c.copyId) &&
      !this.busy.has(c.copyId) &&
      before.get(c.copyId) === this.fp(c);
    const there = new Set(remote.map((c) => c.copyId));
    for (const id of synced) {
      const c = this.copies.get(id);
      if (!there.has(id) && unchanged(c)) {
        this.copies.delete(id);
      }
    }
    for (const c of remote) {
      const mine = this.copies.get(c.copyId);
      if (this.state.deleted.includes(c.copyId)) {
        continue;
      }
      // A copy that is new here since the read began, or that changed, keeps its own state.
      if (mine === undefined) {
        if (!before.has(c.copyId)) {
          this.copies.set(c.copyId, { ...c, dirty: false, synced: true });
        }
      } else if (unchanged(mine)) {
        // In place: a placing or a link holds this object across its waits.
        Object.assign(mine, { ...c, dirty: false, synced: true });
      }
    }
    await this.save();
  }

  private async pushDirty(signal?: AbortSignal): Promise<void> {
    const gen = this.gen;
    for (const id of this.state.deleted) {
      if (signal?.aborted === true || gen !== this.gen) {
        return;
      }
      try {
        await this.d.kfc.deleteCopy(id, signal);
        this.state.deleted = this.state.deleted.filter((x) => x !== id);
      } catch {
        // kf.c did not get it: the next sync or an idle queue tries again.
      }
    }
    for (const c of this.copies.values()) {
      if (signal?.aborted === true || gen !== this.gen) {
        return;
      }
      if (c.dirty) {
        await this.push(c, signal);
      }
    }
  }

  // The MV call with the pace. One call at a time, so the calls of the loop
  // and of linkClone keep the gap.
  private mvLock: Promise<unknown> = Promise.resolve();

  /** Paced runs an MV call at the shared pace, for the import of the Archivist file. */
  async paced<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const r = await this.mvCall(fn);
      this.fast();
      return r;
    } catch (e) {
      // A 429 slows the scans too: one pace for every call of MV.
      if (e instanceof MvRateLimit) {
        this.slow(e.retryAfterMs);
      }
      throw e;
    }
  }

  private mvCall<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mvLock.then(async () => {
      await this.pacer.turn();
      return fn();
    });
    this.mvLock = run.catch(() => undefined);
    return run;
  }

  private async drain(): Promise<void> {
    this.takenStale = true;
    for (;;) {
      const e = this.entries.find((x) => x.item.status === "queued" && x.placed !== false);
      if (e === undefined) {
        await this.pushDirty();
        if (!this.state.banner.startsWith("Started")) {
          this.state.banner = "";
        }
        await this.save();
        return;
      }
      if (!(await this.process(e))) {
        return;
      }
    }
  }

  // Slow down after a 429: double the wait up to 2 min, and ask again.
  private slow(retryAfterMs: number | null): void {
    this.pacer.slow(retryAfterMs);
    this.state.banner = `Master Vault is slow: waiting ${Math.round(this.pacer.wait / 1000)} s`;
    // The log line has no code.
    console.warn("scan: MV answered 429, wait", this.pacer.wait);
  }

  private backoff(e: Entry, retryAfterMs: number | null): void {
    this.slow(retryAfterMs);
    if (++e.tries >= mvPace.tries429) {
      e.item.status = "error";
      e.item.message = "Master Vault is busy. Retry later";
    } else {
      e.item.status = "queued";
    }
  }

  /** Process returns false when the queue must stop and wait for a retry. */
  private async process(e: Entry): Promise<boolean> {
    e.item.status = "working";
    await this.save();
    try {
      if (e.code === null) {
        // A deck URL: file only. The name comes from kf.c or MV, by the deck ID.
        await this.finish(e, "filed", e.deckId);
        if (e.deckId !== null) {
          await this.addName(e, null, e.deckId);
        }
        return true;
      }
      const code = e.code;
      const h = await codeHash(code);
      if (e.clone) {
        await this.finish(e, "clone", null);
        return true;
      }
      const known = this.byHash(h);
      if (known?.status === "owned" && known.deckId !== null) {
        // The deck is known and owned: no MV call.
        await this.finish(e, "owned", known.deckId, "", known.name ?? null);
        await this.addName(e, code, known.deckId);
        return true;
      }
      const token = await this.d.token();
      if (token === null) {
        return this.stop(e, "Allow Master Vault access and sign in to scan");
      }
      if (e.registered !== true) {
        const r = await this.mvCall(() => this.d.mv.register(token, code));
        if (r.kind === "error" && r.status === 429) {
          this.backoff(e, r.retryAfterMs);
          await this.save();
          return true;
        }
        if (r.kind === "claimed") {
          this.fast();
          // Another user owns the deck, and it still gets its location: the public route tells
          // the deck, and the copy with the slot goes to kf.c like any other.
          const pub = await this.publicDeck(h, code);
          // The first scan says so; a later scan of the same deck does not say it again.
          const again = this.byHash(h)?.status === "claimed";
          await this.finish(
            e,
            "claimed",
            pub.id,
            again ? "" : "Claimed by another user",
            pub.name,
            true,
            pub.verified,
          );
          e.named = true;
          if (pub.id !== null && pub.name === null) {
            await this.addName(e, null, pub.id);
          }
        } else if (r.kind === "invalid") {
          this.fast();
          await this.finish(e, "invalid", null, "Master Vault does not know this code");
        } else if (r.kind === "error") {
          await this.finish(e, "error", null, "Master Vault failed. Retry later");
        } else if (r.deckId !== null) {
          this.fast();
          await this.finish(e, "owned", r.deckId, "", deckName(r.name), true);
          await this.addName(e, code, r.deckId);
        } else {
          // A 409 has no UUID: remember that MV took the code, and look the deck up.
          e.registered = true;
          await this.save();
        }
        if (e.registered !== true) {
          return true;
        }
      }
      // MV took the code earlier (a 409 has no deck ID). Ask, in this order: a copy of this code
      // that knows its deck, kf.c by the hash, the public codes route (it gives the name too),
      // and the codes route as the user. The error stays only when none of them knows the deck.
      let deckId: string | null =
        known !== undefined && known.status !== "claimed" ? known.deckId : null;
      let name: string | null = deckName(known?.name);
      deckId ??= await this.d.kfc.lookup(h);
      if (deckId === null) {
        let ref = await this.mvCall(() => this.d.mv.deckForCode(code));
        ref ??= await this.mvCall(() => this.d.mv.deckForCode(code, undefined, token));
        deckId = ref?.id ?? null;
        name = deckName(ref?.name) ?? name;
        e.named = true;
      }
      this.fast();
      if (deckId === null) {
        await this.finish(e, "error", null, "Registered, but the deck is not known. Retry");
      } else {
        await this.finish(e, "owned", deckId, "", name, true);
        await this.addName(e, code, deckId);
      }
      return true;
    } catch (err) {
      if (err instanceof MvRateLimit) {
        this.backoff(e, err.retryAfterMs);
        await this.save();
        return true;
      }
      if (err instanceof AuthError) {
        if (isMvAuth(err)) {
          this.d.mvAuthFailed?.();
        }
        return this.stop(
          e,
          isMvAuth(err) ? "Sign in to Master Vault again" : "Sign in to keyforge.cards again",
        );
      }
      // A kf.c or network failure: keep the scan and wait for a retry.
      return this.stop(e, "Could not reach keyforge.cards or Master Vault. Retry");
    }
  }

  /**
   * PublicDeck finds the deck and the name of a code without a token: the copy, kf.c (by the
   * hash), then the public codes route, at the shared MV pace. It never throws: the scan is filed
   * whatever this finds.
   */
  private async publicDeck(
    h: string,
    code: string,
  ): Promise<{ id: string | null; name: string | null; verified: boolean }> {
    const known = this.byHash(h);
    const local = known?.deckId ?? null;
    let name = deckName(known?.name);
    // A deck that was marked as mine in this login came from MV: no second call.
    if (local !== null && name !== null && this.minedIds.has(local)) {
      return { id: local, name, verified: true };
    }
    // Master Vault is the only source of the deck of a code that another user owns: a copy or a
    // kf.c hash lookup can be stale (a bad row), and kf.c would be told an unrelated deck is mine.
    try {
      const ref = await this.mvCall(() => this.d.mv.deckForCode(code));
      this.fast();
      if (ref !== null) {
        if (local === null || local.toLowerCase() === ref.id.toLowerCase()) {
          name ??= deckName(ref.name);
        } else {
          name = deckName(ref.name);
        }
        return { id: ref.id, name, verified: true };
      }
    } catch (err) {
      if (err instanceof MvRateLimit) {
        this.slow(err.retryAfterMs);
      }
    }
    // MV did not answer: the deck is filed with what is known, and not marked as mine.
    let id = local;
    if (id === null) {
      try {
        id = await this.d.kfc.lookup(h);
      } catch {
        id = null;
      }
    }
    return { id, name, verified: false };
  }

  /**
   * AddName gives a scan its name when it has none, in this order: the public codes route (once
   * for each scan, and only while the code is at hand), the name of kf.c, and the deck of MV by
   * its ID as the user. All at the shared MV pace, after the filing (a failure changes nothing
   * else). A name that is not found is asked again later (nameLoop). The name stays on this
   * device.
   */
  private async addName(e: Entry, code: string | null, deckId: string): Promise<void> {
    if (e.item.name !== null) {
      return;
    }
    const copyName = deckName(this.copies.get(e.copyId)?.name);
    let name = copyName;
    let asked = false;
    if (name === null && code !== null && e.named !== true) {
      e.named = true;
      asked = true;
      try {
        const ref = await this.mvCall(() => this.d.mv.deckForCode(code));
        this.fast();
        name =
          ref !== null && ref.id.toLowerCase() === deckId.toLowerCase() ? deckName(ref.name) : null;
      } catch (err) {
        if (err instanceof MvRateLimit) {
          this.slow(err.retryAfterMs);
        }
      }
    }
    if (name === null && this.d.kfc.deckName !== undefined) {
      asked = true;
      try {
        name = deckName(await this.d.kfc.deckName(deckId));
      } catch {
        // kf.c did not answer: the next step and the later tries go on.
      }
    }
    if (name === null && this.d.mv.deckName !== undefined) {
      try {
        const token = await this.d.token();
        if (token !== null) {
          asked = true;
          const mvName = this.d.mv.deckName.bind(this.d.mv);
          name = deckName(await this.mvCall(() => mvName(token, deckId)));
          this.fast();
        }
      } catch (err) {
        if (err instanceof MvRateLimit) {
          this.slow(err.retryAfterMs);
        }
      }
    }
    if (name !== null) {
      this.setName(e, name);
    } else if (asked) {
      this.kickNames();
    }
    await this.save();
  }

  private setName(e: Entry, name: string): void {
    const copy = this.copies.get(e.copyId);
    if (copy !== undefined) {
      copy.name = name;
    }
    for (const x of this.entries) {
      if (x === e || (x.copyId === e.copyId && x.item.name === null)) {
        x.item.name = name;
      }
    }
  }

  /** An item that the name loop asks for: a deck that is known, and no name yet. */
  private needsName(e: Entry): boolean {
    return (
      e.item.name === null &&
      e.item.deckId !== null &&
      (e.nameTries ?? 0) < maxNameTries &&
      e.item.status !== "error" &&
      e.item.status !== "invalid" &&
      e.item.status !== "queued" &&
      e.item.status !== "working" &&
      (this.d.kfc.deckName !== undefined || this.d.mv.deckName !== undefined)
    );
  }

  /** The loop that asks again for the names that were not found, 30 s and then longer apart. */
  private namer: Promise<void> | null = null;

  private kickNames(): void {
    if (this.namer !== null || !this.entries.some((x) => this.needsName(x))) {
      return;
    }
    this.namer = this.nameLoop()
      .catch(() => undefined)
      .finally(() => {
        this.namer = null;
      });
  }

  private async nameLoop(): Promise<void> {
    for (;;) {
      const e = this.entries.find((x) => this.needsName(x));
      if (e === undefined || e.item.deckId === null) {
        return;
      }
      const tries = e.nameTries ?? 0;
      await this.d.sleep(Math.min(nameWait * 2 ** tries, nameWaitMax));
      if (!this.entries.includes(e) || !this.needsName(e)) {
        continue;
      }
      e.nameTries = tries + 1;
      await this.addName(e, null, e.item.deckId);
    }
  }

  // A step that MV answered well: back to the normal wait.
  private fast(): void {
    this.pacer.fast();
    if (this.state.banner.startsWith("Master Vault is slow")) {
      this.state.banner = "";
    }
  }

  private async stop(e: Entry, banner: string): Promise<boolean> {
    e.item.status = "queued";
    this.state.banner = banner;
    this.paused = true;
    await this.save();
    return false;
  }

  // Finish marks the deck as mine, remembers the hash, and updates the copy.
  // The code stays only for an error, so that Retry can use it.
  private async finish(
    e: Entry,
    status: ItemStatus,
    deckId: string | null,
    message = "",
    name: string | null = null,
    fresh = false,
    verified = true,
  ): Promise<void> {
    // A deck that another user owns on MV is marked as mine on kf.c too: kf.c keeps the Location
    // of the decks in the collection only. The deck ID of a claimed deck must come from MV.
    const mine =
      status !== "error" &&
      status !== "invalid" &&
      status !== "clone" &&
      deckId !== null &&
      (status !== "claimed" || verified);
    let pending = false;
    if (mine) {
      // Registered at MV: the page sees the stage while kf.c takes the deck.
      if (fresh) {
        e.item.stage = "registered";
        await this.save();
      }
      // Once for each deck and login: a repeat scan or a second copy does not ask again.
      if (!this.minedIds.has(deckId)) {
        try {
          await this.d.kfc.mine([deckId]);
          this.minedIds.add(deckId);
        } catch (err) {
          // A claimed deck is filed anyway: kf.c is asked again by the waiting loop. Only a lost
          // sign-in stops the queue (an owned deck stops on any failure, as before).
          if (status !== "claimed" || err instanceof AuthError) {
            throw err;
          }
          pending = true;
          e.minePending = deckId;
          if (err instanceof HttpError && err.status === 429) {
            // The site asked to wait: no request of the waiting loop before that.
            this.state.decksPause = Math.max(
              this.state.decksPause ?? 0,
              this.d.now() + (err.retryAfterMs ?? 30_000),
            );
          }
        }
      }
    }
    let copy = this.copies.get(e.copyId);
    if (copy !== undefined) {
      if (status !== "filed") {
        copy.status = status;
      }
      copy.deckId = deckId ?? copy.deckId;
      copy.name = name ?? copy.name ?? null;
      copy = await this.reconcile(e, copy);
      // kf.c has every copy with a slot: it gets a change of status or deck too.
      if (copy.slot !== null) {
        copy.dirty = true;
        await this.push(copy);
      }
    }
    e.item.status = status;
    e.item.stage = mine ? "done" : null;
    // A deck that is new to kf.c is done when Decks has loaded it and has its Location text.
    const label = this.copies.get(e.copyId)?.slot ?? null;
    if ((fresh && mine && label !== null) || pending) {
      this.startWait(e);
      e.item.status = status === "claimed" ? "claimed" : "waiting";
    }
    // Set after the mark: a scan that stopped on a failure of kf.c is not "claimed" yet.
    if (status === "claimed") {
      e.claimed = true;
    }
    // A clone has no deck from its own scan: keep the deck that its copy already has.
    e.item.deckId = deckId ?? this.copies.get(e.copyId)?.deckId ?? e.item.deckId;
    e.item.name = name ?? deckName(this.copies.get(e.copyId)?.name) ?? e.item.name;
    if (message !== "") {
      e.item.message = message;
    }
    if (status !== "error") {
      e.code = null;
      // An older failed scan of the same code is done too: drop its code.
      for (const o of this.entries) {
        if (
          o !== e &&
          o.item.status === "error" &&
          o.code !== null &&
          o.item.hash === e.item.hash
        ) {
          o.code = null;
          o.item.status = status;
          o.item.deckId = deckId;
          o.item.name = e.item.name;
          o.item.message = "Done by a later scan";
        }
      }
    }
    this.prune();
    await this.save();
    this.kickWait();
  }

  // Reconcile joins two copies of one deck: a deck URL and a code, or a
  // scan of a deck that is already filed. Add keeps the slot that exists,
  // Refile keeps the new one.
  private async reconcile(e: Entry, copy: Copy): Promise<Copy> {
    if (copy.clone || copy.deckId === null) {
      return copy;
    }
    const other = this.find(copy.deckId, copy.copyId);
    if (other === undefined) {
      return copy;
    }
    const f = filing(await this.config(), e.opts);
    if (!(f.file && f.refile)) {
      other.hash ??= copy.hash;
      other.name ??= copy.name ?? null;
      other.status = copy.status;
      other.dirty = true;
      await this.drop(copy, other);
      e.item.slot = other.slot;
      return other;
    }
    copy.hash ??= other.hash;
    copy.name ??= other.name ?? null;
    copy.history.unshift(...other.history);
    await this.drop(other, copy);
    return copy;
  }

  /**
   * Track sets the box and the position of a copy from its slot and the
   * layout. A slot that the layout cannot split keeps the box and the
   * position that it had, when the slot text is the same: a blank or changed
   * layout must not free the position on kf.c.
   */
  private async track(copy: Copy): Promise<void> {
    if (copy.slot === null) {
      copy.box = null;
      copy.pos = null;
      copy.tracked = null;
      return;
    }
    const text = (await this.d.settings()).layout;
    if (this.parsed?.text !== text) {
      const l = text.trim() === "" ? null : parseLayout(text);
      this.parsed = { text, boxes: l?.boxes ?? null };
    }
    const at = this.parsed.boxes === null ? null : splitSlot(this.parsed.boxes, copy.slot);
    if (at !== null) {
      copy.box = at.box;
      copy.pos = at.pos;
      copy.tracked = copy.slot;
    } else if (copy.tracked !== copy.slot || copy.box == null || copy.pos == null) {
      copy.box = null;
      copy.pos = null;
      copy.tracked = null;
    }
  }

  private async push(copy: Copy, signal?: AbortSignal): Promise<void> {
    // A copy that is on its way is not sent twice at once; it stays dirty if it changed since.
    if (this.inflight.has(copy.copyId)) {
      return;
    }
    const gen = this.gen;
    this.inflight.add(copy.copyId);
    try {
      await this.track(copy);
      // The copies were forgotten while the layout was read: this copy is not of this login.
      if (gen !== this.gen) {
        return;
      }
      const sent = this.fp(copy, false);
      // The server reads the slot from the text once it serves the texts: it needs no box and pos.
      await this.d.kfc.saveCopy(this.textsWork ? { ...copy, box: null, pos: null } : copy, signal);
      // A change that came while the copy was on its way still has to go.
      copy.dirty = this.fp(copy, false) !== sent;
      copy.synced = true;
    } catch {
      // The copy stays dirty: the next sync or an idle queue sends it again.
      copy.dirty = true;
    } finally {
      this.inflight.delete(copy.copyId);
    }
  }
}
