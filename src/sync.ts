import { AuthError, HttpError } from "./http.ts";
import { type MvPacer } from "./mvpace.ts";
import { redact } from "./redact.ts";
import { mergeNote, mergeTags } from "./merge.ts";
import {
  addNotes,
  emptyNotes,
  emptyRecord,
  type NotesStatus,
  sendNotes,
  sendScores,
  type RecordEnv,
  type ScoreSource,
} from "./record.ts";
import { sources } from "./settings.ts";
import { type Dok } from "./sites/dok.ts";
import { type Kfc } from "./sites/kfc.ts";
import { errorFields, type LogFields } from "./log.ts";
import { type Mv, mvPageSize, type Transfer } from "./sites/mv.ts";
import { type Tco, tcoTokenAge } from "./sites/tco.ts";
import { legacy, type Store } from "./store.ts";
import {
  type Account,
  accountKey,
  type DokFeatures,
  type Settings,
  type Site,
  siteNames,
  type Status,
  type SyncReason,
  type Target,
  targets,
} from "./types.ts";

/** The pace of the calls to each site, in ms. */
/**
 * LibraryKey names the time of the last library read of an account. The
 * TCO key has a version: older reads missed decks, so each TCO account
 * reads its library again once.
 */
const libraryKey = (t: Target, a: Account): string =>
  t === "tco" ? `library.tco.v4.${a.id}` : `library.${t}.${a.id}`;

/** AccoladesKey names the accolade counts last sent to a keyforge.cards account. */
const accoladesKey = (a: Account): string => `accolades.kfc.${a.id}`;

/** KfcOff is the warning of a sync that skips a connected keyforge.cards account. */
export const kfcOff =
  'keyforge.cards copy is off: turn on "Copy MV decks to KF Decks" in the settings';

interface ConnectMarker {
  known: boolean;
  /** The keyforge.cards account of the connect. */
  account: string;
  /** The id of the connect, so that a later connect does not lose its marker. */
  id: string;
  /** A cancel asked for no sync after the connect. */
  noSync?: boolean;
}

/** ConnectKey names the keyforge.cards connect that waits for a running sync. */
const connectKey = "connect.pending";

/** NotesKey names the time of the last notes sync. */
const notesKey = "notes.last";
const recordKey = "record.status";
/** A list page that fails in this many runs in a row is passed by the record walk. */
const recordFailTries = 3;
const mvNotesKey = "record.notes";
const recordLastKey = "record.last";
const mvNotesLastKey = "record.notes.last";

/**
 * DokFeaturesKey names what DoK last let the account do. DoK keeps notes and
 * tags for Patreon tiers, so the Amasser page grays out what it refused.
 */
export const dokFeaturesKey = "dok.features";
export const dokFeaturesDefault: DokFeatures = { notes: true, tags: true };

export interface Pace {
  mvPage: number;
  mvRetry: number;
  dokRetry: number;
  tco: number;
  tcoMaxBackoff: number;
  /** The most time between two heartbeats of a running sync. */
  heartbeat: number;
  /** A running status with an older heartbeat is a sync that died. */
  stale: number;
  /** The time between two DoK or TCO library reads. */
  library: number;
  /**
   * The time between two notes syncs that a scan, an alarm or a page visit
   * starts. DoK has no edit time, so each notes sync reads all the notes.
   */
  notes: number;
  /** The most MV writes of the record in one run. */
  recordPushes: number;
  /** The most list pages that one run reads beyond the new decks, for the record. */
  recordPages: number;
  /** The time between two record walks, and between two MV note steps (ms). */
  record: number;
  mvNotes: number;
  /** The most MV notes that one run reads (one call each, at the MV pace). */
  noteReads: number;
}

export const pace: Pace = {
  mvPage: 3_000,
  mvRetry: 60_000,
  dokRetry: 2_000,
  tco: 300_000,
  tcoMaxBackoff: 8,
  heartbeat: 20_000,
  stale: 120_000,
  library: 7 * 24 * 3_600_000,
  notes: 3_600_000,
  recordPushes: 50,
  recordPages: 8,
  noteReads: 30,
  record: 3_600_000,
  mvNotes: 3_600_000,
};

export interface Deps {
  store: Store;
  mv: Mv;
  dok: Dok;
  tco: Tco;
  kfc: Kfc;
  /** Access tells whether the person granted Amasser the access of a site. */
  access: (site: "mv" | "dok" | "tco") => Promise<boolean>;
  /** MvToken reads the token of the Master Vault sign-in of the browser. */
  mvToken: () => Promise<string | null>;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  log: (text: string, fields?: LogFields) => void;
  /** Report sends the errors of a sync, if the person turned on error reports. */
  report: (errors: LogFields[]) => Promise<void>;
  /** Notify tells the Amasser page about a new status. */
  notify: (s: Status) => void;
  /** The one MV pace, shared with the scan queue: the record and note calls take their turn at it. */
  pacer: MvPacer;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const finished = (t: Transfer): boolean => !/pend|cancel|den|reject|expir/.test(t.status);

const later = (a: string, b: string): boolean => {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isNaN(ta) || Number.isNaN(tb) ? a > b : ta > tb;
};

/** KfcTag returns the keyforge.cards form of a DoK tag name, or "" if it has none. */
export const kfcTag = (name: string): string =>
  name
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .join("-")
    .replace(/[^\p{L}\p{N}_-]/gu, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);

interface NoteBase {
  note: string;
  tags: string[];
}

/** DecksFor returns the Master Vault decks that a target account gets, and the ones that left. */
export const decksFor = async (
  store: Store,
  settings: Settings,
  a: { site: Site; id: string },
): Promise<{ want: string[]; gone: string[] }> => {
  const ids = [...(await store.accounts("mv")).map((m) => m.id), legacy];
  const want = new Set<string>();
  const gone = new Set<string>();
  for (const id of sources(settings, accountKey(a), ids)) {
    for (const d of await store.mvDecks(id)) {
      want.add(d);
    }
    for (const d of await store.gone(id)) {
      gone.add(d);
    }
  }
  for (const d of want) {
    gone.delete(d);
  }
  return { want: [...want], gone: [...gone] };
};

/**
 * Engine runs one sync at a time. A sync reads the Master Vault decks of
 * each account, then copies them to each target account. A failed account
 * does not stop the others: an account that answers 401 or 403 is marked as
 * signed out, and the next accounts go on.
 */
export class Engine {
  private running: Promise<void> | null = null;
  private ctrl: AbortController | null = null;
  /** The reason of a sync to run when the current one ends. */
  private queued: SyncReason | null = null;
  /** The account of the queued sync, or "" for all of them. */
  private queuedOnly = "";
  private errors: (LogFields & { text: string })[] = [];
  /** The start time of the running sync, which tags its log lines. */
  private run = 0;
  /** The accolade counts of the Master Vault pages that the running sync read. */
  private accolades = new Map<string, number>();
  /** The casual record of the decks that the running sync read, and the account that listed them. */
  private casual = new Map<string, ScoreSource>();
  /** The MV accounts that listed each deck in this run (a deck of two accounts has no sure owner). */
  private listed = new Map<string, Set<string>>();
  /** Whether a list page of the running sync had a casual field. */
  private casualSeen = false;
  /** The list pages that the running sync read, by account ("id:page"), and each list's last page. */
  private readPages = new Set<string>();
  private lastPage = new Map<string, number>();
  /** The sites without access that this sync already warned about. */
  private noAccess = new Set<Site>();
  /** The decks that the running sync added, by site. */
  private added: Partial<Record<Site, number>> = {};
  /** The target accounts that the running sync went through. */
  private checked = 0;
  /** Whether the running sync met a sign-out, a missing access, a warning, a removal or a notes write. */
  private problems = false;
  /** The decks that the running sync sent to keyforge.cards and that its done map lacked. */
  private sent = 0;
  /** Whether the keyforge.cards account had no done map before the running sync. */
  private firstKfc = false;
  /** Whether the running sync clears the done map of a keyforge.cards account. */
  private resyncKfc = false;
  private connects = 0;

  private readonly d: Deps;
  private readonly p: Pace;

  constructor(d: Deps, p: Pace = pace) {
    this.d = d;
    this.p = p;
  }

  busy(): boolean {
    return this.running !== null;
  }

  /**
   * Start starts a sync. It returns false if a sync already runs. With an
   * account key ("tco:123"), it resyncs that account only: a Master Vault
   * account reads all its pages again, a DoK or TCO account reads its
   * library again, and keyforge.cards gets every deck again.
   */
  start(reason: SyncReason, only = ""): boolean {
    if (this.running !== null) {
      return false;
    }
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    this.running = this.sync(ctrl.signal, reason, only).finally(() => {
      this.running = null;
      this.ctrl = null;
      const next = this.queued;
      const nextOnly = this.queuedOnly;
      this.queued = null;
      this.queuedOnly = "";
      if (next !== null) {
        this.start(next, nextOnly);
      }
    });
    return true;
  }

  /**
   * Again starts a sync now, or after the current one ends. A sign-in
   * during a sync uses it: the running sync read the accounts at its start.
   */
  again(reason: SyncReason): void {
    if (!this.start(reason)) {
      this.queued = reason;
    }
  }

  /** Wait returns when the current sync ends. */
  wait(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** CurrentRun returns the start time of the running sync, or 0. */
  currentRun(): number {
    return this.running === null ? 0 : this.run;
  }

  /** Say logs one line of the running sync. */
  private say(text: string, fields: LogFields = {}): void {
    if (fields.level === "warn" || fields.level === "error") {
      this.problems = true;
    }
    this.d.log(text, { ...fields, run: this.run });
  }

  /**
   * Reach tells whether the sync can use a site: keyforge.cards always, an
   * optional site only with its access. A site without access gets one
   * warning in each sync.
   */
  private async reach(site: Site): Promise<boolean> {
    if (site === "kfc" || (await this.d.access(site))) {
      return true;
    }
    if (!this.noAccess.has(site)) {
      this.noAccess.add(site);
      this.say(`No access to ${siteNames[site]}: allow it on the Amasser page.`, {
        site,
        step: "access",
        level: "warn",
      });
    }
    return false;
  }

  /** Fail keeps an error of the running sync for the log and the status. */
  private fail(text: string, fields: LogFields = {}): void {
    this.errors.push({ ...fields, run: this.run, text });
  }

  private count(site: Site, n: number): void {
    this.added[site] = (this.added[site] ?? 0) + n;
  }

  cancel(): void {
    this.queued = null;
    this.queuedOnly = "";
    this.ctrl?.abort(new Error("Cancelled"));
  }

  private async progress(stage: string): Promise<void> {
    let decks = 0;
    for (const a of await this.d.store.accounts("mv")) {
      decks += (await this.d.store.mvDecks(a.id)).length;
    }
    decks += (await this.d.store.mvDecks(legacy)).length;
    this.d.notify(await this.d.store.setStatus({ stage, decks, heartbeat: this.d.now() }));
  }

  /** Wait sleeps ms, with a heartbeat that also keeps the service worker alive. */
  private async pause(ms: number, signal: AbortSignal, stage: string): Promise<void> {
    for (let left = ms; left > 0; left -= this.p.heartbeat) {
      await this.d.sleep(Math.min(left, this.p.heartbeat), signal);
      await this.progress(stage);
    }
  }

  /**
   * Due tells whether a step that has a period runs now: always for the person's own sync (the
   * button, a settings change, a sign-in), else once in each period.
   */
  private async due(key: string, period: number, reason: SyncReason): Promise<boolean> {
    if (reason === "button" || reason === "settings" || reason === "signin") {
      return true;
    }
    const last = await this.d.store.meta<number>(key);
    return last === undefined || this.d.now() - last >= period;
  }

  /**
   * NotesDue reports whether this sync copies the notes: always for the Sync
   * button and a settings change, else once in each notes period.
   */

  private async notesDue(reason: SyncReason): Promise<boolean> {
    if (reason === "button" || reason === "settings") {
      return true;
    }
    const last = await this.d.store.meta<number>(notesKey);
    return last === undefined || this.d.now() - last >= this.p.notes;
  }

  private async sync(signal: AbortSignal, reason: SyncReason, only: string): Promise<void> {
    const { store, now } = this.d;
    this.errors = [];
    this.added = {};
    this.checked = 0;
    this.problems = false;
    this.sent = 0;
    this.firstKfc = false;
    this.resyncKfc = false;
    this.accolades = new Map();
    this.casual = new Map();
    this.listed = new Map();
    this.casualSeen = false;
    this.readPages = new Set();
    this.lastPage = new Map();
    this.noAccess = new Set();
    this.run = now();
    this.say(`sync start: ${reason}${only === "" ? "" : ` (${only})`}`, { step: "start" });
    this.d.notify(
      await store.setStatus({
        state: "running",
        stage: "Starting",
        started: now(),
        heartbeat: now(),
        error: "",
        account: "",
      }),
    );
    try {
      await this.consumeConnect(signal);
      await this.settingsSync(signal);
      const settings = await store.settings();
      const on = targets.filter((t) => settings.targets[t]).map((t) => siteNames[t]);
      const notes = [
        ...(settings.notes.sync ? ["notes"] : []),
        ...(settings.notes.tags ? ["tags"] : []),
      ];
      this.say(
        `Settings: copy to ${on.length === 0 ? "nothing" : on.join(", ")}` +
          `${notes.length === 0 ? "" : `; ${notes.join(" and ")} between ${siteNames.dok} and ${siteNames.kfc}`}`,
        { step: "settings" },
      );
      if (on.length === 0 && notes.length === 0) {
        this.say("Nothing to sync: turn on a site under Copy Master Vault decks to.", {
          step: "settings",
          level: "warn",
        });
      }
      if (await this.d.access("mv")) {
        await this.currentMv(signal);
      }
      if (only !== "") {
        await this.resync(only, settings, signal);
        return;
      }
      for (const a of await store.accounts("mv")) {
        if (a.signedOut) {
          this.problems = true;
        }
        if (await this.reach("mv")) {
          await this.each(a, signal, () => this.mvAccount(a, signal));
        }
      }
      if (
        (await store.accounts("mv")).length === 0 &&
        (await store.mvDecks(legacy)).length === 0 &&
        (await this.reach("mv"))
      ) {
        this.say("No Master Vault account: sign in to Master Vault and sync again.", {
          site: "mv",
          step: "decks",
          level: "warn",
        });
      }
      for (const t of targets) {
        if (t === "kfc" && !settings.targets.kfc) {
          // An account that signed in after the start has no part in this run, and
          // the settings may have changed since: read them again.
          const fresh = (await store.accounts("kfc")).filter((x) => x.seen <= this.run);
          if (fresh.length > 0 && !(await store.settings()).targets.kfc) {
            this.say(kfcOff, { site: "kfc", step: "mine", level: "warn" });
          }
        }
        if (!settings.targets[t] || !(await this.reach(t))) {
          continue;
        }
        for (const a of await store.accounts(t)) {
          if (settings.off.includes(accountKey(a))) {
            continue;
          }
          if (a.signedOut) {
            this.problems = true;
          } else {
            this.checked++;
          }
          await this.each(a, signal, () => this.target(t, a, settings, signal));
        }
      }
      // The record walk and the MV note step are slow and use MV a lot: a scan never starts
      // them, and otherwise each runs at most once in its period unless the person asked.
      // A step that was skipped (no kf.c account, no MV access...) did not run, so it keeps no
      // period: connecting or granting access later makes it run at the next sync.
      if (only === "" && reason !== "scan") {
        if (await this.due(recordLastKey, this.p.record, reason)) {
          if (await this.recordSync(settings, signal)) {
            await store.setMeta(recordLastKey, now());
          }
        }
        if (await this.due(mvNotesLastKey, this.p.mvNotes, reason)) {
          if (await this.mvNotesSync(settings, signal)) {
            await store.setMeta(mvNotesLastKey, now());
          }
        }
      }
      if (
        (settings.notes.sync || settings.notes.tags) &&
        (await this.notesDue(reason)) &&
        (await this.reach("dok"))
      ) {
        await this.notesSync(settings, signal);
        await store.setMeta(notesKey, now());
      }
    } catch (e) {
      // A cancel is the person's own choice, so it is not an error in the log.
      if (!signal.aborted) {
        this.fail(message(e), errorFields(e));
      }
    } finally {
      await store.addLog(now(), this.errors);
      if (this.errors.length > 0 && (await store.settings()).reports) {
        await this.d.report(this.errors).catch(() => {});
      }
      const error = [
        ...(signal.aborted ? ["Cancelled"] : []),
        ...this.errors.map((e) => redact(e.text)),
      ].join("; ");
      const added = Object.entries(this.added)
        .filter(([, n]) => n > 0)
        .map(([site, n]) => `${siteNames[site as Site]} +${n}`);
      const nothing =
        added.length === 0 &&
        this.sent === 0 &&
        !this.problems &&
        this.errors.length === 0 &&
        !signal.aborted &&
        this.checked > 0;
      const summary = [
        `in ${Math.round((now() - this.run) / 1000)} s`,
        ...(added.length === 0 ? [] : [`added ${added.join(", ")}`]),
        ...(this.sent === 0
          ? []
          : [
              this.resyncKfc
                ? `resync: sent ${this.sent} decks to ${siteNames.kfc}`
                : this.firstKfc
                  ? `first sync: sent ${this.sent} decks to ${siteNames.kfc}`
                  : `sent ${this.sent} to ${siteNames.kfc}`,
            ]),
        ...(nothing ? ["everything is already synced"] : []),
        ...(this.errors.length === 0 ? [] : [`${this.errors.length} errors`]),
        ...(signal.aborted ? ["cancelled"] : []),
      ].join("; ");
      this.say(`sync end ${summary}`, {
        step: "end",
        level: this.errors.length > 0 ? "error" : signal.aborted ? "warn" : "info",
      });
      await this.progress("");
      this.d.notify(await store.setStatus({ state: "idle", finished: now(), error, account: "" }));
    }
  }

  /**
   * Resync syncs one account from the start. The person asked for it, so it
   * runs even when the account or its site is turned off.
   */
  private async resync(key: string, settings: Settings, signal: AbortSignal): Promise<void> {
    const { store } = this.d;
    const a = (await store.accounts()).find((x) => accountKey(x) === key);
    if (a === undefined) {
      return;
    }
    if (!(await this.reach(a.site))) {
      return;
    }
    if (a.site === "mv") {
      await this.each(a, signal, () => this.fullWalk(a, signal));
      return;
    }
    if (a.site === "kfc") {
      this.resyncKfc = true;
      await store.unmarkDone("kfc", a.id, Object.keys(await store.done("kfc", a.id)));
    } else {
      await store.removeMeta(libraryKey(a.site, a));
    }
    const t = a.site;
    await this.each(a, signal, () => this.target(t, a, settings, signal));
  }

  /** Each runs the sync of one account and keeps its error. */
  private async each(a: Account, signal: AbortSignal, f: () => Promise<void>): Promise<void> {
    if (a.signedOut) {
      return;
    }
    this.d.notify(await this.d.store.setStatus({ account: accountKey(a) }));
    const who = { site: a.site, account: a.username };
    this.say(`${siteNames[a.site]} ${a.username}: start`, { ...who, step: "start" });
    try {
      await f();
    } catch (e) {
      if (signal.aborted) {
        throw e;
      }
      if (e instanceof AuthError) {
        await this.d.store.signOut(a.site, a.id, a.token);
        this.fail(`${siteNames[a.site]} ${a.username}: sign in again`, {
          ...who,
          ...errorFields(e),
        });
        return;
      }
      this.fail(`${siteNames[a.site]} ${a.username}: ${message(e)}`, {
        ...who,
        ...errorFields(e),
      });
    }
  }

  /** CurrentMv adds the Master Vault account of the browser sign-in. */
  private async currentMv(signal: AbortSignal): Promise<void> {
    const token = await this.d.mvToken();
    if (token === null) {
      return;
    }
    try {
      const u = await this.d.mv.whoami(token, signal);
      await this.d.store.putAccount({
        site: "mv",
        id: u.id,
        username: u.username,
        token,
        signedOut: false,
        seen: this.d.now(),
      });
      await this.d.store.adoptLegacy("mv", u.id);
    } catch (e) {
      if (!(e instanceof AuthError)) {
        throw e;
      }
    }
  }

  private async mvPage(a: Account, page: number, signal: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.d.mv.decksPage(a.token, a.id, page, signal);
        this.readPages.add(`${a.id}:${page}`);
        // The last page comes from the count of the list, or from a short or an empty page.
        if (r.count > 0) {
          this.lastPage.set(a.id, Math.max(1, Math.ceil(r.count / mvPageSize)));
        } else if (r.ids.length === 0 && page > 1) {
          this.lastPage.set(a.id, page - 1);
        } else if (r.ids.length < mvPageSize) {
          this.lastPage.set(a.id, page);
        }
        this.casualSeen ||= r.casualSeen;
        for (const id of r.ids) {
          const owners = this.listed.get(id) ?? new Set<string>();
          owners.add(a.id);
          this.listed.set(id, owners);
        }
        for (const [id, score] of r.casual) {
          // Keyed by account and deck: two accounts never overwrite each other's numbers.
          this.casual.set(`${a.id}\n${id}`, {
            deckId: id,
            score,
            account: { id: a.id, token: a.token },
          });
        }
        return r;
      } catch (e) {
        if (e instanceof HttpError && e.status === 429 && attempt < 3) {
          // The whole extension slows down (the scan queue too), and the retry takes its turn.
          this.d.pacer.slow(e.retryAfterMs);
          await this.pause(this.p.mvRetry, signal, "Master Vault: waiting for the rate limit");
          await this.d.pacer.turn(signal);
          continue;
        }
        throw e;
      }
    }
  }

  /**
   * MvAccount reads the decks of an account, newest first. It stops at the
   * first page with no new deck, or reads all pages for a new account.
   */
  private async mvAccount(a: Account, signal: AbortSignal): Promise<void> {
    const { store } = this.d;
    const known = new Set(await store.mvDecks(a.id));
    const first = known.size === 0;
    for (let page = 1; ; page++) {
      const { ids, accolades } = await this.mvPage(a, page, signal);
      this.keepAccolades(accolades);
      const fresh = ids.filter((id) => !known.has(id));
      await store.addMvDecks(a.id, fresh);
      for (const id of fresh) {
        known.add(id);
      }
      await this.progress(`${siteNames.mv} ${a.username}: page ${page}`);
      this.say(`${siteNames.mv} ${a.username}: page ${page}, ${fresh.length} new decks`, {
        site: "mv",
        account: a.username,
        step: "decks",
      });
      if (ids.length < mvPageSize || (!first && fresh.length === 0)) {
        break;
      }
      await this.d.sleep(this.p.mvPage, signal);
    }
    await this.transfers(a, signal);
  }

  /** FullWalk reads all the decks of an account, and records the ones that left. */
  private async fullWalk(a: Account, signal: AbortSignal): Promise<void> {
    const ids: string[] = [];
    for (let page = 1; ; page++) {
      const r = await this.mvPage(a, page, signal);
      ids.push(...r.ids);
      this.keepAccolades(r.accolades);
      await this.progress(`${siteNames.mv} ${a.username}: check page ${page}`);
      if (r.ids.length < mvPageSize) {
        break;
      }
      await this.d.sleep(this.p.mvPage, signal);
    }
    await this.d.store.setMvDecks(a.id, ids);
  }

  /**
   * Transfers reads the newest deck transfers. A finished transfer from the
   * account records the deck as gone. A transfer without a deck ID, or a
   * full page of new transfers, starts a full walk of the decks instead.
   */
  private async transfers(a: Account, signal: AbortSignal): Promise<void> {
    const { store } = this.d;
    const key = `transfer.${a.id}`;
    const last = await store.meta<string>(key);
    const list = await this.d.mv.transfers(a.token, 1, signal);
    const newest = list.reduce((m, t) => (later(t.date, m) ? t.date : m), "");
    if (last === undefined) {
      await store.setMeta(key, newest);
      return;
    }
    const fresh = list.filter((t) => later(t.date, last) && finished(t));
    if (fresh.length === 0) {
      return;
    }
    const out = fresh.filter((t) => t.from === a.username);
    const inc = fresh.filter((t) => t.to === a.username && t.deckId !== "");
    await store.addMvDecks(
      a.id,
      inc.map((t) => t.deckId),
    );
    if (out.some((t) => t.deckId === "") || list.length >= 25) {
      await this.fullWalk(a, signal);
    } else if (out.length > 0) {
      await store.addGone(
        a.id,
        out.map((t) => t.deckId),
      );
    }
    await store.setMeta(key, newest);
  }

  private async target(
    t: Target,
    a: Account,
    settings: Settings,
    signal: AbortSignal,
  ): Promise<void> {
    const { want, gone } = await decksFor(this.d.store, settings, a);
    switch (t) {
      case "dok":
        return this.dokAccount(a, want, settings.remove.dok ? gone : [], signal);
      case "tco":
        return this.tcoAccount(a, want, settings.remove.tco ? gone : [], signal);
      case "kfc":
        return this.kfcAccount(a, want, settings.remove.kfc ? gone : [], signal);
    }
  }

  private async libraryDue(t: Target, a: Account): Promise<boolean> {
    const at = await this.d.store.meta<number>(libraryKey(t, a));
    return at === undefined || this.d.now() - at > this.p.library;
  }

  private async dokLibrary(a: Account, signal: AbortSignal): Promise<void> {
    const { store, dok } = this.d;
    await this.progress(`${siteNames.dok} ${a.username}: reading the library`);
    const lib = await dok.library(a.token, a.username, signal);
    this.say(`${siteNames.dok} ${a.username}: the library has ${lib.length} decks`, {
      site: "dok",
      account: a.username,
      step: "library",
    });
    await store.markDone("dok", a.id, Object.fromEntries(lib.map((d) => [d.keyforgeId, "ok"])));
    await store.addSiteIds("dok", a.id, Object.fromEntries(lib.map((d) => [d.keyforgeId, d.id])));
    await store.setMeta(libraryKey("dok", a), this.d.now());
  }

  private async dokAccount(
    a: Account,
    want: string[],
    gone: string[],
    signal: AbortSignal,
  ): Promise<void> {
    const { store, dok } = this.d;
    await dok.whoami(a.token, signal);
    await store.adoptLegacy("dok", a.id);
    if (await this.libraryDue("dok", a)) {
      await this.dokLibrary(a, signal);
    }
    const done = await store.done("dok", a.id);
    const todo = want.filter((id) => done[id] === undefined);
    const dokWho = { site: "dok" as const, account: a.username, step: "import" };
    this.say(
      `${siteNames.dok} ${a.username}: ${want.length} decks wanted, ${todo.length} to import`,
      dokWho,
    );
    for (const [i, id] of todo.entries()) {
      let r = await dok.import(a.token, id, signal);
      for (let attempt = 1; r === "retry" && attempt <= 5; attempt++) {
        await this.d.sleep(this.p.dokRetry * attempt, signal);
        r = await dok.import(a.token, id, signal);
      }
      if (r === "retry") {
        this.fail(`${siteNames.dok} ${a.username}: rate limit, ${todo.length - i} decks left`, {
          ...dokWho,
          deck: id,
          kind: "rate-limit",
        });
        break;
      }
      if (r === "ok") {
        this.count("dok", 1);
      } else {
        this.say(`${siteNames.dok} ${a.username}: ${id}: ${r}`, {
          ...dokWho,
          deck: id,
          level: "warn",
          kind: "import",
        });
      }
      await store.markDone("dok", a.id, { [id]: r });
      await this.progress(`${siteNames.dok} ${a.username}: ${i + 1}/${todo.length}`);
    }
    const remove = gone.filter((id) => done[id] === "ok");
    if (remove.length === 0) {
      return;
    }
    this.problems = true;
    let ids = await store.siteIds("dok", a.id);
    if (remove.some((id) => ids[id] === undefined)) {
      await this.dokLibrary(a, signal);
      ids = await store.siteIds("dok", a.id);
    }
    for (const id of remove) {
      const dokId = ids[id];
      if (dokId !== undefined) {
        await dok.unown(a.token, dokId, signal);
      }
      await store.unmarkDone("dok", a.id, [id]);
    }
  }

  private async tcoAccount(
    a: Account,
    want: string[],
    gone: string[],
    signal: AbortSignal,
  ): Promise<void> {
    const { store, tco } = this.d;
    // An access token lasts 5 minutes and the imports wait 5 minutes each, so
    // get a new token when the one in hand is old or TCO refuses it.
    let token = "";
    let at = 0;
    const fresh = async (): Promise<string> => {
      if (token === "" || this.d.now() - at > tcoTokenAge) {
        token = (await tco.access(a.token, signal)).token;
        at = this.d.now();
      }
      return token;
    };
    const retry = async <T>(f: (t: string) => Promise<T>): Promise<T> => {
      try {
        return await f(await fresh());
      } catch (e) {
        if (!(e instanceof AuthError)) {
          throw e;
        }
        token = "";
        return f(await fresh());
      }
    };
    await fresh();
    await store.adoptLegacy("tco", a.id);
    if (await this.libraryDue("tco", a)) {
      await this.progress(`${siteNames.tco} ${a.username}: reading the library`);
      const { decks: lib, total } = await retry((t) => tco.library(t, signal));
      this.say(
        `${siteNames.tco} ${a.username}: the library has ${Object.keys(lib).length} decks` +
          ` (TCO counts ${total})`,
        { site: "tco", account: a.username, step: "library" },
      );
      await store.markDone(
        "tco",
        a.id,
        Object.fromEntries(Object.keys(lib).map((id) => [id, "ok"])),
      );
      await store.addSiteIds("tco", a.id, lib);
      await store.setMeta(libraryKey("tco", a), this.d.now());
    }
    const done = await store.done("tco", a.id);
    const todo = want.filter((id) => done[id] === undefined);
    const tcoWho = { site: "tco" as const, account: a.username, step: "import" };
    this.say(
      `${siteNames.tco} ${a.username}: ${want.length} decks wanted, ${todo.length} to import`,
      tcoWho,
    );
    const backoffKey = `tco.backoff.${a.id}`;
    for (const [i, id] of todo.entries()) {
      const r = await retry((t) => tco.import(t, id, signal));
      const fine = r.result === "ok" || r.result === "exists";
      if (r.result === "ok") {
        this.count("tco", 1);
      }
      this.say(
        `${siteNames.tco} ${a.username}: ${i + 1}/${todo.length} ${id}: ${r.result}` +
          (r.message === "" ? "" : ` (${r.message})`),
        {
          ...tcoWho,
          deck: id,
          ...(fine
            ? {}
            : { level: "warn", kind: r.result === "rate limit" ? "rate-limit" : "import" }),
        },
      );
      let backoff = (await store.meta<number>(backoffKey)) ?? 1;
      if (r.result === "rate limit") {
        backoff = Math.min(backoff * 2, this.p.tcoMaxBackoff);
      } else {
        backoff = 1;
        if (r.result !== "unknown") {
          await store.markDone("tco", a.id, { [id]: r.result === "exists" ? "ok" : r.result });
        }
        if (r.id !== "") {
          await store.addSiteIds("tco", a.id, { [id]: r.id });
        }
      }
      await store.setMeta(backoffKey, backoff);
      const stage = `${siteNames.tco} ${a.username}: ${i + 1}/${todo.length}`;
      await this.progress(stage);
      if (i < todo.length - 1) {
        await this.pause(this.p.tco * backoff, signal, stage);
      }
    }
    const ids = await store.siteIds("tco", a.id);
    for (const id of gone.filter((g) => done[g] === "ok")) {
      this.problems = true;
      const tcoId = ids[id];
      if (tcoId !== undefined && tcoId !== "") {
        await retry((t) => tco.remove(t, tcoId, signal));
      }
      await store.unmarkDone("tco", a.id, [id]);
    }
  }

  private async kfcAccount(
    a: Account,
    want: string[],
    gone: string[],
    signal: AbortSignal,
  ): Promise<void> {
    const { store, kfc } = this.d;
    const done = await store.done("kfc", a.id);
    const todo = want.filter((id) => done[id] === undefined);
    this.firstKfc = !this.resyncKfc && Object.keys(done).length === 0;
    this.say(`${siteNames.kfc} ${a.username}: ${want.length} decks wanted, ${todo.length} to add`, {
      site: "kfc",
      account: a.username,
      step: "mine",
    });
    for (let i = 0; i < todo.length; i += 500) {
      const batch = todo.slice(i, i + 500);
      await kfc.mine(a.token, batch, signal);
      this.sent += batch.length;
      await store.markDone("kfc", a.id, Object.fromEntries(batch.map((id) => [id, "ok"])));
      await this.progress(
        `${siteNames.kfc} ${a.username}: ${Math.min(i + 500, todo.length)}/${todo.length}`,
      );
    }
    const remove = gone.filter((id) => done[id] === "ok");
    for (let i = 0; i < remove.length; i += 500) {
      this.problems = true;
      const batch = remove.slice(i, i + 500);
      await kfc.unmine(a.token, batch, signal);
      await store.unmarkDone("kfc", a.id, batch);
    }
    await this.accoladeHints(a, want, signal);
  }

  private keepAccolades(counts: Map<string, number>): void {
    for (const [id, n] of counts) {
      this.accolades.set(id, n);
    }
  }

  /**
   * AccoladeHints sends keyforge.cards the accolade counts of the wanted
   * decks that rose since the last send. The site checks each deck itself.
   */
  private async accoladeHints(a: Account, want: string[], signal: AbortSignal): Promise<void> {
    const { store, kfc } = this.d;
    const key = accoladesKey(a);
    const sent = (await store.meta<Record<string, number>>(key)) ?? {};
    const hints = want
      .map((id) => ({ id, accolades: this.accolades.get(id) ?? 0 }))
      .filter((h) => h.accolades > (sent[h.id] ?? 0));
    if (hints.length === 0) {
      return;
    }
    let queued = 0;
    for (let i = 0; i < hints.length; i += 100) {
      const batch = hints.slice(i, i + 100);
      queued += await kfc.accolades(a.token, batch, signal);
      for (const h of batch) {
        sent[h.id] = h.accolades;
      }
      await store.setMeta(key, sent);
    }
    this.say(
      `${siteNames.kfc} ${a.username}: ${hints.length} accolade hints, ${queued} refreshes queued`,
      {
        site: "kfc",
        account: a.username,
        step: "accolades",
      },
    );
  }

  private marker(): Promise<ConnectMarker | undefined> {
    return this.d.store.meta<ConnectMarker>(connectKey);
  }

  /** ConnectPending tells whether a keyforge.cards connect still waits to run. */
  async connectPending(): Promise<boolean> {
    return (await this.marker()) !== undefined;
  }

  /**
   * KeepConnect returns settings from the page with the keyforge.cards copy
   * on while a connect of a new account waits and no settings were ever
   * saved: a page that opened before the connect sends the old "off". The
   * time stays 0, so the settings that the account kept still win.
   */
  async keepConnect(s: Settings): Promise<Settings> {
    const m = await this.marker();
    if (
      m === undefined ||
      m.known ||
      m.noSync === true ||
      (await this.d.store.settings()).updatedAt !== 0
    ) {
      return s;
    }
    return { ...s, targets: { ...s.targets, kfc: true }, updatedAt: 0 };
  }

  /**
   * ConnectKfc records a keyforge.cards connect, the latest one, and asks for
   * a sync, which is the only code that runs it: a sync reads the settings
   * once at its start, so a connect that comes during a sync waits for the
   * next one. The marker is in the storage, so a stopped worker finds it.
   */
  async connectKfc(known: boolean, account: string): Promise<void> {
    // A second click on the same account sees an account that exists: the
    // first click knew better. A click on another account replaces the marker.
    const old = await this.marker();
    await this.d.store.setMeta(connectKey, {
      known: old?.account === account ? old.known : known,
      account,
      // Each click has its own id: a running sync that clears the marker of an
      // older click must not clear this one.
      id: `${this.d.now()}-${++this.connects}`,
    });
    // A sync that has no marker left to run is a normal sync.
    this.again("signin");
  }

  /**
   * RemoveKfc is for a removed keyforge.cards account: it ends the pending
   * connect, and aborts the running sync only if that sync may run it.
   */
  async removeKfc(): Promise<void> {
    if (await this.connectPending()) {
      this.ctrl?.abort(new Error("Cancelled"));
    }
    await this.dropConnect(true);
  }

  /** AfterRestart asks for the sync that a connect still needs, unless a cancel ended it. */
  async afterRestart(): Promise<void> {
    const m = await this.marker();
    if (m !== undefined && m.noSync !== true) {
      this.again("signin");
    }
  }

  /**
   * ConsumeConnect runs the connect of the marker at the start of a sync,
   * with the signal of the sync, and clears the marker whatever the result:
   * a failed connect forces nothing later. A cancel keeps the marker.
   */
  private async consumeConnect(signal: AbortSignal): Promise<void> {
    const m = await this.marker();
    if (m === undefined) {
      return;
    }
    try {
      await this.connectedKfc(m.known, signal);
    } catch (e) {
      if (signal.aborted) {
        throw e;
      }
      this.say("keyforge.cards connect failed", { site: "kfc", step: "settings", level: "warn" });
    }
    if ((await this.marker())?.id === m.id) {
      await this.d.store.removeMeta(connectKey);
    }
  }

  /**
   * DropConnect is for a cancel (full false), after which the connect still
   * runs at the next sync but no sync starts for it after a restart, and for
   * a reset or a removed account (full true), which end the connect.
   */
  async dropConnect(full: boolean): Promise<void> {
    if (full) {
      await this.d.store.removeMeta(connectKey);
      return;
    }
    const m = await this.marker();
    if (m !== undefined) {
      await this.d.store.setMeta(connectKey, { ...m, noSync: true });
    }
  }

  /**
   * ConnectedKfc runs after a keyforge.cards sign-in. Settings kept on the
   * account win. A new account of a person who never saved settings gets the
   * copy turned on: the stored "off" is then the old default, not a choice.
   */
  async connectedKfc(known: boolean, signal?: AbortSignal): Promise<void> {
    const read = await this.settingsSync(signal, false);
    // Turn the copy on only after a read of the account: a failed read says
    // nothing about the settings that another browser kept there.
    signal?.throwIfAborted();
    if (read === null || (read.remote !== null && read.remote.updatedAt !== 0)) {
      return;
    }
    const local = await this.d.store.settings();
    if (known || local.updatedAt !== 0 || local.targets.kfc) {
      return;
    }
    if (!(await this.d.store.accounts("kfc")).some((x) => !x.signedOut)) {
      return;
    }
    signal?.throwIfAborted();
    await this.d.store.setSettings({
      ...local,
      targets: { ...local.targets, kfc: true },
      updatedAt: this.d.now(),
    });
    signal?.throwIfAborted();
    await this.settingsSync(signal, false);
  }

  /**
   * SettingsSync keeps the settings the same in the extension and on the
   * keyforge.cards account: the later change wins. It returns the settings
   * that the account kept (null for none), or null if it did not read them.
   * Only a sync (with a signal) adds a sign-out to the errors of its run.
   */
  async settingsSync(
    signal?: AbortSignal,
    report = signal !== undefined,
  ): Promise<{ remote: Settings | null } | null> {
    const { store, kfc } = this.d;
    const a = (await store.accounts("kfc")).find((x) => !x.signedOut);
    if (a === undefined) {
      return null;
    }
    try {
      const local = await store.settings();
      const remote = await kfc.settings(a.token, signal);
      if (remote !== null && remote.updatedAt > local.updatedAt) {
        await store.setSettings(remote);
      } else if (remote === null || local.updatedAt > remote.updatedAt) {
        await kfc.setSettings(a.token, local, signal);
      }
      return { remote };
    } catch (e) {
      if (e instanceof AuthError) {
        await store.signOut("kfc", a.id, a.token);
        if (report) {
          this.fail(`${siteNames.kfc} ${a.username}: sign in again`, {
            site: "kfc",
            account: a.username,
            step: "settings",
            ...errorFields(e),
          });
        }
        return null;
      }
      throw e;
    }
  }

  /**
   * NotesSync copies the notes, the tags, or both between the first DoK
   * account and the keyforge.cards account, for the decks on both sites. DoK
   * tags need a DoK Patreon tier: without it, the tags stay as they are.
   */
  /**
   * RefusedNotDead tells a refusal of one DoK route from a dead token: a
   * token that still names its user is fine. A dead one signs the account
   * out and throws.
   */
  private async refusedNotDead(a: Account, signal: AbortSignal): Promise<void> {
    try {
      await this.d.dok.whoami(a.token, signal);
    } catch (e) {
      if (e instanceof AuthError) {
        await this.d.store.signOut("dok", a.id, a.token);
        this.fail(`${siteNames.dok} ${a.username}: sign in again`, {
          site: "dok",
          account: a.username,
          ...errorFields(e),
        });
      }
      throw e;
    }
  }

  /**
   * RecordSync sends the casual record of the decks that this run read from the MV list to
   * kf.c, and writes to MV what kf.c says. The list pages the run read give the decks for free;
   * a cursor reads a few more pages each run, so that a big collection is covered over runs.
   */
  private async recordSync(settings: Settings, signal: AbortSignal): Promise<boolean> {
    const { store } = this.d;
    const ka = (await store.accounts("kfc")).find((x) => !x.signedOut);
    const why = await this.recordSkip(settings, ka !== undefined);
    if (why !== "" || ka === undefined) {
      // A skipped run says so: the status must not keep an old success.
      await store.setMeta(recordKey, { ...emptyRecord(), at: this.d.now(), skipped: why });
      return false;
    }
    const mvs = (await store.accounts("mv")).filter(
      (x) => !x.signedOut && !settings.off.includes(accountKey(x)),
    );
    await this.progress("Master Vault record");
    for (const a of mvs) {
      await this.each(a, signal, () => this.recordWalk(a, signal));
    }
    // Only the decks of accounts that are still signed in (read again: a sign-out updates the
    // store, not the objects above), and not a deck that several accounts list.
    const live = new Set(
      (await store.accounts("mv"))
        .filter((x) => !x.signedOut && !settings.off.includes(accountKey(x)))
        .map((x) => x.id),
    );
    const shared = await this.sharedDecks();
    const mine = [...this.casual.values()].filter((x) => live.has(x.account.id));
    const sources = mine.filter((x) => !shared.has(x.deckId));
    const skipped = new Set(mine.filter((x) => shared.has(x.deckId)).map((x) => x.deckId)).size;
    await this.each(ka, signal, async () => {
      try {
        const st = await sendScores(
          this.recordEnv(ka.token, "record", signal),
          sources,
          !this.casualSeen && this.readPages.size > 0,
          skipped,
        );
        await store.setMeta(recordKey, st);
      } catch (e) {
        // The status must not keep showing an old good run; the log has the error of the run.
        if (!signal.aborted) {
          await store.setMeta(recordKey, {
            ...emptyRecord(),
            at: this.d.now(),
            error: "The last record sync failed: see the sync log",
          });
        }
        throw e;
      }
    });
    return true;
  }

  /**
   * SharedDecks returns the decks that more than one MV account lists, by the stored decks of
   * every account and the lists of this run. Such a deck has no sure owner for a record or a
   * note, so neither is sent or written.
   */
  private async sharedDecks(): Promise<Set<string>> {
    const owners = new Map<string, Set<string>>();
    const add = (deck: string, account: string): void => {
      const set = owners.get(deck) ?? new Set<string>();
      set.add(account);
      owners.set(deck, set);
    };
    for (const a of await this.d.store.accounts("mv")) {
      for (const id of await this.d.store.mvDecks(a.id)) {
        add(id, a.id);
      }
    }
    for (const [deck, accounts] of this.listed) {
      for (const account of accounts) {
        add(deck, account);
      }
    }
    return new Set([...owners].filter(([, set]) => set.size > 1).map(([deck]) => deck));
  }

  private recordEnv(kfcToken: string, step: string, signal: AbortSignal): RecordEnv {
    return {
      kfc: this.d.kfc,
      mv: this.d.mv,
      kfcToken,
      pace: { pushes: this.p.recordPushes },
      now: () => this.d.now(),
      turn: () => this.d.pacer.turn(signal),
      slow: (ms) => this.d.pacer.slow(ms),
      fast: () => this.d.pacer.fast(),
      say: (text, level) =>
        this.say(text, { site: "mv", step, ...(level === undefined ? {} : { level }) }),
      mvAuthFailed: async (acc) => {
        await this.d.store.signOut("mv", acc.id, acc.token);
        this.problems = true;
      },
    };
  }

  /**
   * MvNotesSync is the opt-in note sync of MV (the person turned it on at keyforge.cards). It
   * reads a bounded number of decks a run from a cursor, one MV call each at the MV pace. It
   * keeps no note text and no hash: the text lives in the call only. It runs before the DoK
   * notes step, so a note of MV reaches DoK in the same run.
   */
  private async mvNotesSync(settings: Settings, signal: AbortSignal): Promise<boolean> {
    const { store } = this.d;
    const ka = (await store.accounts("kfc")).find((x) => !x.signedOut);
    const why = await this.recordSkip(settings, ka !== undefined);
    if (why !== "" || ka === undefined) {
      await store.setMeta(mvNotesKey, { ...emptyNotes(), at: this.d.now(), skipped: why });
      return false;
    }
    const mvs = (await store.accounts("mv")).filter(
      (x) => !x.signedOut && !settings.off.includes(accountKey(x)),
    );
    const shared = await this.sharedDecks();
    await this.each(ka, signal, async () => {
      try {
        await this.mvNotesRun(ka.token, mvs, shared, signal);
      } catch (e) {
        if (!signal.aborted) {
          await store.setMeta(mvNotesKey, {
            ...emptyNotes(),
            at: this.d.now(),
            error: "The last note sync failed: see the sync log",
          });
        }
        throw e;
      }
    });
    return true;
  }

  /** MvNotesRun reads the notes of the next decks of each account and stores the status. */
  private async mvNotesRun(
    kfcToken: string,
    mvs: Account[],
    shared: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    const { store } = this.d;
    {
      const env = this.recordEnv(kfcToken, "notes", signal);
      let total: NotesStatus | null = null;
      let left = this.p.noteReads;
      const skippedIds = new Set<string>();
      for (const a of mvs) {
        if (left <= 0) {
          break;
        }
        const key = `notes.cursor.${a.id}`;
        const all = await store.mvDecks(a.id);
        const ids = all.filter((id) => !shared.has(id));
        for (const id of all) {
          if (shared.has(id)) {
            skippedIds.add(id);
          }
        }
        if (ids.length === 0) {
          continue;
        }
        const from = Math.max(0, (await store.meta<number>(key)) ?? 0) % ids.length;
        const n = Math.min(left, ids.length);
        const batch = Array.from({ length: n }, (_, i) => ({
          deckId: ids[(from + i) % ids.length]!,
          account: { id: a.id, token: a.token },
        }));
        const r = await sendNotes(env, batch);
        left -= Math.max(r.taken, 1);
        await store.setMeta(key, (from + r.taken) % ids.length);
        total = total === null ? r.status : addNotes(total, r.status);
        // A sign-out of one account does not stop the others; busy, off and old server do.
        if (r.halt) {
          break;
        }
      }
      // No deck to read (no account, no deck): still a fresh status.
      const out = (total as NotesStatus | null) ?? { ...emptyNotes(), at: this.d.now() };
      out.shared = skippedIds.size;
      await store.setMeta(mvNotesKey, out);
    }
  }

  /**
   * RecordSkip tells why the record and note steps cannot run, in plain words, or "" when they
   * can (a kf.c account, the kf.c target, the MV access and a signed-in MV account).
   */
  private async recordSkip(settings: Settings, hasKfc: boolean): Promise<string> {
    if (!hasKfc) {
      return "no keyforge.cards account is connected";
    }
    if (!settings.targets.kfc) {
      return "keyforge.cards is not a sync target";
    }
    if (!(await this.reach("mv"))) {
      return "Master Vault access is not allowed";
    }
    const mvs = (await this.d.store.accounts("mv")).filter(
      (x) => !x.signedOut && !settings.off.includes(accountKey(x)),
    );
    return mvs.length === 0 ? "no Master Vault account is signed in" : "";
  }

  /**
   * RecordWalk reads the next list pages of an account from the stored cursor. The end of the
   * list is the count of the list (a 404 or an empty page beyond it also ends it), and the
   * cursor is saved even when a page fails. A page that fails in three runs in a row is passed.
   */
  private async recordWalk(a: Account, signal: AbortSignal): Promise<void> {
    const { store } = this.d;
    const key = `record.cursor.${a.id}`;
    const failKey = `record.fail.${a.id}`;
    let page = Math.max(1, (await store.meta<number>(key)) ?? 1);
    let failed = await store.meta<{ page: number; n: number }>(failKey);
    let wrapped = false;
    let reads = 0;
    try {
      while (reads < this.p.recordPages) {
        const end = this.lastPage.get(a.id);
        if (end !== undefined && page > end) {
          if (wrapped) {
            page = 1;
            break;
          }
          wrapped = true;
          page = 1;
          continue;
        }
        if (this.readPages.has(`${a.id}:${page}`)) {
          page++;
          continue;
        }
        // The record walk takes its turn at the one MV pace (the scan queue shares it).
        await this.d.pacer.turn(signal);
        let r;
        try {
          r = await this.mvPage(a, page, signal);
          this.d.pacer.fast();
          if (failed !== undefined && failed.page === page) {
            // The page reads fine again: a later chance failure starts counting from one.
            failed = undefined;
            await store.setMeta(failKey, { page: 0, n: 0 });
          }
        } catch (e) {
          if (e instanceof HttpError && e.status === 429) {
            this.d.pacer.slow(e.retryAfterMs);
          }
          if (e instanceof HttpError && e.status === 404 && page > 1) {
            // Beyond the end of a list that got shorter.
            this.lastPage.set(a.id, page - 1);
            page = 1;
            break;
          }
          if (!signal.aborted) {
            const n = failed !== undefined && failed.page === page ? failed.n + 1 : 1;
            if (n >= recordFailTries) {
              failed = undefined;
              await store.setMeta(failKey, { page: 0, n: 0 });
              page++;
            } else {
              failed = { page, n };
              await store.setMeta(failKey, failed);
            }
          }
          throw e;
        }
        reads++;
        if (r.ids.length === 0 || r.ids.length < mvPageSize) {
          page = 1;
          break;
        }
        page++;
      }
    } finally {
      await store.setMeta(key, page);
    }
  }

  private async notesSync(settings: Settings, signal: AbortSignal): Promise<void> {
    const { store, dok, kfc } = this.d;
    const da = (await store.accounts("dok")).find((x) => !x.signedOut);
    const ka = (await store.accounts("kfc")).find((x) => !x.signedOut);
    if (da === undefined || ka === undefined) {
      const missing = [
        ...(da === undefined ? [`no signed-in ${siteNames.dok} account`] : []),
        ...(ka === undefined ? [`no connected ${siteNames.kfc} account`] : []),
      ];
      this.say(`Notes and tags skipped: ${missing.join(" and ")}.`, {
        site: da === undefined ? "dok" : "kfc",
        step: "notes",
        level: "warn",
      });
      return;
    }
    await this.progress("Notes and tags");
    // Only what this run checks is recorded: an old refusal must not get a new time.
    const features: DokFeatures = { ...dokFeaturesDefault };
    const baseKey = `notes.${da.id}.${ka.id}`;
    const base = (await store.meta<Record<string, NoteBase>>(baseKey)) ?? {};
    let dokIds = await store.siteIds("dok", da.id);
    if (Object.keys(dokIds).length === 0) {
      await this.dokLibrary(da, signal);
      dokIds = await store.siteIds("dok", da.id);
    }
    const byDok = new Map(Object.entries(dokIds).map(([kf, d]) => [d, kf]));

    let copyNotes = settings.notes.sync;
    const dokNotes = new Map<string, string>();
    if (copyNotes) {
      try {
        for (const n of await dok.notes(da.token, signal)) {
          const kf = byDok.get(n.dokId);
          if (kf !== undefined) {
            dokNotes.set(kf, n.notes);
          }
        }
        features.notes = true;
      } catch (e) {
        if (!(e instanceof AuthError)) {
          throw e;
        }
        await this.refusedNotDead(da, signal);
        features.notes = false;
        copyNotes = false;
        this.say(
          `Notes: ${siteNames.dok} refused them (HTTP ${e.status}, they may need a Patreon tier), ` +
            "so they stay as they are.",
          { ...errorFields(e), site: "dok", step: "notes", level: "warn" },
        );
      }
    }
    let tagNames: Record<string, string> | null = null;
    const dokTags = new Map<string, string[]>();
    if (settings.notes.tags)
      try {
        tagNames = await dok.tags(da.token, signal);
        features.tags = true;
        const deckTags = await dok.deckTags(da.token, signal);
        for (const [dokId, tagIds] of Object.entries(deckTags)) {
          const kf = byDok.get(dokId);
          if (kf !== undefined) {
            dokTags.set(
              kf,
              tagIds.map((t) => kfcTag(tagNames?.[t] ?? "")).filter((t) => t !== ""),
            );
          }
        }
      } catch (e) {
        if (!(e instanceof AuthError)) {
          throw e;
        }
        await this.refusedNotDead(da, signal);
        tagNames = null;
        features.tags = false;
        this.say(
          `Tags: ${siteNames.dok} refused them (HTTP ${e.status}, they need a Patreon tier), ` +
            "so they stay as they are.",
          { ...errorFields(e), site: "dok", step: "notes", level: "warn" },
        );
      }
    await store.setMeta(dokFeaturesKey, { ...features, at: this.d.now() });
    const kfcDecks = new Map((await kfc.notes(ka.token, signal)).map((d) => [d.id, d]));
    const ids = new Set([
      ...dokNotes.keys(),
      ...dokTags.keys(),
      ...kfcDecks.keys(),
      ...Object.keys(base),
    ]);
    const push: { id: string; note: string; tags: string[] }[] = [];
    let conflicts = 0;
    const tagIdByName = new Map(Object.entries(tagNames ?? {}).map(([id, n]) => [kfcTag(n), id]));
    for (const id of ids) {
      const dokId = dokIds[id];
      if (dokId === undefined) {
        continue;
      }
      const b = base[id] ?? { note: "", tags: [] };
      const dn = dokNotes.get(id) ?? "";
      const kd = kfcDecks.get(id) ?? { id, note: "", tags: [] };
      const merged = copyNotes ? mergeNote(b.note, dn, kd.note, settings.notes.winner) : kd.note;
      // A conflict with no winner leaves both notes and the base as they are.
      const settled = merged !== null;
      if (!settled) {
        conflicts++;
      }
      const note = merged ?? kd.note;
      const dt = (dokTags.get(id) ?? []).sort();
      const tags = tagNames === null ? kd.tags : mergeTags(b.tags, dt, kd.tags);
      if (copyNotes && settled && note !== dn) {
        this.problems = true;
        await dok.setNotes(da.token, dokId, note, signal);
      }
      if (tagNames !== null) {
        if (tags.join(" ") !== dt.join(" ")) {
          this.problems = true;
        }
        for (const t of tags.filter((x) => !dt.includes(x))) {
          let tagId = tagIdByName.get(t);
          if (tagId === undefined) {
            tagId = await dok.createTag(da.token, t, signal);
            tagIdByName.set(t, tagId);
          }
          await dok.tagDeck(da.token, tagId, dokId, true, signal);
        }
        for (const t of dt.filter((x) => !tags.includes(x))) {
          const tagId = tagIdByName.get(t);
          if (tagId !== undefined) {
            await dok.tagDeck(da.token, tagId, dokId, false, signal);
          }
        }
      }
      if (note !== kd.note || tags.join(" ") !== kd.tags.toSorted().join(" ")) {
        push.push({ id, note, tags });
      }
      base[id] = {
        note: copyNotes && settled ? note : b.note,
        tags: tagNames === null ? b.tags : tags,
      };
    }
    if (conflicts > 0) {
      this.say(
        `Notes: ${conflicts} decks have a changed note on both ${siteNames.dok} and ` +
          `${siteNames.kfc}. Each keeps its own note until one side changes or a winner is set.`,
        { step: "notes", level: "warn" },
      );
    }
    if (push.length > 0) {
      this.problems = true;
    }
    for (let i = 0; i < push.length; i += 200) {
      await kfc.setNotes(ka.token, push.slice(i, i + 200), signal);
    }
    await store.setMeta(baseKey, base);
  }
}
