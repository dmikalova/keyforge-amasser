/**
 * The casual record sync between Master Vault and keyforge.cards (T-322, slice 1). The site
 * decides; this file sends what MV has and does what the answer says. Nothing personal is
 * logged or stored: counts only, and no deck name, note or token.
 */
import { AuthError, HttpError } from "./http.ts";
import type { ConflictMode, Kfc } from "./sites/kfc.ts";
import type { Casual, Mv } from "./sites/mv.ts";

/** The result of the last record sync, for the status of the extension. */
export interface RecordStatus {
  /** The time of the run (ms), 0 if it never ran. */
  at: number;
  mode: ConflictMode | "";
  /** The decks whose record the run read from the list of MV. */
  decks: number;
  /** kf.c took the numbers of MV. */
  ok: number;
  /** Both sides had the same numbers. */
  same: number;
  /** Written to MV. */
  pushed: number;
  /** Two different numbers in `keep` mode: nothing changed. */
  kept: number;
  unknown: number;
  invalid: number;
  /** Pushes that wait for the next run (the cap of a run, a 429, a lost sign-in). */
  deferred: number;
  /** The list of MV had no casual field on the pages of the run: nothing was sent. */
  unavailable: boolean;
  /** keyforge.cards has no such route (an old server). */
  unsupported: boolean;
  /** A short fixed text, or "". */
  error: string;
}

export const emptyRecord = (): RecordStatus => ({
  at: 0,
  mode: "",
  decks: 0,
  ok: 0,
  same: 0,
  pushed: 0,
  kept: 0,
  unknown: 0,
  invalid: 0,
  deferred: 0,
  unavailable: false,
  unsupported: false,
  error: "",
});

/** A deck whose record was read from the list of an MV account. */
export interface ScoreSource {
  deckId: string;
  score: Casual;
  account: { id: string; token: string };
}

export interface RecordPace {
  /** The time between two MV writes (the MV pace), doubled on a 429 up to mvWriteMax. */
  mvWrite: number;
  mvWriteMax: number;
  /** The most MV writes of one run. */
  pushes: number;
}

export interface RecordEnv {
  kfc: Kfc;
  mv: Mv;
  /** The kf.c token (refresh) of the account that sends. */
  kfcToken: string;
  pace: RecordPace;
  now(): number;
  sleep(ms: number): Promise<void>;
  say(text: string, level?: "info" | "warn"): void;
  /** Called when MV answers 401 or 403 on a write: the account signs in again. */
  mvAuthFailed(account: { id: string; token: string }): Promise<void>;
}

const batch = 200;
/** The tries of one MV write that gets a 429. */
const writeTries = 3;

/**
 * SendScores sends the record of each read deck to kf.c and does what the answers say. It
 * returns the status of the run; it throws only an AuthError of kf.c or a cancel.
 */
export const sendScores = async (
  env: RecordEnv,
  sources: ScoreSource[],
  unavailable: boolean,
): Promise<RecordStatus> => {
  const st = emptyRecord();
  st.at = env.now();
  st.decks = sources.length;
  if (unavailable) {
    st.unavailable = true;
    env.say("Record sync: the list of Master Vault has no casual record, nothing sent");
    return st;
  }
  const settings = await env.kfc.syncSettings(env.kfcToken);
  if (settings === null) {
    st.unsupported = true;
    env.say("Record sync: keyforge.cards has no record route yet");
    return st;
  }
  st.mode = settings.conflictMode;
  const byDeck = new Map(sources.map((s) => [s.deckId, s]));
  const push: { src: ScoreSource; wins: number; losses: number }[] = [];
  const unknown: ScoreSource[] = [];

  const send = async (list: ScoreSource[], again: boolean): Promise<void> => {
    for (let i = 0; i < list.length; i += batch) {
      const part = list.slice(i, i + batch);
      const answer = await env.kfc.putScores(
        env.kfcToken,
        part.map((s) => ({ deckId: s.deckId, wins: s.score.wins, losses: s.score.losses })),
      );
      if (answer === null) {
        st.unsupported = true;
        return;
      }
      st.mode = answer.mode;
      for (const r of answer.results) {
        const src = byDeck.get(r.deckId);
        if (src === undefined) {
          continue;
        }
        if (r.result === "ok") {
          st.ok++;
        } else if (r.result === "same") {
          st.same++;
        } else if (r.result === "kept") {
          st.kept++;
        } else if (r.result === "push") {
          if (r.wins !== undefined && r.losses !== undefined) {
            push.push({ src, wins: r.wins, losses: r.losses });
          } else {
            st.invalid++;
          }
        } else if (r.result === "unknown" && !again) {
          unknown.push(src);
        } else if (r.result === "unknown") {
          st.unknown++;
        } else {
          st.invalid++;
        }
      }
    }
  };

  await send(sources, false);
  if (unknown.length > 0 && !st.unsupported) {
    // A deck that kf.c does not have as mine: mark it and ask once more.
    for (let i = 0; i < unknown.length; i += 500) {
      await env.kfc.mine(
        env.kfcToken,
        unknown.slice(i, i + 500).map((s) => s.deckId),
      );
    }
    await send(unknown, true);
  }

  // The writes to MV: one call each pace, at most `pushes` a run, each one absolute.
  let wait = env.pace.mvWrite;
  let writes = 0;
  let stopped = false;
  for (const p of push) {
    if (stopped || writes >= env.pace.pushes) {
      st.deferred++;
      continue;
    }
    for (let tries = 0; ; tries++) {
      await env.sleep(wait);
      writes++;
      try {
        await env.mv.setCasualScores(p.src.account.token, p.src.account.id, p.src.deckId, {
          wins: p.wins,
          losses: p.losses,
        });
        st.pushed++;
        break;
      } catch (e) {
        if (e instanceof AuthError) {
          await env.mvAuthFailed(p.src.account);
          st.error = "Sign in to Master Vault again";
          st.deferred++;
          stopped = true;
          break;
        }
        if (e instanceof HttpError && e.status === 429) {
          wait = Math.min(Math.max(wait * 2, e.retryAfterMs ?? 0), env.pace.mvWriteMax);
          if (tries + 1 >= writeTries) {
            st.error = "Master Vault is busy: the rest waits for the next run";
            st.deferred++;
            stopped = true;
            break;
          }
          continue;
        }
        // Another failure of this write: the next run asks again.
        st.error = "Master Vault did not take a record";
        st.deferred++;
        break;
      }
    }
  }
  env.say(
    `Record sync (${st.mode}): ${st.decks} decks, ${st.ok} new on keyforge.cards, ${st.same} same, ` +
      `${st.pushed} written to Master Vault, ${st.kept} conflicts, ${st.unknown} unknown, ` +
      `${st.invalid} invalid, ${st.deferred} later`,
    st.error === "" ? "info" : "warn",
  );
  return st;
};
