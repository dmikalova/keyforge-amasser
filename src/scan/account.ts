/**
 * The Master Vault account that a scan registers to: the account behind the
 * `auth` cookie that keyforgegame.com has now (engineMvToken), not a stored
 * account. The cookie can change at any time (the person signs in as
 * somebody else), and the extension gets no event for it. So the reader
 * reads the cookie on each call and asks MV who it is when the token is new,
 * or when the last answer is older than a short time. The answer holds the
 * ID and the name, never the token.
 */
import { AuthError } from "../http.ts";

export interface ScanAccount {
  id: string;
  name: string;
}

/**
 * ok: the account is known. no-access: the person did not grant access to
 * Master Vault. signed-out: no cookie, or MV says 401. unknown: MV could not
 * be reached or answered oddly.
 */
export type ScanAccountState = "ok" | "no-access" | "signed-out" | "unknown";

export interface ScanAccountInfo {
  scanAccount: ScanAccount | null;
  scanAccountState: ScanAccountState;
  /**
   * When this answer was made (ms). It only grows, also when the clock does not: the page drops an
   * answer that is older than the one it has. 0 before the first answer.
   */
  scanAccountAt: number;
}

type Body = Omit<ScanAccountInfo, "scanAccountAt">;

export interface ScanAccountDeps {
  /** Whether the host access of Master Vault is granted. */
  access(): Promise<boolean>;
  /** The token of the cookie, or null when there is none. */
  token(): Promise<string | null>;
  /** GET /api/users/self/ with the token. It throws AuthError on a 401. */
  whoami(token: string): Promise<{ id: string; username: string }>;
  now(): number;
}

/** A known answer is used again for this long (ms), for the same token. */
export const freshMs = 30_000;
/** A failed call is not repeated sooner than this (ms). */
const failedMs = 5_000;

const maxName = 64;

const cleanName = (v: unknown): string => {
  if (typeof v !== "string") {
    return "";
  }
  // eslint-disable-next-line no-control-regex
  const bad = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
  const t = v
    .replace(bad, " ")
    .trim()
    .slice(0, maxName)
    .replace(/[\ud800-\udbff]$/, "");
  return t.trim();
};

const cleanId = (v: unknown): string =>
  typeof v === "string" && v.length <= 64 && /^[\w-]+$/.test(v) ? v : "";

export interface ScanAccountReader {
  /** Get answers from the cache when it is fresh and for the same cookie, else asks MV. */
  get(): Promise<ScanAccountInfo>;
  /** Refresh asks MV now (the page got the focus, the queue starts). */
  refresh(): Promise<ScanAccountInfo>;
  /** Peek answers what is known, with no call (for the push of a change). */
  peek(): ScanAccountInfo;
  /** Clear forgets the answer: a register call got a 401. */
  clear(): void;
}

export const scanAccountReader = (d: ScanAccountDeps): ScanAccountReader => {
  let last: { token: string | null; at: number; info: ScanAccountInfo; failed: boolean } | null =
    null;
  let flight: Promise<ScanAccountInfo> | null = null;
  let flightForced = false;
  let stamp = 0;
  const unknown: Body = { scanAccount: null, scanAccountState: "unknown" };

  const ask = async (force: boolean): Promise<ScanAccountInfo> => {
    const done = (token: string | null, body: Body, failed = false): ScanAccountInfo => {
      stamp = Math.max(d.now(), stamp + 1);
      const info = { ...body, scanAccountAt: stamp };
      last = { token, at: d.now(), info, failed };
      return info;
    };
    if (!(await d.access())) {
      return done(null, { scanAccount: null, scanAccountState: "no-access" });
    }
    let token: string | null = null;
    try {
      token = await d.token();
    } catch {
      token = null;
    }
    if (token === null || token === "") {
      return done(null, { scanAccount: null, scanAccountState: "signed-out" });
    }
    if (last !== null && last.token === token && !force) {
      const age = d.now() - last.at;
      if (age < (last.failed ? failedMs : freshMs)) {
        return last.info;
      }
    }
    try {
      const u = await d.whoami(token);
      const id = cleanId(u.id);
      const name = cleanName(u.username);
      if (id === "" || name === "") {
        return done(token, unknown, true);
      }
      return done(token, { scanAccount: { id, name }, scanAccountState: "ok" });
    } catch (e) {
      if (e instanceof AuthError) {
        return done(token, { scanAccount: null, scanAccountState: "signed-out" });
      }
      return done(token, unknown, true);
    }
  };

  // One call at a time: a burst of polls shares it, and a refresh joins a refresh that is on its way.
  const run = (force: boolean): Promise<ScanAccountInfo> => {
    if (flight !== null && (!force || flightForced)) {
      return flight;
    }
    const p = ask(force).finally(() => {
      if (flight === p) {
        flight = null;
        flightForced = false;
      }
    });
    flight = p;
    flightForced = force;
    return p;
  };

  return {
    get: () => run(false),
    refresh: () => run(true),
    peek: () => last?.info ?? { ...unknown, scanAccountAt: 0 },
    clear: () => {
      last = null;
    },
  };
};
