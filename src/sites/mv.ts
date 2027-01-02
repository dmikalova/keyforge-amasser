import { arr, AuthError, call, type Fetch, obj, str } from "../http.ts";

export const mvBase = "https://www.keyforgegame.com";
export const mvPageSize = 25;

export interface MvUser {
  id: string;
  username: string;
}

/** A deck transfer from the Master Vault deck transfers page. */
export interface Transfer {
  id: string;
  status: string;
  date: string;
  deckId: string;
  from: string;
  to: string;
}

/**
 * RegisterResult is the answer of the MV register call. It never holds the
 * code or the text of an error: a code goes only to MV (ADR 0001).
 */
export type RegisterResult =
  | { kind: "owned"; deckId: string | null; name?: string | null } // 201 has the UUID and the name, a 409 has neither
  | { kind: "claimed" }
  | { kind: "invalid"; status: number } // 400, 404
  | { kind: "error"; status: number | null; retryAfterMs: number | null }; // 429, 5xx, network

/** The most characters of a deck name that Amasser keeps. */
export const maxDeckName = 120;

/**
 * DeckName cleans the name of a deck from MV: a string without control
 * characters, at most maxDeckName characters, or null. The name is public
 * deck data. The code never goes in it.
 */
export const deckName = (v: unknown): string | null => {
  if (typeof v !== "string") {
    return null;
  }
  // Control, zero-width and bidi override characters would change how the name reads.
  // eslint-disable-next-line no-control-regex
  const bad = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
  const t = v.replace(bad, " ").trim();
  // Do not cut a surrogate pair in two.
  const cut = t
    .slice(0, maxDeckName)
    .replace(/[\ud800-\udbff]$/, "")
    .trim();
  return cut === "" ? null : cut;
};

/** The deck of a code on MV: its UUID and its name. */
export interface DeckRef {
  id: string;
  name: string | null;
}

/** MvRateLimit is a 429 of MV on a route that has no result type. It holds no code. */
export class MvRateLimit extends Error {
  readonly retryAfterMs: number | null;

  constructor(retryAfterMs: number | null) {
    super("MV answered 429");
    this.name = "MvRateLimit";
    this.retryAfterMs = retryAfterMs;
  }
}

const retryAfter = (r: Response): number | null => {
  const v = r.headers.get("retry-after");
  const n = v === null || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null;
};

/** The casual record of a deck: whole numbers from 0 to maxRecord. */
export interface Casual {
  wins: number;
  losses: number;
}

export const maxRecord = 1_000_000;

/** Count is a record number that MV can hold: a whole number 0..maxRecord, or null. */
export const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= maxRecord ? v : null;

/** Mv calls the Master Vault API with the token of an account. */
export class Mv {
  private readonly f: Fetch;

  constructor(f: Fetch) {
    this.f = f;
  }

  private init(token: string, signal?: AbortSignal): RequestInit {
    return {
      credentials: "include",
      headers: { accept: "application/json", authorization: `Token ${token}` },
      signal: signal ?? null,
    };
  }

  async whoami(token: string, signal?: AbortSignal): Promise<MvUser> {
    const r = obj(
      obj(await call(this.f, `${mvBase}/api/users/self/`, this.init(token, signal)))["data"],
    );
    return { id: str(r["id"]), username: str(r["username"]) };
  }

  /** DecksPage returns a page of the decks of the user, newest first. */
  async decksPage(
    token: string,
    userId: string,
    page: number,
    signal?: AbortSignal,
  ): Promise<{
    count: number;
    ids: string[];
    accolades: Map<string, number>;
    /** The casual record of the decks that have both numbers (never the organized play numbers). */
    casual: Map<string, Casual>;
    /** True when at least one deck of the page has a casual_wins or casual_losses field. */
    casualSeen: boolean;
  }> {
    const url =
      `${mvBase}/api/users/v2/${encodeURIComponent(userId)}/decks/` +
      `?page=${page}&page_size=${mvPageSize}&search=&ordering=-date`;
    const r = obj(await call(this.f, url, this.init(token, signal)));
    const ids: string[] = [];
    const accolades = new Map<string, number>();
    const casual = new Map<string, Casual>();
    let casualSeen = false;
    for (const d of arr(r["data"])) {
      const o = obj(d);
      const id = str(o["id"]);
      if (id === "") {
        continue;
      }
      ids.push(id);
      if (o["casual_wins"] !== undefined || o["casual_losses"] !== undefined) {
        casualSeen = true;
      }
      const w = count(o["casual_wins"]);
      const l = count(o["casual_losses"]);
      if (w !== null && l !== null) {
        casual.set(id, { wins: w, losses: l });
      }
      // Each deck links its accolades by link IDs, so only the count is sure.
      const n = arr(obj(o["_links"])["accolades"]).length;
      if (n > 0) {
        accolades.set(id, n);
      }
    }
    return {
      count: typeof r["count"] === "number" ? r["count"] : 0,
      ids,
      accolades,
      casual,
      casualSeen,
    };
  }

  /**
   * DeckNote reads the note of a deck with the single-deck call (the list has no notes). MV has
   * one note a deck; if it has more, this is the newest. No note gives null. A 401 or 403 throws
   * AuthError; a 429 throws HttpError with retryAfterMs. The text is never logged.
   */
  async deckNote(
    token: string,
    deckId: string,
    signal?: AbortSignal,
  ): Promise<{ id: string; text: string } | null> {
    const url = `${mvBase}/api/decks/v2/${encodeURIComponent(deckId)}/?links=cards,notes,accolades`;
    const r = obj(await call(this.f, url, this.init(token, signal)));
    let best: { id: string; text: string; at: number } | null = null;
    for (const n of arr(obj(r["_linked"])["notes"])) {
      const o = obj(n);
      const id = str(o["id"]);
      const at = Date.parse(str(o["created_timestamp"]));
      const when = Number.isFinite(at) ? at : 0;
      if (id !== "" && typeof o["text"] === "string" && (best === null || when >= best.at)) {
        best = { id, text: o["text"], at: when };
      }
    }
    return best === null ? null : { id: best.id, text: best.text };
  }

  /**
   * SetNote writes the note of a deck under the user: a new one (POST .../notes/, 201) or the
   * text of the note it has (PUT .../notes/<id>/, 200). The read stays the single-deck call.
   * It never deletes a note. A 401 or 403 throws AuthError; a 429 throws HttpError.
   */
  async setNote(
    token: string,
    userId: string,
    deckId: string,
    text: string,
    noteId: string | null,
    signal?: AbortSignal,
  ): Promise<void> {
    const base =
      `${mvBase}/api/users/v2/${encodeURIComponent(userId)}` +
      `/decks/${encodeURIComponent(deckId)}/notes/`;
    await call(this.f, noteId === null ? base : `${base}${encodeURIComponent(noteId)}/`, {
      method: noteId === null ? "POST" : "PUT",
      credentials: "include",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Token ${token}`,
        "x-authorization": `Token ${token}`,
      },
      body: JSON.stringify({ text }),
      signal: signal ?? null,
    });
  }

  /**
   * SetCasualScores writes the casual record of a deck (absolute numbers, so it can be
   * repeated). A 401 or 403 throws AuthError; a 429 throws HttpError with retryAfterMs.
   */
  async setCasualScores(
    token: string,
    userId: string,
    deckId: string,
    score: Casual,
    signal?: AbortSignal,
  ): Promise<void> {
    await call(
      this.f,
      `${mvBase}/api/users/v2/${encodeURIComponent(userId)}/decks/${encodeURIComponent(deckId)}/casual_scores/`,
      {
        method: "POST",
        credentials: "include",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Token ${token}`,
          "x-authorization": `Token ${token}`,
        },
        body: JSON.stringify({ wins: score.wins, losses: score.losses }),
        signal: signal ?? null,
      },
    );
  }

  /**
   * Register adds the deck of a code to the collection of the user
   * (POST /api/decks/v2/). A 401 or 403 throws AuthError. No other failure
   * throws, and no result or error holds the code.
   */
  /**
   * DeckName reads the name of a deck by its ID with the user's token (GET /api/decks/v2/<id>/).
   * Null when the deck has no readable name or MV does not know it. A 401 or 403 throws AuthError;
   * a 429 throws MvRateLimit; another failure throws Error.
   */
  async deckName(token: string, deckId: string, signal?: AbortSignal): Promise<string | null> {
    const url = `${mvBase}/api/decks/v2/${encodeURIComponent(deckId)}/`;
    let r: Response;
    try {
      r = await this.f(url, this.init(token, signal));
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      throw new Error("MV deck lookup failed");
    }
    if (r.status === 401 || r.status === 403) {
      throw new AuthError(r.status, url, null);
    }
    if (r.status === 404) {
      return null;
    }
    if (r.status === 429) {
      throw new MvRateLimit(retryAfter(r));
    }
    if (!r.ok) {
      throw new Error(`MV deck lookup failed: HTTP ${r.status}`);
    }
    return deckName(obj(obj(await r.json().catch(() => null))["data"])["name"]);
  }

  async register(token: string, code: string, signal?: AbortSignal): Promise<RegisterResult> {
    const url = `${mvBase}/api/decks/v2/`;
    let r: Response;
    try {
      r = await this.f(url, {
        method: "POST",
        credentials: "include",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Token ${token}`,
          "x-authorization": `Token ${token}`,
        },
        body: JSON.stringify({ code }),
        signal: signal ?? null,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      return { kind: "error", status: null, retryAfterMs: null };
    }
    if (r.status === 401 || r.status === 403) {
      throw new AuthError(r.status, url, null);
    }
    if (r.status === 201) {
      const deck = obj(obj(await r.json().catch(() => null))["data"]);
      const id = str(deck["id"]);
      return { kind: "owned", deckId: id === "" ? null : id, name: deckName(deck["name"]) };
    }
    if (r.status === 409) {
      // The status comes from the detail text (ADR 0001). An unknown text is
      // an error, so that the queue retries it.
      const body = obj(await r.json().catch(() => null));
      const detail = str(body["detail"]).toLowerCase();
      if (detail.includes("already in your collection")) {
        // A body that names the deck (not seen so far) saves the lookups.
        const id = str(obj(body["data"])["id"]) || str(body["id"]) || str(body["deck"]);
        return { kind: "owned", deckId: id === "" ? null : id };
      }
      if (detail.includes("claimed by another user")) {
        return { kind: "claimed" };
      }
      return { kind: "error", status: 409, retryAfterMs: null };
    }
    if (r.status === 400 || r.status === 404) {
      return { kind: "invalid", status: r.status };
    }
    return { kind: "error", status: r.status, retryAfterMs: retryAfter(r) };
  }

  /**
   * DeckIdForCode returns the deck UUID of a code
   * (GET /api/decks/codes/{CODE}/), or null if MV does not know the code.
   * Other failures throw an error without the URL, because the URL holds the
   * code.
   */
  async deckIdForCode(code: string, signal?: AbortSignal): Promise<string | null> {
    return (await this.deckForCode(code, signal))?.id ?? null;
  }

  /** DeckForCode is deckIdForCode with the name of the deck. */
  async deckForCode(code: string, signal?: AbortSignal, token?: string): Promise<DeckRef | null> {
    let r: Response;
    try {
      r = await this.f(
        `${mvBase}/api/decks/codes/${encodeURIComponent(code)}/`,
        // Without a token: no token and no cookies, the route is public, like the Archivist calls
        // it, so the call is not tied to an account. With a token (a second try for a deck of the
        // user) the call is the user's own.
        token === undefined
          ? { credentials: "omit", headers: { accept: "application/json" }, signal: signal ?? null }
          : this.init(token, signal),
      );
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      throw new Error("MV deck code lookup failed");
    }
    if (r.status === 404) {
      return null;
    }
    if (r.status === 429) {
      throw new MvRateLimit(retryAfter(r));
    }
    if (!r.ok) {
      throw new Error(`MV deck code lookup failed: HTTP ${r.status}`);
    }
    const data = obj(obj(await r.json().catch(() => null))["data"]);
    const id = str(data["id"]);
    return id === "" ? null : { id, name: deckName(data["name"]) };
  }

  /** Transfers returns a page of the deck transfers of the user, newest first. */
  async transfers(token: string, page: number, signal?: AbortSignal): Promise<Transfer[]> {
    const url = `${mvBase}/api/decks/transfers?status=&type=&ordering=-date&page_size=25&page=${page}`;
    const r = obj(await call(this.f, url, this.init(token, signal)));
    return arr(r["data"]).map((t) => {
      const o = obj(t);
      const deck = obj(o["deck"]);
      return {
        id: str(o["id"]),
        status: str(o["status"]).toLowerCase(),
        date: str(o["date"] ?? o["created"]),
        deckId: str(deck["id"] ?? o["deck_id"]),
        from: str(obj(o["from_user"])["username"]),
        to: str(obj(o["to_user"])["username"]),
      };
    });
  }
}
