/**
 * The import of an Archivist CSV (T-45). The file gives a Location text for
 * each deck. The queue finds the MV deck ID of a row that has only a code
 * (at the MV pace, one call each 5 s), and writes the text to kf.c. It
 * registers nothing: a deck that kf.c does not know is skipped and listed.
 *
 * The job is stored after each step, so that a stop of the worker goes on.
 * A code stays in the storage only until its deck is found, and it is never
 * logged or returned: the status holds counts, the deck names (public) and
 * the Location texts.
 */
import { AuthError, HttpError } from "../http.ts";
import { type DeckRef, MvRateLimit } from "../sites/mv.ts";
import type { LocateResult, LocationItem } from "../sites/kfc.ts";
import { mvPace } from "../scan/queue.ts";
import type { KV } from "../store.ts";
import {
  type ArchivistRow,
  identity,
  isSeparator,
  lastPerDeck,
  location,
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

interface Item {
  /** The position in the file: a later row wins. */
  i: number;
  /** The deck code, until the deck is found. */
  c?: string;
  /** The MV deck ID. */
  d?: string;
  /** The Location text. */
  l: string;
  /** A clone: its own location field. */
  k?: true;
  /** The deck name of the file, for the list. */
  n: string;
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
  /** The MV call with the shared pace. */
  paced<T>(fn: () => Promise<T>): Promise<T>;
  deckForCode(code: string): Promise<DeckRef | null>;
  locate(items: LocationItem[]): Promise<Map<string, LocateResult>>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const listMax = 200;

const seenKey = (x: Item): string => `${x.k === true ? "clone:" : ""}${x.d ?? ""}`;

export class ImportQueue {
  private job: Job | null = null;
  private loaded: Promise<void> | null = null;
  private run: Promise<void> | null = null;
  private wait: number = mvPace.base;
  /** The time of the last write to kf.c. */
  private flushed = Number.NEGATIVE_INFINITY;

  private readonly d: ImportDeps;

  constructor(d: ImportDeps) {
    this.d = d;
  }

  load(): Promise<void> {
    this.loaded ??= (async () => {
      const got = (await this.d.kv.get([key]))[key] as Job | undefined;
      this.job = got !== undefined && Array.isArray(got.items) ? got : null;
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
  ): Promise<
    { ok: true; status: ImportStatus } | { ok: false; error: { line: number; message: string } }
  > {
    await this.load();
    if (!isSeparator(sep)) {
      throw new Error("bad request");
    }
    const r = parseArchivist(text);
    if ("error" in r) {
      return { ok: false, error: r.error };
    }
    const job = this.make(r.rows, sep);
    this.job = job;
    this.flushed = Number.NEGATIVE_INFINITY;
    await this.save();
    this.kick();
    return { ok: true, status: this.status() };
  }

  private make(rows: ArchivistRow[], sep: Separator): Job {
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
    for (const row of rows.filter((x) => identity(x) === "" || location(x, sep) === "")) {
      this.skip(job, row.deckName, location(row, sep), "Row without a deck or a location");
    }
    const usable = rows.filter((x) => identity(x) !== "" && location(x, sep) !== "");
    for (const row of lastPerDeck(usable)) {
      const item: Item = { i: rows.indexOf(row), l: location(row, sep), n: row.deckName };
      if (row.deckId !== "") {
        item.d = row.deckId;
      } else {
        item.c = row.code;
      }
      if (row.clone) {
        item.k = true;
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
      job.skipped.push({ name: name.slice(0, 120), location: loc, reason });
    }
  }

  status(): ImportStatus {
    const j = this.job;
    if (j === null) {
      return {
        state: "none",
        total: 0,
        applied: 0,
        pending: 0,
        skipped: 0,
        skippedList: [],
        message: "",
      };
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

  /** Cancel stops the job and drops the codes that it still holds. */
  async cancel(): Promise<ImportStatus> {
    await this.load();
    if (this.job?.state === "running") {
      this.job.state = "cancelled";
      this.job.message = "Cancelled";
      for (const it of this.job.items) {
        delete it.c;
      }
      await this.save();
    }
    return this.status();
  }

  async idle(): Promise<void> {
    while (this.run !== null) {
      await this.run;
    }
  }

  private async save(): Promise<void> {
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
          job.state = "error";
          job.message = "The import stopped: the storage or keyforge.cards failed";
          await this.save().catch(() => undefined);
        }
      })
      .finally(() => {
        this.run = null;
      });
  }

  private live(job: Job): boolean {
    return this.job === job && job.state === "running";
  }

  private async go(job: Job): Promise<void> {
    while (this.live(job)) {
      if (job.items.length === 0) {
        job.state = "done";
        job.message = "";
        await this.save();
        return;
      }
      const lone = job.items.find((x) => x.d === undefined && x.k === true);
      if (lone !== undefined) {
        this.drop(job, lone, "A clone without its original deck");
        continue;
      }
      const ready = job.items.filter((x) => x.d !== undefined);
      const open = job.items.find((x) => x.d === undefined);
      // The site limits the requests of an IP: write whole batches. A batch goes when it is full,
      // when no code waits to be found, or when the last write is a minute old.
      const first = ready[0];
      if (
        first !== undefined &&
        (ready.length >= batch || open === undefined || this.d.now() - this.flushed >= 60_000)
      ) {
        const clone = first.k === true;
        const group = ready.filter((x) => (x.k === true) === clone).slice(0, batch);
        this.flushed = this.d.now();
        if (!(await this.write(job, group, clone))) {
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
        const ref = await this.d.paced(() => this.d.deckForCode(code));
        if (!this.live(job)) {
          return false;
        }
        this.wait = mvPace.base;
        delete it.c;
        if (ref === null) {
          this.drop(job, it, "Master Vault does not know this code");
        } else {
          it.d = ref.id;
        }
        await this.save();
        return true;
      } catch (e) {
        if (e instanceof MvRateLimit) {
          this.wait = Math.min(Math.max(this.wait * 2, e.retryAfterMs ?? 0), mvPace.max);
          if (++tries >= mvPace.tries429) {
            return this.stop(job, "error", "Master Vault is busy. Try again later");
          }
          await this.d.sleep(this.wait);
        } else if (++tries >= maxFails) {
          return this.stop(job, "error", "Could not reach Master Vault");
        } else {
          await this.d.sleep(10_000 * tries);
        }
      }
    }
    return false;
  }

  private async stop(job: Job, state: ImportState, message: string): Promise<boolean> {
    if (this.job === job && job.state === "running") {
      job.state = state;
      job.message = message;
      await this.save();
    }
    return false;
  }

  // Write the texts. It returns false when the job stops.
  private async write(job: Job, group: Item[], clone: boolean): Promise<boolean> {
    // A later row of the same deck (found by a code) wins over an earlier one.
    const send = group.filter((x) => {
      const later = (job.seen[seenKey(x)] ?? -1) > x.i;
      if (later) {
        this.drop(job, x, "A later row moved this deck");
      }
      return !later;
    });
    let results = new Map<string, LocateResult>();
    let limited = 0;
    for (let fails = 0; send.length > 0;) {
      try {
        const items: LocationItem[] = send.map((x) => ({
          deckId: x.d as string,
          location: x.l,
          ...(clone ? { clone: true } : {}),
        }));
        results = await this.d.locate(items);
        break;
      } catch (e) {
        if (e instanceof AuthError) {
          return this.stop(job, "error", "Sign in to keyforge.cards again");
        }
        if (e instanceof HttpError && e.status === 429) {
          // Honour Retry-After; a 429 is not a failure, but repeated ones may end in a ban: stop.
          if (++limited >= 6) {
            return this.stop(job, "error", "keyforge.cards is busy. Try again later");
          }
          await this.d.sleep(
            Math.min(Math.max(e.retryAfterMs ?? 0, 30_000 * 2 ** (limited - 1)), 600_000),
          );
          if (!this.live(job)) {
            return false;
          }
          continue;
        }
        if (++fails >= maxFails) {
          return this.stop(job, "error", "Could not reach keyforge.cards");
        }
        await this.d.sleep(10_000 * fails);
      }
      if (!this.live(job)) {
        return false;
      }
    }
    if (!this.live(job)) {
      return false;
    }
    if (send.some((x) => results.get(x.d as string) === "unsupported")) {
      // The server has no route for the text yet: the decks stay staged.
      return this.stop(job, "needs-newer", "Needs a newer Decks: the texts wait on this device");
    }
    for (const x of send) {
      const res = results.get(x.d as string);
      if (res === "ok") {
        job.items = job.items.filter((y) => y !== x);
        job.applied++;
        job.seen[seenKey(x)] = x.i;
      } else if (res === "unknown") {
        this.drop(job, x, "Not in your collection on keyforge.cards");
      } else if (res === "invalid") {
        this.drop(job, x, "keyforge.cards did not take this text");
      } else {
        this.drop(job, x, "keyforge.cards did not take this text");
      }
    }
    await this.save();
    return true;
  }
}
