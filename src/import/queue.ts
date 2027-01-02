/**
 * The import of an Archivist CSV (T-45). The file gives a Location text for
 * each deck. The queue finds the MV deck ID of a row that has only a code
 * (at the MV pace, one call each 5 s), and writes the text to kf.c. It
 * registers nothing: a deck that kf.c does not know is skipped and listed.
 *
 * The job is stored, so that a stop of the worker goes on. A deck code stays
 * in the storage only while its job runs and its deck is not found: it is
 * deleted when the deck is found, and when the job ends or is cancelled or
 * reset, in any state. A code is never logged or returned: the status holds
 * counts, the deck names (public) and the Location texts.
 *
 * A row that has a code also gets a copy on kf.c: the hash of the code, the
 * deck, and the Location text as its slot. A later scan of that code is then
 * known without Master Vault. The hash is stored (it cannot give the code
 * back); the code is not. A copy is a favour: when kf.c refuses it or is slow,
 * the texts still go, and the job says that some copies are missing.
 */
import { AuthError, HttpError } from "../http.ts";
import { codeHash, parseScan } from "../scan/code.ts";
import { type Copy, mvPace } from "../scan/queue.ts";
import { type LocateResult, type LocationItem, locKey } from "../sites/kfc.ts";
import { type DeckRef, deckName, MvRateLimit } from "../sites/mv.ts";
import type { KV } from "../store.ts";
import {
  type ArchivistRow,
  identity,
  isSeparator,
  lastPerDeck,
  location,
  locationProblem,
  parseArchivist,
  type Preview,
  type Separator,
  summary,
} from "./archivist.ts";

const key = "import.archivist";

/** The decks that one write to kf.c carries. */
const batch = 100;

/** The failures of kf.c or the network that one step takes before the job stops. */
const maxFails = 5;

/** The most clones of one deck that kf.c keeps. */
const maxClones = 50;

/** The most that a stored job may weigh (JSON characters): the extension storage has about 10 MB. */
export const maxStored = 3_000_000;

/** The least time between two requests of one import (ms). */
const putGapMs = 1_000;

/** The most requests that one import makes (a 429 and a retry count too). */
const maxRequests = 1_000;

/** kf.c does not know a deck that the person does not have: the import marks it as mine, and asks again this often. */
const maxUnknown = 3;
const unknownWaitMs = 60_000;

/** The copy writes of one import (each a request, at least a second apart). */
const maxCopyRequests = 1_500;

/** The resolved codes that wait in memory before the job is stored again. */
const saveEvery = 25;

interface Item {
  /** The line of the row in the file: a later row wins. */
  i: number;
  /** The deck code, until the deck is found. */
  c?: string;
  /** The MV deck ID (lowercase UUID). */
  d?: string;
  /** The Location text. */
  l: string;
  /** The ordinal of a clone (1 to 50). Without it, the text is the main text of the deck. */
  k?: number;
  /** The deck name of the file, for the list (at most 60 characters). */
  n: string;
  /** The hash of the deck code (a clone's own code), for the copy on kf.c. Not the code. */
  h?: string;
  /** True once the text is written: only the copy is left. */
  w?: true;
  /** How often kf.c said "unknown" (the deck is not in the collection yet), and the time before which it is not sent again. */
  u?: number;
  r?: number;
  /**
   * The deck ID is safe to mark as mine: it came from the lookup of the row's code, or the row has
   * no code. A row with both an ID and a code is not marked (the file may contradict itself).
   */
  v?: true;
}

export type ImportState = "running" | "done" | "cancelled" | "needs-newer" | "error";

interface Job {
  id: number;
  state: ImportState;
  /** The decks that wait. */
  items: Item[];
  /** The last row that was written for each deck. */
  seen: Record<string, number>;
  total: number;
  applied: number;
  skipped: { name: string; location: string; reason: string }[];
  skippedCount: number;
  message: string;
  /** True once kf.c did not take a copy or the copy budget is spent: no more copies. */
  copyOff?: true;
  /** True once kf.c refused a copy. */
  copyLost?: true;
}

export interface ImportStatus {
  state: ImportState | "none";
  total: number;
  applied: number;
  /** The decks that wait to be resolved or written. */
  pending: number;
  skipped: number;
  /** The first skipped decks, with the reason. No code. */
  skippedList: { name: string; location: string; reason: string }[];
  message: string;
}

export interface ImportDeps {
  kv: KV;
  /** The MV call with the shared pace (and the shared backoff on a 429). */
  paced<T>(fn: () => Promise<T>): Promise<T>;
  deckForCode(code: string): Promise<DeckRef | null>;
  locate(items: LocationItem[]): Promise<Map<string, LocateResult>>;
  /** Keep a copy on kf.c (PUT /api/amasser/copies/{copyId}). */
  saveCopy(copy: Copy): Promise<void>;
  /** Mark decks as the person's on kf.c (POST /api/amasser/mine); Decks then loads them. */
  mine(ids: string[]): Promise<void>;
  /** All the copies that kf.c has of the person: read once for each job, before the first copy. */
  copies(): Promise<Copy[]>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The most requests of one job (default 1000). */
  maxRequests?: number;
  /** The most copy writes of one job (default 1500). */
  maxCopyRequests?: number;
}

const listMax = 200;

const seenKey = (x: Item): string => locKey(x.d ?? "", x.k);

const none: ImportStatus = {
  state: "none",
  total: 0,
  applied: 0,
  pending: 0,
  skipped: 0,
  skippedList: [],
  message: "",
};

type StartError = { ok: false; error: { line: number; message: string } };

export class ImportQueue {
  private job: Job | null = null;
  private loaded: Promise<void> | null = null;
  private run: Promise<void> | null = null;
  /** The time of the last write to kf.c. */
  private flushed = Number.NEGATIVE_INFINITY;
  /** The steps since the job was stored. */
  private unsaved = 0;
  /** The requests of this job, and the time of the last one. */
  private requests = 0;
  private copyRequests = 0;
  /** The copies that kf.c had when the job began to write copies, and the ones it wrote since. */
  private held: { byId: Map<string, Copy>; byDeck: Map<string, Copy[]> } | null = null;
  private lastPut = Number.NEGATIVE_INFINITY;
  /** The sleeps that a cancel, a reset or a new job ends at once. */
  private naps = new Set<() => void>();

  private readonly d: ImportDeps;

  constructor(d: ImportDeps) {
    this.d = d;
  }

  // A sleep that wake() ends: a cancel must not wait for a 10 minute pause.
  private nap(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        this.naps.delete(done);
        resolve();
      };
      this.naps.add(done);
      this.d.sleep(ms).then(done, done);
    });
  }

  private wake(): void {
    for (const done of this.naps) {
      done();
    }
  }

  load(): Promise<void> {
    this.loaded ??= (async () => {
      const got = (await this.d.kv.get([key]))[key] as Job | undefined;
      this.job = got !== undefined && Array.isArray(got.items) ? got : null;
      // A job that is not running holds no code (an older build may have left some).
      if (this.job !== null && this.job.state !== "running" && this.wipe(this.job)) {
        await this.save().catch(() => undefined);
      }
      // A server that was too old may be newer now: the staged texts try again.
      if (this.job?.state === "needs-newer") {
        this.job.state = "running";
        this.job.message = "";
      }
      this.kick();
    })();
    return this.loaded;
  }

  /** Parse reads a file for the preview. It changes nothing. */
  parse(
    text: string,
    sep: Separator,
  ): { ok: true; preview: Preview } | { ok: false; error: { line: number; message: string } } {
    const r = parseArchivist(text);
    return "error" in r
      ? { ok: false, error: r.error }
      : { ok: true, preview: summary(r.rows, sep) };
  }

  async start(
    text: string,
    sep: Separator,
  ): Promise<{ ok: true; status: ImportStatus } | StartError> {
    await this.load();
    if (!isSeparator(sep)) {
      throw new Error("bad request");
    }
    const r = parseArchivist(text);
    if ("error" in r) {
      return { ok: false, error: r.error };
    }
    const job = await this.make(r.rows, sep);
    if (JSON.stringify(job).length > maxStored) {
      return {
        ok: false,
        error: { line: 0, message: "this file has too many decks for one import: split it" },
      };
    }
    // Store the job first: a full storage is a failed start, and the old job stays.
    const before = this.job;
    this.job = job;
    try {
      await this.save();
    } catch {
      this.job = before;
      return {
        ok: false,
        error: {
          line: 0,
          message: "there is not enough room in the browser storage for this import",
        },
      };
    }
    this.flushed = Number.NEGATIVE_INFINITY;
    this.unsaved = 0;
    this.requests = 0;
    this.copyRequests = 0;
    this.held = null;
    this.wake();
    this.kick();
    return { ok: true, status: this.status() };
  }

  private async make(rows: ArchivistRow[], sep: Separator): Promise<Job> {
    const job: Job = {
      id: (this.job?.id ?? 0) + 1,
      state: "running",
      items: [],
      seen: {},
      total: 0,
      applied: 0,
      skipped: [],
      skippedCount: 0,
      message: "",
    };
    const usable: ArchivistRow[] = [];
    for (const row of rows) {
      if (identity(row) === "" || location(row, sep) === "") {
        this.skip(
          job,
          row.deckName,
          location(row, sep),
          row.badId ? "The deck ID is not a UUID" : "Row without a deck or a location",
        );
      } else {
        usable.push(row);
      }
    }
    const clones = new Map<string, number>();
    for (const row of lastPerDeck(usable)) {
      const text = location(row, sep);
      const problem = locationProblem(text);
      if (problem !== null) {
        this.skip(job, row.deckName, text, problem);
        continue;
      }
      // The line of the row carries the order: no search of the rows.
      const item: Item = { i: row.line, l: text, n: (deckName(row.deckName) ?? "").slice(0, 60) };
      if (row.clone) {
        if (row.deckId === "") {
          this.skip(job, row.deckName, text, "A clone without its original deck");
          continue;
        }
        const n = (clones.get(row.deckId) ?? 0) + 1;
        clones.set(row.deckId, n);
        if (n > maxClones) {
          this.skip(job, row.deckName, text, `More than ${maxClones} clones of one deck`);
          continue;
        }
        item.k = n;
      }
      if (row.deckId !== "") {
        item.d = row.deckId;
      } else {
        item.c = row.code;
      }
      // The hash of the code, for the copy. A code that is not a deck code has none.
      const scan = row.code === "" ? null : parseScan(row.code);
      if (scan !== null && (scan.kind === "code" || scan.kind === "clone")) {
        item.h = await codeHash(scan.code);
      }
      if (item.d !== undefined && item.h === undefined) {
        item.v = true;
      }
      job.items.push(item);
    }
    // The decks that have an ID go first: they need no MV call.
    job.items.sort((a, b) => Number(a.d === undefined) - Number(b.d === undefined) || a.i - b.i);
    job.total = job.items.length + job.skippedCount;
    return job;
  }

  private skip(job: Job, name: string, loc: string, reason: string): void {
    job.skippedCount++;
    if (job.skipped.length < listMax) {
      job.skipped.push({ name: (deckName(name) ?? "").slice(0, 60), location: loc, reason });
    }
  }

  status(): ImportStatus {
    const j = this.job;
    if (j === null) {
      return none;
    }
    return {
      state: j.state,
      total: j.total,
      applied: j.applied,
      pending: j.items.length,
      skipped: j.skippedCount,
      skippedList: j.skipped.slice(0, 50),
      message: j.message,
    };
  }

  async getStatus(): Promise<ImportStatus> {
    await this.load();
    return this.status();
  }

  /**
   * Wipe deletes the deck codes of a job. A code-only deck that was not found
   * cannot go on without its code: it is dropped with a reason. It returns
   * whether anything changed.
   */
  private wipe(job: Job): boolean {
    let changed = false;
    const keep: Item[] = [];
    for (const it of job.items) {
      if (it.w === true) {
        // The text is written: only a copy was left.
        changed = true;
        continue;
      }
      if (it.c !== undefined) {
        delete it.c;
        changed = true;
      }
      if (it.d === undefined) {
        this.skip(job, it.n, it.l, "Not found before the import stopped");
      } else {
        keep.push(it);
      }
    }
    job.items = keep;
    return changed;
  }

  /** Cancel stops the job and deletes the codes that it holds, in any state. */
  async cancel(): Promise<ImportStatus> {
    await this.load();
    const job = this.job;
    if (job !== null) {
      if (job.state === "running") {
        job.state = "cancelled";
        job.message = "Cancelled";
      }
      this.wipe(job);
      if (job.state === "cancelled") {
        job.items = [];
      }
      this.wake();
      await this.save();
    }
    return this.status();
  }

  /** Reset forgets the job and its codes (Reset all data, and a removed account). */
  async reset(): Promise<void> {
    await this.load();
    this.job = null;
    this.held = null;
    this.wake();
    await this.d.kv.remove([key]);
  }

  async idle(): Promise<void> {
    while (this.run !== null) {
      await this.run;
    }
  }

  private async save(): Promise<void> {
    this.unsaved = 0;
    if (this.job === null) {
      await this.d.kv.remove([key]);
    } else {
      await this.d.kv.set({ [key]: this.job });
    }
  }

  private kick(): void {
    if (this.run !== null || this.job?.state !== "running") {
      return;
    }
    const job = this.job;
    this.run = this.go(job)
      .catch(async () => {
        if (this.job === job && job.state === "running") {
          await this.stop(job, "error", "The import stopped: the storage or keyforge.cards failed");
        }
      })
      .finally(() => {
        this.run = null;
        // A job that started while the last step was on its way (after a cancel) runs now.
        this.kick();
      });
  }

  private live(job: Job): boolean {
    return this.job === job && job.state === "running";
  }

  private async go(job: Job): Promise<void> {
    while (this.live(job)) {
      if (job.items.length === 0) {
        job.state = "done";
        job.message =
          job.copyOff === true || job.copyLost === true
            ? "Some decks were not saved for a quick lookup on keyforge.cards; their texts are saved"
            : "";
        await this.save();
        return;
      }
      const lone = job.items.find((x) => x.d === undefined && x.c === undefined);
      if (lone !== undefined) {
        this.drop(job, lone, "No deck code");
        continue;
      }
      // A text that is written but has no copy yet, or a clone that only a copy can write.
      const copyNow = job.items.find(
        (x) => x.d !== undefined && (x.w === true || this.byCopy(job, x)),
      );
      if (copyNow !== undefined) {
        if (!(await this.copy(job, copyNow))) {
          return;
        }
        continue;
      }
      const ready = job.items.filter((x) => x.d !== undefined && (x.r ?? 0) <= this.d.now());
      const open = job.items.find((x) => x.d === undefined);
      if (ready.length === 0 && open === undefined) {
        // Only decks that wait for kf.c to load them are left.
        const next = Math.min(...job.items.map((x) => x.r ?? 0));
        await this.nap(Math.max(next - this.d.now(), 1_000));
        continue;
      }
      // The site limits the requests of an IP: write whole batches. A batch goes when it is full,
      // when no code waits to be found, or when the last write is a minute old.
      if (
        ready.length > 0 &&
        (ready.length >= batch || open === undefined || this.d.now() - this.flushed >= 60_000)
      ) {
        this.flushed = this.d.now();
        if (!(await this.write(job, ready.slice(0, batch)))) {
          return;
        }
      } else if (open !== undefined) {
        if (!(await this.resolve(job, open))) {
          return;
        }
      }
    }
  }

  private drop(job: Job, it: Item, reason: string): void {
    job.items = job.items.filter((x) => x !== it);
    this.skip(job, it.n, it.l, reason);
  }

  // Find the deck of a code. It returns false when the job stops.
  private async resolve(job: Job, it: Item): Promise<boolean> {
    const code = it.c;
    if (code === undefined) {
      this.drop(job, it, "No deck code");
      return true;
    }
    for (let tries = 0; this.live(job);) {
      try {
        // The shared pace slows down on a 429 for the scans too.
        const ref = await this.d.paced(() => this.d.deckForCode(code));
        if (!this.live(job)) {
          return false;
        }
        delete it.c;
        if (ref === null) {
          this.drop(job, it, "Master Vault does not know this code");
        } else {
          it.d = ref.id.toLowerCase();
          it.v = true;
        }
        // Not stored at each step: a restart finds the code again, and the next store has it gone.
        if (++this.unsaved >= saveEvery) {
          await this.save();
        }
        return true;
      } catch (e) {
        if (e instanceof AuthError) {
          return this.stop(job, "error", "Sign in to Master Vault again");
        }
        if (e instanceof MvRateLimit) {
          if (++tries >= mvPace.tries429) {
            return this.stop(job, "error", "Master Vault is busy. Try again later");
          }
        } else if (++tries >= maxFails) {
          return this.stop(job, "error", "Could not reach Master Vault");
        } else {
          await this.nap(10_000 * tries);
        }
      }
    }
    return false;
  }

  /** Stop ends the job, and deletes the codes that it holds. */
  private async stop(job: Job, state: ImportState, message: string): Promise<boolean> {
    if (this.job === job && job.state === "running") {
      job.state = state;
      job.message = message;
      this.wipe(job);
      await this.save().catch(() => undefined);
    }
    return false;
  }

  // Wait until a second has passed since the last request. False when the job ended meanwhile.
  private async gap(job: Job): Promise<boolean> {
    const gap = this.lastPut + putGapMs - this.d.now();
    if (gap > 0) {
      await this.nap(gap);
    }
    return this.live(job);
  }

  // A clone that has a hash is written by its copy: kf.c gives the copy its own clone ordinal and
  // writes the text. A text written at the ordinal of the file as well would be there twice.
  private byCopy(job: Job, x: Item): boolean {
    return x.k !== undefined && x.h !== undefined && job.copyOff !== true;
  }

  // Send the items, at least a second after the last request. The server answers 400 only for the
  // whole body (count, size, JSON): a per-item problem comes as "invalid". So a 400 is split once
  // into halves, and a 400 again stops the job. It returns false when the job stops.
  private async put(
    job: Job,
    items: LocationItem[],
    depth = 0,
  ): Promise<Map<string, LocateResult> | false> {
    let limited = 0;
    for (let fails = 0; this.live(job);) {
      if (!(await this.gap(job))) {
        return false;
      }
      if (++this.requests > (this.d.maxRequests ?? maxRequests)) {
        await this.stop(job, "error", "Too many requests for one import: start it again");
        return false;
      }
      this.lastPut = this.d.now();
      try {
        return await this.d.locate(items);
      } catch (e) {
        if (e instanceof AuthError) {
          await this.stop(job, "error", "Sign in to keyforge.cards again");
          return false;
        }
        if (e instanceof HttpError && (e.status === 400 || e.status === 413 || e.status === 422)) {
          if (depth > 0 || items.length === 1) {
            await this.stop(job, "error", "keyforge.cards refused the request");
            return false;
          }
          const mid = Math.ceil(items.length / 2);
          const a = await this.put(job, items.slice(0, mid), 1);
          const b = a === false ? false : await this.put(job, items.slice(mid), 1);
          return a === false || b === false ? false : new Map([...a, ...b]);
        }
        if (e instanceof HttpError && e.status === 429) {
          // Honour Retry-After; a 429 is not a failure, but repeated ones may end in a ban: stop.
          if (++limited >= 6) {
            await this.stop(job, "error", "keyforge.cards is busy. Try again later");
            return false;
          }
          await this.nap(
            Math.min(Math.max(e.retryAfterMs ?? 0, 30_000 * 2 ** (limited - 1)), 600_000),
          );
          continue;
        }
        if (++fails >= maxFails) {
          await this.stop(job, "error", "Could not reach keyforge.cards");
          return false;
        }
        await this.nap(10_000 * fails);
      }
    }
    return false;
  }

  // Keep the copy of a deck on kf.c: the code hash, the deck and the text as the slot. A text that
  // is written already only needs the copy; a clone is written by it. A failure of the copy does
  // not stop the job, except a lost sign-in: the copies are switched off and the texts go on.
  // It returns false when the job stops.
  private async copy(job: Job, it: Item): Promise<boolean> {
    if (job.copyOff === true && it.w === true) {
      // The copies are off: this text is written, and its copy is not tried.
      job.items = job.items.filter((x) => x !== it);
      return true;
    }
    const clone = it.k !== undefined;
    const status = clone ? "clone" : "owned";
    const copy: Copy = {
      copyId: it.h as string,
      hash: it.h as string,
      deckId: it.d as string,
      slot: it.l,
      status,
      clone,
      history: [{ at: this.d.now(), slot: it.l, status }],
      dirty: false,
    };
    const done = async (outcome: "ok" | "refused" | "off" | "held"): Promise<boolean> => {
      if (!this.live(job)) {
        return false;
      }
      if (outcome === "off") {
        job.copyOff = true;
      } else if (outcome === "refused") {
        job.copyLost = true;
      }
      if (clone && it.w !== true) {
        // The copy is the write of this clone.
        if (outcome === "ok") {
          job.applied++;
          job.seen[seenKey(it)] = it.i;
        } else if (outcome === "refused") {
          this.skip(job, it.n, it.l, "keyforge.cards refused this text or deck ID");
        } else if (outcome === "held") {
          this.skip(job, it.n, it.l, "This clone is a copy on keyforge.cards already");
        }
      }
      // A clone of a job whose copies are off stays: it goes by the text route.
      if (outcome !== "off" || it.w === true) {
        job.items = job.items.filter((x) => x !== it);
      }
      if (++this.unsaved >= saveEvery) {
        await this.save();
      }
      return true;
    };
    // What kf.c holds: one read for the job. A copy that exists stays as it is (its history and
    // name are not replaced), and a deck that has a main copy with another ID (a deck: copy) gets
    // no second one, slotted or not: kf.c would write the text of both ("A105, Shelf 3") over the
    // imported text, and a copy without a slot gets one when it is filed later.
    if (this.held === null) {
      if (!(await this.gap(job))) {
        return false;
      }
      this.lastPut = this.d.now();
      try {
        const all = await this.d.copies();
        const byId = new Map(all.map((c) => [c.copyId, c]));
        const byDeck = new Map<string, Copy[]>();
        for (const c of all) {
          if (c.deckId !== null) {
            byDeck.set(c.deckId, [...(byDeck.get(c.deckId) ?? []), c]);
          }
        }
        this.held = { byId, byDeck };
      } catch (e) {
        if (e instanceof AuthError) {
          return this.stop(job, "error", "Sign in to keyforge.cards again");
        }
        return done("off");
      }
    }
    const id = it.d as string;
    const others = this.held.byDeck.get(id) ?? [];
    if (
      this.held.byId.has(copy.copyId) ||
      (!clone && others.some((c) => !c.clone && c.copyId !== copy.copyId))
    ) {
      return done("held");
    }
    let limited = 0;
    for (let fails = 0; this.live(job);) {
      if (!(await this.gap(job))) {
        return false;
      }
      if (++this.copyRequests > (this.d.maxCopyRequests ?? maxCopyRequests)) {
        return done("off");
      }
      this.lastPut = this.d.now();
      try {
        await this.d.saveCopy(copy);
        this.held.byId.set(copy.copyId, copy);
        this.held.byDeck.set(id, [...others, copy]);
        return done("ok");
      } catch (e) {
        if (e instanceof AuthError) {
          return this.stop(job, "error", "Sign in to keyforge.cards again");
        }
        if (e instanceof HttpError && (e.status === 400 || e.status === 413 || e.status === 422)) {
          return done("refused");
        }
        if (e instanceof HttpError && e.status === 429) {
          if (++limited >= 3) {
            return done("off");
          }
          await this.nap(
            Math.min(Math.max(e.retryAfterMs ?? 0, 30_000 * 2 ** (limited - 1)), 600_000),
          );
          continue;
        }
        if (++fails >= 3) {
          return done("off");
        }
        await this.nap(10_000 * fails);
      }
    }
    return false;
  }

  // Write the texts. It returns false when the job stops.
  private async write(job: Job, group: Item[]): Promise<boolean> {
    const gone = new Set<Item>();
    const out = (x: Item, reason: string): void => {
      gone.add(x);
      this.skip(job, x.n, x.l, reason);
    };
    // Of one deck in the batch only the row with the highest line goes: the server takes the last
    // item of a deck, and an earlier row (found by its code) must not win over a later one.
    const top = new Map<string, number>();
    for (const x of group) {
      top.set(seenKey(x), Math.max(top.get(seenKey(x)) ?? -1, x.i));
    }
    const send = group.filter((x) => {
      if (this.byCopy(job, x)) {
        return false;
      }
      // A row that was written already, or a later row of the same batch, moved this deck.
      const later = (job.seen[seenKey(x)] ?? -1) > x.i || (top.get(seenKey(x)) ?? x.i) > x.i;
      if (later) {
        out(x, "A later row moved this deck");
      }
      return !later;
    });
    let results = new Map<string, LocateResult>();
    if (send.length > 0) {
      const got = await this.put(
        job,
        send.map((x) => ({
          deckId: x.d as string,
          location: x.l,
          ...(x.k === undefined ? {} : { clone: x.k }),
        })),
      );
      if (got === false || !this.live(job)) {
        return false;
      }
      results = got;
    }
    if (send.some((x) => results.get(seenKey(x)) === "unsupported")) {
      // The server has no route for the text yet: the decks stay staged, and the import tries
      // again the next time that the extension starts.
      job.items = job.items.filter((x) => !gone.has(x));
      return this.stop(
        job,
        "needs-newer",
        "Needs a newer Decks. The texts stay on this device, and Amasser tries again when it starts.",
      );
    }
    const unknown = new Set<string>();
    for (const x of send) {
      const res = results.get(seenKey(x));
      if (res === "ok") {
        job.applied++;
        job.seen[seenKey(x)] = x.i;
        if (x.h !== undefined && job.copyOff !== true) {
          // Only the copy is left.
          x.w = true;
        } else {
          gone.add(x);
        }
      } else if (res === "unknown") {
        if (x.v === true && (x.u ?? 0) < maxUnknown) {
          // Not in the collection of kf.c: mark it as mine, and ask again later.
          x.u = (x.u ?? 0) + 1;
          x.r = this.d.now() + unknownWaitMs * x.u;
          unknown.add(x.d as string);
        } else {
          out(x, "Not in your collection on keyforge.cards");
        }
      } else if (res === "invalid") {
        out(x, "keyforge.cards refused this text or deck ID");
      } else {
        out(x, "keyforge.cards did not take this text");
      }
    }
    job.items = job.items.filter((x) => !gone.has(x));
    if (unknown.size > 0 && !(await this.markMine(job, [...unknown]))) {
      return false;
    }
    await this.save();
    return true;
  }

  // Tell kf.c that these decks are the person's (also a deck that another user owns on MV).
  // Decks loads them; the texts are sent again later. A failure is not the end of the job, except
  // a lost sign-in.
  private async markMine(job: Job, ids: string[]): Promise<boolean> {
    for (let at = 0; at < ids.length; at += 200) {
      for (let limited = 0; this.live(job);) {
        if (!(await this.gap(job))) {
          return false;
        }
        if (++this.requests > (this.d.maxRequests ?? maxRequests)) {
          await this.stop(job, "error", "Too many requests for one import: start it again");
          return false;
        }
        this.lastPut = this.d.now();
        try {
          await this.d.mine(ids.slice(at, at + 200));
          break;
        } catch (e) {
          if (e instanceof AuthError) {
            return this.stop(job, "error", "Sign in to keyforge.cards again");
          }
          if (e instanceof HttpError && e.status === 429 && ++limited < 3) {
            await this.nap(
              Math.min(Math.max(e.retryAfterMs ?? 0, 30_000 * 2 ** (limited - 1)), 600_000),
            );
            continue;
          }
          // Any other failure: the texts are asked again later anyway.
          break;
        }
      }
    }
    return this.live(job);
  }
}
