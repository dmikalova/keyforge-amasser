import { arr, call, type Fetch, HttpError, obj, sleep, str } from "../http.ts";
import { normalize } from "../settings.ts";
import type { Copy } from "../scan/queue.ts";
import type { Settings } from "../types.ts";

export const loginBase = "https://login.keyforge.cards";
export const decksBase = "https://decks.keyforge.cards";
export const amasserBase = "https://amasser.keyforge.cards";

/** The most tries of a keyforge.cards call that gets a 429. */
const kfcRetries = 6;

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
export class Kfc {
  private access: { token: string; until: number; refresh: string } | null = null;

  private readonly f: Fetch;
  private readonly now: () => number;
  private readonly retryMs: number;

  constructor(f: Fetch, now: () => number = Date.now, retryMs = 5000) {
    this.f = f;
    this.now = now;
    this.retryMs = retryMs;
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
  ): Promise<unknown> {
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
        // decks.keyforge.cards allows 60 writes a minute after a burst of 30.
        if (!(e instanceof HttpError) || e.status !== 429 || attempt >= kfcRetries) {
          throw e;
        }
        await sleep(this.retryMs * attempt, signal);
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
   * DeckOfHash asks the deck database for the deck of a code hash, so that a
   * scan of a known deck needs no MV call. It returns null for an unknown
   * hash. The route answers only the extension token, never a page.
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

  /** RememberHash stores the hash of a code on its deck. It sends no code. */
  async rememberHash(
    refresh: string,
    hash: string,
    deckId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.api(refresh, "PUT", `/api/amasser/hashes/${hash}`, signal, { deckId });
  }

  /** Copies returns the copies of the user, with their slots and history. */
  async copies(refresh: string, signal?: AbortSignal): Promise<Copy[]> {
    const r = obj(await this.api(refresh, "GET", "/api/amasser/copies", signal));
    return arr(r["copies"]).map((c): Copy => {
      const o = obj(c);
      const hash = str(o["hash"]);
      return {
        copyId: str(o["copyId"]),
        hash: hash === "" ? null : hash,
        deckId: str(o["deckId"]) || null,
        slot: str(o["slot"]) || null,
        status: str(o["status"]) || "owned",
        clone: o["clone"] === true,
        history: arr(o["history"]).map((h) => ({
          at: typeof obj(h)["at"] === "number" ? (obj(h)["at"] as number) : 0,
          slot: str(obj(h)["slot"]) || null,
          status: str(obj(h)["status"]),
        })),
        dirty: false,
      };
    });
  }

  /** SaveCopy creates or updates a copy. A write appends a history row. */
  async saveCopy(refresh: string, c: Copy, signal?: AbortSignal): Promise<void> {
    const { dirty: _dirty, ...body } = c;
    await this.api(refresh, "PUT", `/api/amasser/copies/${c.copyId}`, signal, body);
  }

  /** DeleteCopy removes a copy that joined another copy of the same deck. */
  async deleteCopy(refresh: string, copyId: string, signal?: AbortSignal): Promise<void> {
    await this.api(refresh, "DELETE", `/api/amasser/copies/${copyId}`, signal);
  }
}
