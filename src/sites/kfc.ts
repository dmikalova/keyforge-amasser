import { AuthError, arr, call, type Fetch, HttpError, obj, sleep, str } from "../http.ts";
import { normalize } from "../settings.ts";
import { count } from "./mv.ts";
import type { Taken } from "../scan/layout.ts";
import type { Copy } from "../scan/queue.ts";
import type { Settings } from "../types.ts";

export const loginBase = "https://login.keyforge.cards";
export const decksBase = "https://decks.keyforge.cards";
export const amasserBase = "https://amasser.keyforge.cards";

/** The most tries of a keyforge.cards call that gets a 429. */
const kfcRetries = 6;

/**
 * The most tries of a call that gets a 502, 503 or 504. The server is
 * overloaded or restarting: a short wait and a new try mostly works. Only a
 * read is tried again on all three. A PUT is tried again only on 502 and 503,
 * which mean that the server did not take the change: a 504 may hide a
 * change that went through, and the try would repeat it.
 */
const kfcServerTries = 3;
/** The wait of a server try, at most, times the try: the callers have short timeouts. */
const serverWaitMs = 500;
const retryableServer = (method: string, status: number): boolean =>
  (method === "GET" && (status === 502 || status === 503 || status === 504)) ||
  (method === "PUT" && (status === 502 || status === 503));

/** The conflict rule of the record and note sync; the person sets it on decks.keyforge.cards. */
export type ConflictMode = "mv" | "kfc" | "keep";

export interface SyncSettings {
  conflictMode: ConflictMode;
  syncNotes: boolean;
}

/** What the server decided for one deck of a sync request. */
export type SyncResult = "ok" | "same" | "push" | "kept" | "unknown" | "invalid";

export interface ScoreAnswer {
  deckId: string;
  result: SyncResult;
  /** The numbers of kf.c, for push and kept. */
  wins?: number;
  losses?: number;
  /** The note of kf.c, for push and kept of a note. */
  note?: string;
}

const results: readonly string[] = ["ok", "same", "push", "kept", "unknown", "invalid"];

export interface KfcUser {
  id: string;
  name: string;
  username: string;
}

/** The note and the tags of one deck on keyforge.cards. */
export interface KfcDeck {
  id: string;
  note: string;
  tags: string[];
}

/**
 * Kfc calls keyforge.cards. The extension keeps a refresh token from
 * login.keyforge.cards, which the account page can revoke. It trades the
 * refresh token for a 15-minute access token, and calls decks.keyforge.cards
 * with the access token.
 */
/** The most history rows of a copy that kf.c keeps. */
export const copyHistory = 50;

/** The longest box ID and the highest position that kf.c tracks. */
const maxBox = 16;
const maxPos = 99_999;

const parseCopy = (c: unknown): Copy => {
  const o = obj(c);
  const hash = str(o["hash"]);
  const slot = str(o["slot"]) || null;
  const box = str(o["box"]);
  const pos = o["pos"];
  const at = slot !== null && box !== "" && typeof pos === "number" ? { box, pos } : null;
  return {
    ...(at === null ? {} : { box: at.box, pos: at.pos, tracked: slot }),
    copyId: str(o["copyId"]),
    hash: hash === "" ? null : hash,
    deckId: str(o["deckId"]) || null,
    slot,
    status: str(o["status"]) || "owned",
    clone: o["clone"] === true,
    history: arr(o["history"]).map((h) => ({
      at: typeof obj(h)["at"] === "number" ? (obj(h)["at"] as number) : 0,
      slot: str(obj(h)["slot"]) || null,
      status: str(obj(h)["status"]),
    })),
    dirty: false,
  };
};

/** One Location text to write: the deck, and the label that the slot made. */
export interface LocationItem {
  deckId: string;
  /** At most 32 characters, one line. */
  location: string;
  /** The ordinal of a clone, 1 to 50. Without it, the item is the main text of the deck. */
  clone?: number;
}

/** The key of an item in the answer of locate: the lowercase deck ID, and #n for a clone. */
export const locKey = (deckId: string, clone?: number): string =>
  `${deckId.toLowerCase()}${clone === undefined || clone === 0 ? "" : `#${clone}`}`;

/** The most bytes of the items of one request: the server takes 64 KB with the rest of the body. */
export const maxLocationBytes = 56 * 1024;

/** Batches cuts the items into requests of at most 200 items and 56 KB. */
export const locationBatches = (items: LocationItem[]): LocationItem[][] => {
  const out: LocationItem[][] = [];
  let cur: LocationItem[] = [];
  let size = 0;
  for (const it of items) {
    const n = new TextEncoder().encode(JSON.stringify(it)).length + 1;
    if (cur.length > 0 && (cur.length >= maxLocations || size + n > maxLocationBytes)) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += n;
  }
  if (cur.length > 0) {
    out.push(cur);
  }
  return out;
};

/** The answer for one deck: ok, unknown (kf.c has no such claimed deck), unsupported (no route) or error. */
export type LocateResult = "ok" | "unknown" | "invalid" | "unsupported" | "error";

/** The time of one page of the location texts (ms). */
export const locationPageMs = 10_000;

/** The most pages of one read of the location texts (500 decks each). */
export const maxLocationPages = 40;

/** The most decks that one locations request carries. */
export const maxLocations = 200;

export class Kfc {
  private access: { token: string; until: number; refresh: string } | null = null;

  private readonly f: Fetch;
  private readonly now: () => number;
  private readonly retryMs: number;
  private readonly takenMs: number;
  private readonly callMs: number;

  constructor(
    f: Fetch,
    now: () => number = Date.now,
    retryMs = 5000,
    takenMs = 3000,
    callMs = 8000,
  ) {
    this.f = f;
    this.now = now;
    this.retryMs = retryMs;
    this.takenMs = takenMs;
    this.callMs = callMs;
  }

  /** Connect checks a new refresh token and returns its user. */
  async connect(refresh: string, signal?: AbortSignal): Promise<KfcUser> {
    this.access = null;
    return (await this.trade(refresh, signal)).user;
  }

  private async trade(
    refresh: string,
    signal?: AbortSignal,
  ): Promise<{ token: string; user: KfcUser }> {
    const r = obj(
      await call(this.f, `${loginBase}/api/extension/access`, {
        method: "POST",
        headers: { accept: "application/json", authorization: `Bearer ${refresh}` },
        // A token call never sends the login cookie: login refuses a
        // cross-site request with both a token and the cookie.
        credentials: "omit",
        signal: signal ?? null,
      }),
    );
    const u = obj(r["user"]);
    const token = str(r["token"]);
    const expires = typeof r["expiresIn"] === "number" ? r["expiresIn"] : 900;
    this.access = { token, refresh, until: this.now() + (expires - 60) * 1000 };
    return {
      token,
      user: { id: str(u["id"]), name: str(u["name"]), username: str(u["username"]) },
    };
  }

  private async token(refresh: string, signal?: AbortSignal): Promise<string> {
    if (this.access !== null && this.access.refresh === refresh && this.access.until > this.now()) {
      return this.access.token;
    }
    return (await this.trade(refresh, signal)).token;
  }

  private async api(
    refresh: string,
    method: string,
    path: string,
    signal?: AbortSignal,
    body?: unknown,
    /** False: a 429 throws at once (with its Retry-After), for a caller that paces itself. */
    retry429 = true,
  ): Promise<unknown> {
    const start = this.now();
    let server = 0;
    let limited = 0;
    for (let attempt = 1; ; attempt++) {
      const token = await this.token(refresh, signal);
      try {
        return await call(this.f, `${decksBase}${path}`, {
          method,
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: body === undefined ? null : JSON.stringify(body),
          credentials: "omit",
          signal: signal ?? null,
        });
      } catch (e) {
        if (e instanceof HttpError) {
          e.tries = attempt;
          e.ms = this.now() - start;
        }
        if (
          e instanceof HttpError &&
          retryableServer(method, e.status) &&
          ++server < kfcServerTries
        ) {
          try {
            await sleep(Math.min(this.retryMs, serverWaitMs) * server, signal);
          } catch {
            // A timeout or a cancel during the wait: keep the answer of the server.
            throw e;
          }
          continue;
        }
        // decks.keyforge.cards allows 60 writes a minute after a burst of 30.
        if (!(e instanceof HttpError) || e.status !== 429 || !retry429 || ++limited >= kfcRetries) {
          throw e;
        }
        await sleep(this.retryMs * limited, signal);
      }
    }
  }

  /** Revoke ends the session of a refresh token on login.keyforge.cards. */
  async revoke(refresh: string, signal?: AbortSignal): Promise<void> {
    this.access = null;
    await call(this.f, `${loginBase}/api/extension/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${refresh}` },
      credentials: "omit",
      signal: signal ?? null,
    });
  }

  /** Settings returns the settings kept on the account, or null if it has none. */
  async settings(refresh: string, signal?: AbortSignal): Promise<Settings | null> {
    const r = await this.api(refresh, "GET", "/api/amasser/settings", signal);
    const s = obj(r)["settings"];
    return s === undefined || s === null ? null : normalize(s);
  }

  async setSettings(refresh: string, s: Settings, signal?: AbortSignal): Promise<void> {
    await this.api(refresh, "PUT", "/api/amasser/settings", signal, { settings: s });
  }

  /**
   * SyncSettings reads the conflict mode and the note switch of the account. An old server
   * without the route gives null; a missing or wrong value is the safe default (keep, off).
   */
  async syncSettings(refresh: string, signal?: AbortSignal): Promise<SyncSettings | null> {
    let r: unknown;
    try {
      r = await this.api(refresh, "GET", "/api/amasser/sync", signal);
    } catch (e) {
      if (e instanceof HttpError && (e.status === 404 || e.status === 405)) {
        return null;
      }
      throw e;
    }
    const o = obj(r);
    const m = o["conflictMode"];
    return {
      conflictMode: m === "mv" || m === "kfc" ? m : "keep",
      syncNotes: o["syncNotes"] === true,
    };
  }

  /**
   * PutScores sends the casual record that MV has (at most 200 decks). The answer is in the
   * order of the request. A server without the route gives null.
   */
  async putScores(
    refresh: string,
    items: { deckId: string; wins: number; losses: number }[],
    signal?: AbortSignal,
  ): Promise<{ mode: ConflictMode; results: ScoreAnswer[] } | null> {
    let r: unknown;
    try {
      r = await this.api(refresh, "PUT", "/api/amasser/scores", signal, {
        items: items.map((i) => ({ ...i, source: "mv" })),
      });
    } catch (e) {
      if (e instanceof HttpError && (e.status === 404 || e.status === 405)) {
        return null;
      }
      throw e;
    }
    const o = obj(r);
    const m = o["mode"];
    const list = arr(o["results"]);
    const out: ScoreAnswer[] = items.map((item, i) => {
      const x = obj(list[i]);
      const res = str(x["result"]);
      const a: ScoreAnswer = {
        deckId: item.deckId,
        result: results.includes(res) ? (res as SyncResult) : "invalid",
      };
      const w = count(x["wins"]);
      const l = count(x["losses"]);
      if (w !== null && l !== null) {
        a.wins = w;
        a.losses = l;
      } else if (x["wins"] !== undefined || x["losses"] !== undefined) {
        // A number that MV could not hold (negative, fractional, too big): never pass it on.
        a.result = "invalid";
      }
      return a;
    });
    return { mode: m === "mv" || m === "kfc" ? m : "keep", results: out };
  }

  /**
   * PutMvNotes sends the note that MV has for each deck it read (at most 200; an empty text is a
   * deck without a note). "off" is a 403 notes_off (the person did not turn the note sync on);
   * a server without the route gives null. The answer is in the order of the request.
   */
  async putMvNotes(
    refresh: string,
    items: { deckId: string; note: string }[],
    signal?: AbortSignal,
  ): Promise<{ mode: ConflictMode; results: ScoreAnswer[] } | "off" | null> {
    let r: unknown;
    try {
      r = await this.api(refresh, "PUT", "/api/amasser/notes/mv", signal, { items });
    } catch (e) {
      if (e instanceof HttpError && (e.status === 404 || e.status === 405)) {
        return null;
      }
      if (e instanceof AuthError && e.status === 403 && str(obj(e.body)["error"]) === "notes_off") {
        return "off";
      }
      throw e;
    }
    const o = obj(r);
    const m = o["mode"];
    const list = arr(o["results"]);
    const out: ScoreAnswer[] = items.map((item, i) => {
      const x = obj(list[i]);
      const res = str(x["result"]);
      const a: ScoreAnswer = {
        deckId: item.deckId,
        result: results.includes(res) ? (res as SyncResult) : "invalid",
      };
      if (typeof x["note"] === "string") {
        a.note = x["note"];
      }
      return a;
    });
    return { mode: m === "mv" || m === "kfc" ? m : "keep", results: out };
  }

  /** Mine marks decks as the user's. A mark from Amasser has the source "amasser". */
  async mine(refresh: string, ids: string[], signal?: AbortSignal): Promise<void> {
    await this.api(refresh, "POST", "/api/amasser/mine", signal, { ids });
  }

  async unmine(refresh: string, ids: string[], signal?: AbortSignal): Promise<void> {
    await this.api(refresh, "POST", "/api/amasser/unmine", signal, { ids });
  }

  /**
   * Accolades sends the accolade counts that Master Vault showed. The site
   * only uses them to queue a refresh, and returns the number it queued.
   */
  async accolades(
    refresh: string,
    decks: { id: string; accolades: number }[],
    signal?: AbortSignal,
  ): Promise<number> {
    const r = obj(await this.api(refresh, "POST", "/api/amasser/accolades", signal, { decks }));
    return typeof r["queued"] === "number" ? r["queued"] : 0;
  }

  /** Notes returns the decks of the user with a note or a tag. */
  async notes(refresh: string, signal?: AbortSignal): Promise<KfcDeck[]> {
    const r = obj(await this.api(refresh, "GET", "/api/amasser/notes", signal));
    return arr(r["decks"]).map((d) => {
      const o = obj(d);
      return { id: str(o["id"]), note: str(o["note"]), tags: arr(o["tags"]).map(str) };
    });
  }

  /** SetNotes sets the note and the full tag list of each deck. */
  async setNotes(refresh: string, decks: KfcDeck[], signal?: AbortSignal): Promise<void> {
    await this.api(refresh, "POST", "/api/amasser/notes", signal, { decks });
  }

  /**
   * DeckOfHash asks for the deck of a code hash among the copies of this user,
   * so that a scan of a known deck needs no MV call. It returns null for an
   * unknown hash. The route answers only the extension token, never a page,
   * and never the copy of another user.
   */
  async deckOfHash(refresh: string, hash: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const r = obj(await this.api(refresh, "GET", `/api/amasser/hashes/${hash}`, signal));
      return str(r["deckId"]) || null;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) {
        return null;
      }
      throw e;
    }
  }

  /**
   * Locate writes the Location text of decks (PUT /api/amasser/locations).
   * Each result says "ok", or "unknown" when kf.c has no such claimed deck
   * yet (the deck is not loaded). A server without the route (404) gives
   * "unsupported" for every item: the caller falls back to the copy route.
   * No code, token or note goes in the request.
   */
  async locate(
    refresh: string,
    items: LocationItem[],
    signal?: AbortSignal,
  ): Promise<Map<string, LocateResult>> {
    const out = new Map<string, LocateResult>();
    const parts = locationBatches(items);
    if (parts.length > 1) {
      // The site limits the requests of an IP: send whole batches, never one each.
      for (const part of parts) {
        for (const [k, v] of await this.locate(refresh, part, signal)) {
          out.set(k, v);
        }
      }
      return out;
    }
    let r: unknown;
    try {
      // A 429 is not retried here: the caller waits for its Retry-After.
      r = await this.api(refresh, "PUT", "/api/amasser/locations", signal, { items }, false);
    } catch (e) {
      if (e instanceof HttpError && (e.status === 404 || e.status === 405)) {
        for (const i of items) {
          out.set(locKey(i.deckId, i.clone), "unsupported");
        }
        return out;
      }
      throw e;
    }
    const list = obj(r)["results"] ?? obj(r)["items"];
    if (!Array.isArray(list)) {
      throw new Error("kf.c answered the locations with an unexpected body");
    }
    const word = (v: unknown): LocateResult => {
      const res = str(obj(v)["result"] ?? obj(v)["status"]);
      return res === "unknown"
        ? "unknown"
        : res === "ok"
          ? "ok"
          : res === "invalid"
            ? "invalid"
            : "error";
    };
    // The answer has one result for each item, in the order of the request.
    if (list.length === items.length) {
      items.forEach((it, i) => out.set(locKey(it.deckId, it.clone), word(list[i])));
    } else {
      for (const x of list) {
        const id = str(obj(x)["deckId"]);
        const clone = obj(x)["clone"];
        if (id !== "") {
          out.set(locKey(id, typeof clone === "number" ? clone : undefined), word(x));
        }
      }
    }
    return out;
  }

  /** Copies returns all copies of the user, a page of 500 at a time. */
  async copies(refresh: string, signal?: AbortSignal): Promise<Copy[]> {
    const out: Copy[] = [];
    let after = "";
    // A short or odd read must not look like "kf.c has nothing": it throws.
    for (let page = 0; page < 100; page++) {
      const q = after === "" ? "?limit=500" : `?limit=500&after=${encodeURIComponent(after)}`;
      const r = obj(
        await this.api(
          refresh,
          "GET",
          `/api/amasser/copies${q}`,
          signal ?? AbortSignal.timeout(this.callMs),
        ),
      );
      if (!Array.isArray(r["copies"]) || !("next" in r)) {
        throw new Error("kf.c answered the copies with an unexpected body");
      }
      for (const c of r["copies"]) {
        out.push(parseCopy(c));
      }
      after = str(r["next"]);
      if (after === "") {
        return out;
      }
    }
    throw new Error("kf.c has more copies than one read takes");
  }

  /**
   * SaveCopy creates or updates a copy. A write appends a history row. The
   * box and the position go together or not at all: a copy without a slot, a
   * box ID longer than 16 characters or a position out of range is saved
   * untracked, so that kf.c releases the position it had.
   */
  async saveCopy(refresh: string, c: Copy, signal?: AbortSignal): Promise<void> {
    // name stays on this device: kf.c gets no deck name.
    const { dirty: _dirty, synced: _synced, tracked: _tracked, name: _name, box, pos, ...body } = c;
    // The server keeps the newest rows: send no more than it keeps.
    const history = c.history.slice(-copyHistory);
    const tracked =
      c.slot !== null &&
      typeof box === "string" &&
      box !== "" &&
      box.length <= maxBox &&
      typeof pos === "number" &&
      Number.isInteger(pos) &&
      pos >= 0 &&
      pos <= maxPos;
    await this.api(
      refresh,
      "PUT",
      `/api/amasser/copies/${c.copyId}`,
      signal ?? AbortSignal.timeout(this.callMs),
      {
        ...body,
        history,
        ...(tracked ? { box, pos } : {}),
      },
    );
  }

  /**
   * TakenRanges returns the taken positions of each box that kf.c keeps, or
   * null when the server has no such route yet (404). Other failures throw,
   * and so does a read that takes longer than a few seconds: the queue
   * catches them and uses its own copies.
   */
  async takenRanges(refresh: string, signal?: AbortSignal): Promise<Taken | null> {
    let r: unknown;
    try {
      r = await this.api(
        refresh,
        "GET",
        "/api/amasser/taken",
        signal ?? AbortSignal.timeout(this.takenMs),
      );
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) {
        return null;
      }
      throw e;
    }
    const out = new Map<string, [number, number][]>();
    for (const [box, ranges] of Object.entries(obj(obj(r)["boxes"]))) {
      const list: [number, number][] = [];
      for (const x of arr(ranges)) {
        const [lo, hi] = arr(x);
        if (typeof lo === "number" && typeof hi === "number" && lo >= 0 && hi >= lo) {
          list.push([lo, hi]);
        }
      }
      out.set(box, list);
    }
    return out;
  }

  /**
   * LocationTexts reads the Location texts of all decks of the user (main
   * texts and clone texts), page by page (GET /api/amasser/locations, 500 a
   * page, at most 40 pages). The texts are the source of the taken slots. It
   * returns null when the server has no such route (404: an old server).
   * Other failures throw, and a read of more than 40 pages throws: the queue
   * then uses its own copies.
   */
  async locationTexts(refresh: string, signal?: AbortSignal): Promise<string[] | null> {
    const out: string[] = [];
    let after = "";
    for (let page = 0; page < maxLocationPages; page++) {
      const q = after === "" ? "?limit=500" : `?limit=500&after=${encodeURIComponent(after)}`;
      let r: unknown;
      for (let tries = 1; ; tries++) {
        try {
          // A page has its own time. A 429 is not retried inside: its Retry-After is waited for here.
          r = await this.api(
            refresh,
            "GET",
            `/api/amasser/locations${q}`,
            signal ?? AbortSignal.timeout(locationPageMs),
            undefined,
            false,
          );
          break;
        } catch (e) {
          if (e instanceof HttpError && e.status === 404 && page === 0) {
            return null;
          }
          if (e instanceof HttpError && e.status === 429 && tries < 3) {
            await sleep(Math.min(e.retryAfterMs ?? 5_000, 60_000), signal);
            continue;
          }
          throw e;
        }
      }
      const o = obj(r);
      if (!Array.isArray(o["items"]) || !("next" in o)) {
        throw new Error("kf.c answered the locations with an unexpected body");
      }
      for (const it of o["items"]) {
        const d = obj(it);
        out.push(str(d["location"]));
        for (const c of arr(d["clones"])) {
          out.push(str(obj(c)["location"]));
        }
      }
      after = str(o["next"]);
      if (after === "") {
        return out.filter((t) => t.trim() !== "");
      }
    }
    throw new Error("kf.c has more location texts than one read takes");
  }

  /** DeleteCopy removes a copy that joined another copy of the same deck. */
  async deleteCopy(refresh: string, copyId: string, signal?: AbortSignal): Promise<void> {
    await this.api(
      refresh,
      "DELETE",
      `/api/amasser/copies/${copyId}`,
      signal ?? AbortSignal.timeout(this.callMs),
    );
  }
}
