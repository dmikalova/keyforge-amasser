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
import { AuthError } from "../http.ts";
import { MvRateLimit, type RegisterResult } from "../sites/mv.ts";
import type { KV } from "../store.ts";
import { codeHash, parseScan } from "./code.ts";
import { type Box, nextSlot, parseLayout, type Pick, splitSlot, type Taken } from "./layout.ts";

/** The MV pace: one call each 5 s, doubled on a 429 up to 2 min. */
export const mvPace = { base: 5_000, max: 120_000, tries429: 8 } as const;

export type ItemStatus =
  | "queued"
  | "working"
  | "owned"
  | "claimed"
  | "invalid"
  | "error"
  | "clone"
  | "filed";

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
  message: string;
}

export interface ScanOpts {
  /** add keeps an existing slot, refile frees it and takes a new one. */
  mode: "add" | "refile";
  /** File away: with false the scan files nothing and leaves the locations alone. */
  fileAway: boolean;
  reservedBox?: string;
}

export interface QueueStatus {
  left: number;
  etaMs: number;
  banner: string;
}

/** The options of the layout. They go in the settings that sync in task 7. */
export interface ScanSettings {
  layout: string;
  fillGaps: boolean;
}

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
  deckIdForCode(code: string): Promise<string | null>;
}

/** The part of the kf.c client that the queue uses. None of it gets a code. */
export interface KfcScan {
  /** The deck ID of a hash in the copies of this user, or null. */
  lookup(hash: string): Promise<string | null>;
  mine(ids: string[]): Promise<void>;
  copies(): Promise<Copy[]>;
  saveCopy(c: Copy): Promise<void>;
  deleteCopy(copyId: string): Promise<void>;
  /** The taken positions of each box that kf.c keeps, or null if it has none. */
  taken(): Promise<Taken | null>;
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
}

interface Entry {
  /** The key of the copy of this scan in the local map. */
  copyId: string;
  item: ScanItem;
  /** The code of a deck to register. Gone when the deck is done. */
  code: string | null;
  deckId: string | null;
  clone: boolean;
  opts: ScanOpts;
  tries: number;
  /** MV took the code (a 409 without a deck ID): a retry must not register again. */
  registered?: boolean;
}

interface State {
  seq: number;
  /** The wait before the next MV call. */
  wait: number;
  lastMv: number;
  lastSlot: string | null;
  /** The copies that were merged away and that kf.c must delete. */
  deleted: string[];
  banner: string;
}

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

const isMvAuth = (e: AuthError): boolean => e.url.includes("keyforgegame.com");

export class ScanQueue {
  private entries: Entry[] = [];
  private copies = new Map<string, Copy>();
  /** The taken ranges of kf.c, the last that were read, and whether to read them again. */
  private taken: Taken | null = null;
  private takenStale = true;
  private takenRead: Promise<Taken | null> = Promise.resolve(null);
  /** One filing or sync at a time: a pick must not interleave with another pick or a sync. */
  private chain: Promise<unknown> = Promise.resolve();
  /** The time of the last sync with kf.c, to run one at most every syncEvery ms. */
  private lastSync = 0;
  /** The last layout text and its boxes, so that a push does not parse it again. */
  private parsed: { text: string; boxes: Box[] | null } | null = null;
  private state: State = idle();
  private loop: Promise<void> | null = null;
  private readonly listeners = new Set<(s: QueueStatus) => void>();
  private loaded: Promise<void> | null = null;
  /** Set when a sign-in or access is missing: the queue waits for a retry. */
  private paused = false;
  private readonly d: ScanDeps;

  constructor(d: ScanDeps) {
    this.d = d;
  }

  /** Load reads the queue from the storage and goes on with it. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const got = await this.d.kv.get(Object.values(key));
      const q = got[key.queue];
      this.entries = Array.isArray(q) ? (q as Entry[]) : [];
      for (const e of this.entries) {
        if (e.item.status === "working") {
          e.item.status = "queued";
        }
      }
      const c = got[key.copies];
      this.copies = new Map(Array.isArray(c) ? (c as Copy[]).map((x) => [x.copyId, x]) : []);
      this.state = { ...idle(), ...(got[key.state] as Partial<State> | undefined) };
      this.kick();
    })();
    return this.loaded;
  }

  private async save(): Promise<void> {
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
    return { left, etaMs: left * this.state.wait, banner: this.state.banner };
  }

  queue(): ScanItem[] {
    return this.entries.map((e) => ({ ...e.item }));
  }

  /**
   * Reset forgets the queue and the copies, in memory and in the storage
   * (Reset all data). A call of MV that is on its way ends, but nothing is
   * written back.
   */
  async reset(): Promise<void> {
    this.entries = [];
    this.copies = new Map();
    this.taken = null;
    this.takenStale = true;
    this.state = idle();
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
    this.copies = new Map();
    this.taken = null;
    this.takenStale = true;
    this.state.deleted = [];
    this.state.lastSlot = null;
    await this.save();
  }

  /** Idle resolves when the queue has nothing to do now. */
  async idle(): Promise<void> {
    while (this.loop !== null) {
      await this.loop;
    }
  }

  private hasWork(): boolean {
    return this.entries.some((x) => x.item.status === "queued");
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
  async scan(text: string, opts: ScanOpts): Promise<ScanItem> {
    await this.load();
    this.autoSync();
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
      message: "",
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
    await this.exclusive(() => this.place(entry, hash));
    this.entries.push(entry);
    this.prune();
    await this.save();
    // The answer is the item as the user queued it, before the loop starts on it.
    const queued = { ...item };
    this.paused = false;
    this.kick();
    return queued;
  }

  // Place gives the scan its copy and its slot. A deck that has a slot keeps it
  // in Add mode. Refile keeps the old slot out of the pick, so the new slot differs.
  private async place(e: Entry, hash: string | null): Promise<void> {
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
    // A clone that is already linked has its deck: the page must not ask again.
    if (e.item.deckId === null && copy.deckId !== null) {
      e.item.deckId = copy.deckId;
    }
    if (copy.slot !== null && (e.opts.mode === "add" || !e.opts.fileAway)) {
      e.item.slot = copy.slot;
      e.item.message = `Already filed at ${copy.slot}`;
      return;
    }
    if (!e.opts.fileAway) {
      return;
    }
    const slot = await this.pick(e, copy);
    if (slot === null) {
      return;
    }
    copy.slot = slot;
    copy.history.push({ at: this.d.now(), slot, status: copy.status });
    e.item.slot = slot;
    copy.dirty = true;
    await this.push(copy);
  }

  private async pick(e: Entry, copy: Copy): Promise<string | null> {
    const s = await this.d.settings();
    // A blank layout turns the filing off: no slot, no error.
    if (s.layout.trim() === "") {
      return null;
    }
    const layout = parseLayout(s.layout);
    if (layout.boxes === undefined) {
      e.item.message = `Fix the box layout: ${layout.errors[0]?.message ?? ""}`;
      return null;
    }
    // A refile frees the slot that the copy had: kf.c moves it on the next write.
    if (copy.slot !== null) {
      this.takenStale = true;
    }
    // Every await is above this line: the used set and the pick see one state.
    const taken = await this.takenRanges();
    const used = new Set<string>();
    for (const c of this.copies.values()) {
      if (c.slot !== null && c !== copy) {
        used.add(c.slot);
      }
    }
    // Refile must not give the same slot back.
    if (copy.slot !== null) {
      used.add(copy.slot);
    }
    const boxes: Box[] = layout.boxes;
    const reserved = e.opts.reservedBox ?? "";
    const pick: Pick = nextSlot(
      boxes,
      { used, last: this.state.lastSlot, ...(taken === null ? {} : { taken }) },
      reserved !== "" ? { reserved } : s.fillGaps ? "fillGaps" : "append",
    );
    if ("error" in pick) {
      e.item.message = pick.error;
      return null;
    }
    if (reserved === "") {
      this.state.lastSlot = pick.slot;
    }
    if (pick.newBox) {
      this.state.banner = `Started new box ${pick.box.id}`;
    }
    return pick.slot;
  }

  /**
   * TakenRanges returns the taken ranges of kf.c. It reads them again when a
   * run starts, after a copy is deleted or refiled, and after a sync. A
   * failed read, or a server without the route, gives null: the queue then
   * uses its own copies, and the scan goes on.
   */
  private takenRanges(): Promise<Taken | null> {
    if (this.takenStale) {
      this.takenStale = false;
      // One read at a time: a pick that comes while it is on its way waits for it.
      this.takenRead = (async () => {
        try {
          this.taken = await this.d.kfc.taken();
        } catch {
          this.taken = null;
        }
        return this.taken;
      })();
    }
    return this.takenRead;
  }

  /** Exclusive runs f after the filings and syncs that came before it. */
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
    this.exclusive(() => this.sync()).catch(() => undefined);
  }

  private retryable(e: Entry): boolean {
    return e.item.status === "error" && e.code !== null;
  }

  async retry(id: string): Promise<void> {
    await this.load();
    const e = this.entries.find((x) => x.item.id === id);
    if (e !== undefined && this.retryable(e)) {
      e.item.status = "queued";
      e.item.message = "";
      e.tries = 0;
    }
    this.paused = false;
    await this.save();
    this.kick();
  }

  async retryAll(): Promise<void> {
    await this.load();
    for (const e of this.entries) {
      if (this.retryable(e)) {
        e.item.status = "queued";
        e.item.message = "";
        e.tries = 0;
      }
    }
    this.paused = false;
    await this.save();
    this.kick();
  }

  /** Dismiss removes an entry of the list, and its code with it. */
  async dismiss(id: string): Promise<void> {
    await this.load();
    this.entries = this.entries.filter((e) => e.item.id !== id || e.item.status === "working");
    await this.save();
  }

  // Prune drops the oldest finished entries, so that the storage does not grow.
  private prune(): void {
    let done = this.entries.filter((e) => e.code === null && e.item.status !== "queued").length;
    this.entries = this.entries.filter((e) => {
      const finished = e.code === null && e.item.status !== "queued" && e.item.status !== "working";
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
    let deckId: string | null;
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
        deckId = await this.mvCall(() => this.d.mv.deckIdForCode(p.code));
      }
    }
    if (deckId === null) {
      throw new Error("The original deck is not known");
    }
    copy.deckId = deckId;
    copy.history.push({ at: this.d.now(), slot: copy.slot, status: copy.status });
    for (const e of this.entries) {
      if (e.copyId === copyId) {
        e.item.deckId = deckId;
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
   * Sync sends the copies that kf.c did not get, then loads the copies of the
   * user. A copy that kf.c had and no longer has is gone there (deleted on
   * the site), and it goes here, if it has no change to send. Only a whole
   * read counts: a failed or short read throws and prunes nothing.
   */
  async sync(): Promise<void> {
    await this.load();
    await this.pushDirty();
    this.takenStale = true;
    const before = [...this.copies.values()]
      .filter((c) => c.synced === true && !c.dirty && c.slot !== null)
      .map((c) => c.copyId);
    const remote = await this.d.kfc.copies();
    const there = new Set(remote.map((c) => c.copyId));
    for (const id of before) {
      const c = this.copies.get(id);
      if (c !== undefined && !c.dirty && !there.has(id)) {
        this.copies.delete(id);
      }
    }
    for (const c of remote) {
      const mine = this.copies.get(c.copyId);
      if (this.state.deleted.includes(c.copyId)) {
        continue;
      }
      if (mine === undefined || !mine.dirty) {
        this.copies.set(c.copyId, { ...c, dirty: false, synced: true });
      }
    }
    await this.save();
  }

  private async pushDirty(): Promise<void> {
    for (const id of this.state.deleted) {
      try {
        await this.d.kfc.deleteCopy(id);
        this.state.deleted = this.state.deleted.filter((x) => x !== id);
      } catch {
        // kf.c did not get it: the next sync or an idle queue tries again.
      }
    }
    for (const c of this.copies.values()) {
      if (c.dirty) {
        await this.push(c);
      }
    }
  }

  // The MV call with the pace. One call at a time, so the calls of the loop
  // and of linkClone keep the gap.
  private mvLock: Promise<unknown> = Promise.resolve();

  private mvCall<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mvLock.then(async () => {
      const gap = this.state.lastMv + this.state.wait - this.d.now();
      if (this.state.lastMv > 0 && gap > 0) {
        await this.d.sleep(gap);
      }
      this.state.lastMv = this.d.now();
      return fn();
    });
    this.mvLock = run.catch(() => undefined);
    return run;
  }

  private async drain(): Promise<void> {
    this.takenStale = true;
    for (;;) {
      const e = this.entries.find((x) => x.item.status === "queued");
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
  private backoff(e: Entry, retryAfterMs: number | null): void {
    this.state.wait = Math.min(Math.max(this.state.wait * 2, retryAfterMs ?? 0), mvPace.max);
    this.state.banner = `Master Vault is slow: waiting ${Math.round(this.state.wait / 1000)} s`;
    // The log line has no code.
    console.warn("scan: MV answered 429, wait", this.state.wait);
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
        // A deck URL: file only.
        await this.finish(e, "filed", e.deckId);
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
        await this.finish(e, "owned", known.deckId);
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
          await this.finish(e, "claimed", null, "Claimed by another user");
        } else if (r.kind === "invalid") {
          this.fast();
          await this.finish(e, "invalid", null, "Master Vault does not know this code");
        } else if (r.kind === "error") {
          await this.finish(e, "error", null, "Master Vault failed. Retry later");
        } else if (r.deckId !== null) {
          this.fast();
          await this.finish(e, "owned", r.deckId);
        } else {
          // A 409 has no UUID: remember that MV took the code, and look the deck up.
          e.registered = true;
          await this.save();
        }
        if (e.registered !== true) {
          return true;
        }
      }
      // kf.c may know the UUID of the hash, or the codes route tells.
      const deckId =
        (await this.d.kfc.lookup(h)) ?? (await this.mvCall(() => this.d.mv.deckIdForCode(code)));
      this.fast();
      if (deckId === null) {
        await this.finish(e, "error", null, "Registered, but the deck is not known. Retry");
      } else {
        await this.finish(e, "owned", deckId);
      }
      return true;
    } catch (err) {
      if (err instanceof MvRateLimit) {
        this.backoff(e, err.retryAfterMs);
        await this.save();
        return true;
      }
      if (err instanceof AuthError) {
        return this.stop(
          e,
          isMvAuth(err) ? "Sign in to Master Vault again" : "Sign in to keyforge.cards again",
        );
      }
      // A kf.c or network failure: keep the scan and wait for a retry.
      return this.stop(e, "Could not reach keyforge.cards or Master Vault. Retry");
    }
  }

  // A step that MV answered well: back to the normal wait.
  private fast(): void {
    this.state.wait = mvPace.base;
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
  ): Promise<void> {
    if (status === "owned" && deckId !== null) {
      await this.d.kfc.mine([deckId]);
    }
    let copy = this.copies.get(e.copyId);
    if (copy !== undefined) {
      if (status !== "filed") {
        copy.status = status;
      }
      copy.deckId = deckId ?? copy.deckId;
      copy = await this.reconcile(e, copy);
      // kf.c has every copy with a slot: it gets a change of status or deck too.
      if (copy.slot !== null) {
        copy.dirty = true;
        await this.push(copy);
      }
    }
    e.item.status = status;
    // A clone has no deck from its own scan: keep the deck that its copy already has.
    e.item.deckId = deckId ?? this.copies.get(e.copyId)?.deckId ?? e.item.deckId;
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
          o.item.message = "Done by a later scan";
        }
      }
    }
    this.prune();
    await this.save();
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
    if (e.opts.mode === "add" || !e.opts.fileAway) {
      other.hash ??= copy.hash;
      other.status = copy.status;
      await this.drop(copy, other);
      e.item.slot = other.slot;
      e.item.message = `Already filed at ${other.slot ?? ""}`;
      other.dirty = true;
      return other;
    }
    copy.hash ??= other.hash;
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

  private async push(copy: Copy): Promise<void> {
    try {
      await this.track(copy);
      await this.d.kfc.saveCopy(copy);
      copy.dirty = false;
      copy.synced = true;
    } catch {
      // The copy stays dirty: the next sync or an idle queue sends it again.
      copy.dirty = true;
    }
  }
}
