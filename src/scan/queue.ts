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
import type { RegisterResult } from "../sites/mv.ts";
import type { KV } from "../store.ts";
import { codeHash, parseScan } from "./code.ts";
import { type Box, nextSlot, parseLayout, type Pick } from "./layout.ts";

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
}

/** The part of the MV client that the queue uses. */
export interface MvScan {
  register(token: string, code: string): Promise<RegisterResult>;
  deckIdForCode(token: string, code: string): Promise<string | null>;
}

/** The part of the kf.c client that the queue uses. None of it gets a code. */
export interface KfcScan {
  /** The deck database: the deck ID of a hash that Amasser knows, or null. */
  lookup(hash: string): Promise<string | null>;
  rememberHash(hash: string, deckId: string): Promise<void>;
  mine(ids: string[]): Promise<void>;
  copies(): Promise<Copy[]>;
  saveCopy(c: Copy): Promise<void>;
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
  item: ScanItem;
  /** The code of a deck to register. Gone when the deck is done. */
  code: string | null;
  deckId: string | null;
  clone: boolean;
  opts: ScanOpts;
  tries: number;
}

interface State {
  seq: number;
  /** The wait before the next MV call. */
  wait: number;
  lastMv: number;
  lastSlot: string | null;
  banner: string;
}

const key = { queue: "scan.queue", copies: "scan.copies", state: "scan.state" };

const idle = (): State => ({ seq: 0, wait: mvPace.base, lastMv: 0, lastSlot: null, banner: "" });

export class ScanQueue {
  private entries: Entry[] = [];
  private copies = new Map<string, Copy>();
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

  /** Idle resolves when the queue has nothing to do now. */
  async idle(): Promise<void> {
    while (this.loop !== null) {
      await this.loop;
    }
  }

  private kick(): void {
    if (this.loop === null && !this.paused) {
      this.loop = this.drain().finally(() => {
        this.loop = null;
      });
    }
  }

  /**
   * Scan reads the text of a scan and queues it. A new code is registered in
   * the background: the item says "queued" until then.
   */
  async scan(text: string, opts: ScanOpts): Promise<ScanItem> {
    await this.load();
    const p = parseScan(text);
    this.state.banner = "";
    const id = String(++this.state.seq);
    const item: ScanItem = {
      id,
      hash: "",
      status: "queued",
      slot: null,
      deckId: null,
      message: "",
    };
    const entry: Entry = { item, code: null, deckId: null, clone: false, opts, tries: 0 };
    if (p.kind === "unknown") {
      item.status = "error";
      item.message = "This is not a deck code";
    } else if (p.kind === "deck") {
      entry.deckId = p.deckId;
      item.hash = p.deckId.slice(0, 8);
      item.deckId = p.deckId;
    } else {
      const h = await codeHash(p.code);
      item.hash = h.slice(0, 8);
      entry.code = p.code;
      entry.clone = p.kind === "clone";
    }
    this.entries.push(entry);
    await this.save();
    this.paused = false;
    this.kick();
    return { ...item };
  }

  async retry(id: string): Promise<void> {
    await this.load();
    const e = this.entries.find((x) => x.item.id === id);
    if (e !== undefined && e.item.status === "error" && (e.code !== null || e.deckId !== null)) {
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
      if (e.item.status === "error" && (e.code !== null || e.deckId !== null)) {
        e.item.status = "queued";
        e.item.message = "";
        e.tries = 0;
      }
    }
    this.paused = false;
    await this.save();
    this.kick();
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
        const token = await this.d.token();
        deckId =
          token === null ? null : await this.mvCall(() => this.d.mv.deckIdForCode(token, p.code));
      }
    }
    if (deckId === null) {
      throw new Error("The original deck is not known");
    }
    copy.deckId = deckId;
    copy.dirty = true;
    copy.history.push({ at: this.d.now(), slot: copy.slot, status: copy.status });
    for (const e of this.entries) {
      if (e.item.hash === copyId.slice(0, 8) && e.clone) {
        e.item.deckId = deckId;
      }
    }
    await this.push(copy);
    await this.save();
  }

  /** Copies returns the local copies, for the slot picker and the unlinked list. */
  allCopies(): Copy[] {
    return [...this.copies.values()].map((c) => structuredClone(c));
  }

  /** Sync loads the copies of the user from kf.c into the local map. */
  async sync(): Promise<void> {
    await this.load();
    for (const c of await this.d.kfc.copies()) {
      const mine = this.copies.get(c.copyId);
      if (mine === undefined || !mine.dirty) {
        this.copies.set(c.copyId, { ...c, dirty: false });
      }
    }
    await this.save();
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
    for (;;) {
      const e = this.entries.find((x) => x.item.status === "queued");
      if (e === undefined) {
        this.state.banner = this.state.banner.startsWith("Started") ? this.state.banner : "";
        await this.save();
        return;
      }
      if (!(await this.process(e))) {
        return;
      }
    }
  }

  /** Process returns false when the queue must stop and wait for a retry. */
  private async process(e: Entry): Promise<boolean> {
    e.item.status = "working";
    await this.save();
    try {
      if (e.code === null) {
        // A deck URL: file only.
        await this.finish(e, "filed", e.deckId, null);
        return true;
      }
      const code = e.code;
      const h = await codeHash(code);
      if (e.clone) {
        await this.finish(e, "clone", null, h);
        return true;
      }
      const known = this.copies.get(h);
      if (known?.status === "owned" && known.deckId !== null) {
        // The deck is known and owned: no MV call.
        await this.finish(e, "owned", known.deckId, h);
        return true;
      }
      const token = await this.d.token();
      if (token === null) {
        return this.stop(e, "Allow Master Vault access and sign in to scan");
      }
      const r = await this.mvCall(() => this.d.mv.register(token, code));
      if (r.kind === "error" && r.status === 429) {
        const next = Math.max(this.state.wait * 2, r.retryAfterMs ?? 0);
        this.state.wait = Math.min(next, mvPace.max);
        this.state.banner = `Master Vault is slow: waiting ${Math.round(this.state.wait / 1000)} s`;
        // Log the 429 without the code.
        console.warn("scan: MV answered 429, wait", this.state.wait);
        if (++e.tries >= mvPace.tries429) {
          e.item.status = "error";
          e.item.message = "Master Vault is busy. Try again later";
        } else {
          e.item.status = "queued";
        }
        await this.save();
        return true;
      }
      this.state.wait = mvPace.base;
      this.state.banner = this.state.banner.startsWith("Master Vault is slow")
        ? ""
        : this.state.banner;
      if (r.kind === "owned") {
        let deckId = r.deckId;
        if (deckId === null) {
          // A 409 has no UUID: kf.c may know it, or the codes route tells.
          deckId =
            (await this.d.kfc.lookup(h)) ??
            (await this.mvCall(() => this.d.mv.deckIdForCode(token, code)));
        }
        await this.finish(e, "owned", deckId, h);
      } else if (r.kind === "claimed") {
        await this.finish(e, "claimed", null, h, "Claimed by another user");
      } else if (r.kind === "invalid") {
        await this.finish(e, "invalid", null, h, "Master Vault does not know this code");
      } else {
        await this.finish(e, "error", null, h, "Master Vault failed. Retry later");
      }
      return true;
    } catch (err) {
      if (err instanceof AuthError) {
        return this.stop(e, "Sign in to Master Vault again");
      }
      // A kf.c or network failure: keep the scan and wait for a retry.
      return this.stop(e, "Could not reach keyforge.cards or Master Vault. Retry");
    }
  }

  private async stop(e: Entry, banner: string): Promise<boolean> {
    e.item.status = "queued";
    this.state.banner = banner;
    this.paused = true;
    await this.save();
    return false;
  }

  // Finish marks the deck as mine, remembers the hash, and files the copy.
  private async finish(
    e: Entry,
    status: ItemStatus,
    deckId: string | null,
    hash: string | null,
    message = "",
  ): Promise<void> {
    if (status === "owned" && deckId !== null) {
      await this.d.kfc.mine([deckId]);
    }
    if (deckId !== null && hash !== null && !e.clone) {
      await this.d.kfc.rememberHash(hash, deckId);
    }
    e.item.status = status;
    e.item.deckId = deckId;
    e.item.message = message;
    const id = hash ?? `deck:${e.deckId ?? ""}`;
    const old = this.copies.get(id);
    const copy: Copy = old ?? {
      copyId: id,
      hash,
      deckId,
      slot: null,
      status,
      clone: e.clone,
      history: [],
      dirty: false,
    };
    copy.deckId = deckId ?? copy.deckId;
    copy.status = status;
    this.copies.set(id, copy);
    if (e.opts.fileAway) {
      await this.file(e, copy);
      copy.dirty = true;
      await this.push(copy);
    }
    // The code is not needed after the deck is done.
    e.code = null;
    await this.save();
  }

  private async push(copy: Copy): Promise<void> {
    try {
      await this.d.kfc.saveCopy(copy);
      copy.dirty = false;
    } catch {
      // The copy stays dirty: the next change or sync sends it again.
      copy.dirty = true;
    }
  }

  private async file(e: Entry, copy: Copy): Promise<void> {
    if (copy.slot !== null && e.opts.mode === "add") {
      e.item.slot = copy.slot;
      e.item.message = `Already filed at ${copy.slot}`;
      return;
    }
    const s = await this.d.settings();
    const layout = parseLayout(s.layout);
    if (layout.boxes === undefined) {
      e.item.message = `Fix the box layout: ${layout.errors[0]?.message ?? ""}`;
      return;
    }
    const used = new Set<string>();
    for (const c of this.copies.values()) {
      if (c.slot !== null && c !== copy) {
        used.add(c.slot);
      }
    }
    const boxes: Box[] = layout.boxes;
    const reserved = e.opts.reservedBox;
    const pick: Pick = nextSlot(
      boxes,
      { used, last: this.state.lastSlot },
      reserved !== undefined && reserved !== "" ? { reserved } : s.fillGaps ? "fillGaps" : "append",
    );
    if ("error" in pick) {
      e.item.message = pick.error;
      return;
    }
    copy.slot = pick.slot;
    copy.history.push({ at: this.d.now(), slot: pick.slot, status: copy.status });
    if (reserved === undefined || reserved === "") {
      this.state.lastSlot = pick.slot;
    }
    if (pick.newBox) {
      this.state.banner = `Started new box ${pick.box.id}`;
    }
    e.item.slot = pick.slot;
  }
}
