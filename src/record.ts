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
  /** The decks that several MV accounts list: skipped, because their owner is not sure. */
  shared: number;
  /** The person turned the note sync on (on keyforge.cards). */
  syncNotes: boolean;
  /** The list of MV had no casual field on the pages of the run: nothing was sent. */
  unavailable: boolean;
  /** keyforge.cards has no such route (an old server). */
  unsupported: boolean;
  /** Why the run did not sync (no kf.c account, no MV access...), in plain words, or "". */
  skipped: string;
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
  shared: 0,
  syncNotes: false,
  unavailable: false,
  unsupported: false,
  skipped: "",
  error: "",
});

/** A deck whose record was read from the list of an MV account. */
export interface ScoreSource {
  deckId: string;
  score: Casual;
  account: { id: string; token: string };
}

export interface RecordPace {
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
  /** Turn waits for the turn at the one MV pace that the scan queue shares, then takes it. */
  turn(): Promise<void>;
  /** Slow doubles the MV wait after a 429 (the queue slows down too). */
  slow(retryAfterMs: number | null): void;
  /** Fast goes back to the normal MV wait after a call that MV answered well. */
  fast(): void;
  say(text: string, level?: "info" | "warn"): void;
  /** Called when MV answers 401 or 403 on a write: the account signs in again. */
  mvAuthFailed(account: { id: string; token: string }): Promise<void>;
}

/** A write to MV that a run does. */
interface Job {
  account: { id: string; token: string };
  run(): Promise<void>;
}

/**
 * PacedWrites does MV writes one call each pace (doubled on a 429, three tries for a write, then
 * the rest waits for the next run), at most `pushes` writes. It returns counts, never a text
 * of a deck.
 */
const pacedWrites = async (
  env: RecordEnv,
  jobs: Job[],
): Promise<{ pushed: number; deferred: number; error: string }> => {
  const out = { pushed: 0, deferred: 0, error: "" };
  let writes = 0;
  // MV busy ends all the writes of the run; a refused sign-in ends only that account's writes.
  let stopped = false;
  const signedOut = new Set<string>();
  for (const job of jobs) {
    if (stopped || signedOut.has(job.account.id) || writes >= env.pace.pushes) {
      out.deferred++;
      continue;
    }
    for (let tries = 0; ; tries++) {
      await env.turn();
      writes++;
      try {
        await job.run();
        env.fast();
        out.pushed++;
        break;
      } catch (e) {
        if (e instanceof AuthError) {
          await env.mvAuthFailed(job.account);
          out.error = "Sign in to Master Vault again";
          out.deferred++;
          signedOut.add(job.account.id);
          break;
        }
        if (e instanceof HttpError && e.status === 429) {
          env.slow(e.retryAfterMs);
          if (tries + 1 >= writeTries) {
            out.error = "Master Vault is busy: the rest waits for the next run";
            out.deferred++;
            stopped = true;
            break;
          }
          continue;
        }
        // Another failure of this write: the next run asks again.
        out.error = "Master Vault did not take a write";
        out.deferred++;
        break;
      }
    }
  }
  return out;
};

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
  shared = 0,
): Promise<RecordStatus> => {
  const st = emptyRecord();
  st.at = env.now();
  st.shared = shared;
  st.decks = sources.length;
  // The settings are read at the start of each record sync, even when there is nothing to send.
  const settings = await env.kfc.syncSettings(env.kfcToken);
  if (settings === null) {
    st.unsupported = true;
    env.say("Record sync: keyforge.cards has no record route yet");
    return st;
  }
  st.mode = settings.conflictMode;
  st.syncNotes = settings.syncNotes;
  if (unavailable) {
    st.unavailable = true;
    env.say("Record sync: the list of Master Vault has no casual record, nothing sent");
    return st;
  }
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

  const jobs: Job[] = push.map((p) => ({
    account: p.src.account,
    run: () =>
      env.mv.setCasualScores(p.src.account.token, p.src.account.id, p.src.deckId, {
        wins: p.wins,
        losses: p.losses,
      }),
  }));
  const done = await pacedWrites(env, jobs);
  st.pushed = done.pushed;
  st.deferred += done.deferred;
  if (done.error !== "") {
    st.error = done.error;
  }
  env.say(
    `Record sync (${st.mode}): ${st.decks} decks, ${st.ok} new on keyforge.cards, ${st.same} same, ` +
      `${st.pushed} written to Master Vault, ${st.kept} conflicts, ${st.unknown} unknown, ` +
      `${st.invalid} invalid, ${st.deferred} later`,
    st.error === "" ? "info" : "warn",
  );
  return st;
};

/** The most characters of a note on kf.c; a longer note is never sent. */
export const maxNote = 5000;

/** The result of the last MV note sync: counts and fixed texts only. */
export interface NotesStatus {
  at: number;
  mode: ConflictMode | "";
  /** The decks whose note the run read from MV. */
  read: number;
  ok: number;
  same: number;
  pushed: number;
  kept: number;
  unknown: number;
  invalid: number;
  deferred: number;
  /** The decks that several MV accounts list: skipped. */
  shared: number;
  /** The person did not turn the note sync on (on keyforge.cards): nothing was read. */
  off: boolean;
  unsupported: boolean;
  /** Why the run did not sync, in plain words, or "". */
  skipped: string;
  error: string;
}

export const emptyNotes = (): NotesStatus => ({
  at: 0,
  mode: "",
  read: 0,
  ok: 0,
  same: 0,
  pushed: 0,
  kept: 0,
  unknown: 0,
  invalid: 0,
  deferred: 0,
  shared: 0,
  off: false,
  unsupported: false,
  skipped: "",
  error: "",
});

export interface NoteDeck {
  deckId: string;
  account: { id: string; token: string };
}

/**
 * SendNotes reads the note of each given deck from MV (one call each pace, doubled on a 429),
 * sends them to kf.c and writes to MV what the answers say. It returns the status and how many
 * of the given decks it took (the cursor moves by that). It makes no MV call unless kf.c says
 * the note sync is on, read again just now. The note text lives in this function only.
 */
export const sendNotes = async (
  env: RecordEnv,
  decks: NoteDeck[],
): Promise<{ status: NotesStatus; taken: number; halt: boolean }> => {
  const st = emptyNotes();
  st.at = env.now();
  const settings = await env.kfc.syncSettings(env.kfcToken);
  if (settings === null) {
    st.unsupported = true;
    return { status: st, taken: 0, halt: true };
  }
  st.mode = settings.conflictMode;
  if (!settings.syncNotes) {
    st.off = true;
    return { status: st, taken: 0, halt: true };
  }
  const have = new Map<string, { src: NoteDeck; id: string | null; text: string }>();
  let taken = 0;
  let stopped = false;
  let busy = false;
  for (const d of decks) {
    if (stopped) {
      break;
    }
    for (let tries = 0; ; tries++) {
      await env.turn();
      try {
        const n = await env.mv.deckNote(d.account.token, d.deckId);
        env.fast();
        have.set(d.deckId, {
          src: d,
          id: n === null ? null : n.id,
          text: n === null ? "" : n.text.trim(),
        });
        taken++;
        break;
      } catch (e) {
        if (e instanceof AuthError) {
          await env.mvAuthFailed(d.account);
          st.error = "Sign in to Master Vault again";
          stopped = true;
          break;
        }
        if (e instanceof HttpError && e.status === 429) {
          env.slow(e.retryAfterMs);
          if (tries + 1 >= writeTries) {
            st.error = "Master Vault is busy: the rest waits for the next run";
            stopped = true;
            busy = true;
            break;
          }
          continue;
        }
        // This deck could not be read: the next round asks again.
        taken++;
        break;
      }
    }
  }
  st.read = have.size;
  const items: { deckId: string; note: string }[] = [];
  for (const [deckId, h] of have) {
    if (h.text.length > maxNote) {
      st.invalid++;
    } else {
      items.push({ deckId, note: h.text });
    }
  }
  const push: { deckId: string; text: string }[] = [];
  const unknown: string[] = [];
  const send = async (
    list: { deckId: string; note: string }[],
    again: boolean,
  ): Promise<boolean> => {
    for (let i = 0; i < list.length; i += batch) {
      const answer = await env.kfc.putMvNotes(env.kfcToken, list.slice(i, i + batch));
      if (answer === null) {
        st.unsupported = true;
        return false;
      }
      if (answer === "off") {
        st.off = true;
        return false;
      }
      st.mode = answer.mode;
      for (const r of answer.results) {
        if (!have.has(r.deckId)) {
          continue;
        }
        if (r.result === "ok") {
          st.ok++;
        } else if (r.result === "same") {
          st.same++;
        } else if (r.result === "kept") {
          st.kept++;
        } else if (r.result === "push") {
          if (r.note !== undefined && r.note.trim() !== "" && r.note.length <= maxNote) {
            push.push({ deckId: r.deckId, text: r.note });
          } else {
            st.invalid++;
          }
        } else if (r.result === "unknown" && !again) {
          unknown.push(r.deckId);
        } else if (r.result === "unknown") {
          st.unknown++;
        } else {
          st.invalid++;
        }
      }
    }
    return true;
  };
  if ((await send(items, false)) && unknown.length > 0) {
    for (let i = 0; i < unknown.length; i += 500) {
      await env.kfc.mine(env.kfcToken, unknown.slice(i, i + 500));
    }
    const again = new Set(unknown);
    await send(
      items.filter((x) => again.has(x.deckId)),
      true,
    );
  }
  const jobs: Job[] = [];
  for (const p of push) {
    const h = have.get(p.deckId);
    if (h !== undefined) {
      jobs.push({
        account: h.src.account,
        run: () => env.mv.setNote(h.src.account.token, h.src.account.id, p.deckId, p.text, h.id),
      });
    }
  }
  const done = await pacedWrites(env, jobs);
  st.pushed = done.pushed;
  st.deferred = done.deferred;
  if (done.error !== "") {
    st.error = done.error;
  }
  if (!st.off && !st.unsupported) {
    env.say(
      `MV note sync (${st.mode}): ${st.read} decks read, ${st.ok} new on keyforge.cards, ${st.same} same, ` +
        `${st.pushed} written to Master Vault, ${st.kept} conflicts, ${st.unknown} unknown, ` +
        `${st.invalid} invalid, ${st.deferred} later`,
      st.error === "" ? "info" : "warn",
    );
  }
  return { status: st, taken, halt: busy || st.off || st.unsupported };
};

/** AddNotes adds the counts of two MV note runs (two accounts of one sync). */
export const addNotes = (a: NotesStatus, b: NotesStatus): NotesStatus => ({
  at: b.at,
  mode: b.mode,
  read: a.read + b.read,
  ok: a.ok + b.ok,
  same: a.same + b.same,
  pushed: a.pushed + b.pushed,
  kept: a.kept + b.kept,
  unknown: a.unknown + b.unknown,
  invalid: a.invalid + b.invalid,
  deferred: a.deferred + b.deferred,
  shared: a.shared + b.shared,
  off: a.off || b.off,
  unsupported: a.unsupported || b.unsupported,
  skipped: a.skipped === "" ? b.skipped : a.skipped,
  error: a.error === "" ? b.error : a.error,
});

/** What the page of the status shows: plain words, no deck, note or token. */
export interface MvSyncStatus {
  /** The last record sync, or null if it never ran. */
  record: RecordStatus | null;
  /** The last MV note sync, or null if it never ran (it is off unless the person opted in). */
  notes: NotesStatus | null;
  /** The lines to show, in plain words, the most important first. */
  lines: string[];
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** When gives the time of a run in the lines, so that an old status is not taken for a new one. */
const when = (at: number): string =>
  at <= 0 ? "" : ` Last run: ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC.`;

/** DescribeRecord gives the plain-word lines of the record status and the note status. */
export const describeRecord = (st: RecordStatus | null, notes: NotesStatus | null): string[] => {
  const lines: string[] = [];
  if (st === null) {
    lines.push("The record sync of Master Vault has not run yet.");
  } else if (st.skipped !== "") {
    lines.push(`Scores: not synced, ${st.skipped}.${when(st.at)}`);
  } else if (st.unsupported) {
    lines.push(
      `keyforge.cards does not support the record sync yet, so no record was sent.${when(st.at)}`,
    );
  } else if (st.unavailable) {
    lines.push(
      "Scores unavailable: Master Vault did not give the casual wins and losses in its deck " +
        `list, so no scores were sent or changed on either site.${when(st.at)}`,
    );
  } else if (st.error !== "" && st.decks === 0) {
    lines.push(`Scores: not synced. ${st.error}.${when(st.at)}`);
  } else {
    lines.push(
      `Scores: ${plural(st.decks, "deck", "decks")} read from Master Vault, ` +
        `${st.ok} new on keyforge.cards, ${st.same} already the same, ` +
        `${st.pushed} written to Master Vault.${when(st.at)}`,
    );
    if (st.kept > 0) {
      lines.push(
        `${plural(st.kept, "deck has", "decks have")} different scores on the two sites. ` +
          "Nothing was changed: pick a winner in the settings on keyforge.cards.",
      );
    }
    if (st.unknown > 0) {
      lines.push(`${plural(st.unknown, "deck is", "decks are")} not yours on keyforge.cards yet.`);
    }
    if (st.invalid > 0) {
      lines.push(`${plural(st.invalid, "deck was", "decks were")} skipped as invalid.`);
    }
    if (st.deferred > 0) {
      lines.push(`${st.deferred} to write to Master Vault at the next sync.`);
    }
    if (st.shared > 0) {
      lines.push(
        `${plural(st.shared, "deck is", "decks are")} in more than one Master Vault account ` +
          "and was skipped: the owner of the scores is not sure.",
      );
    }
    if (st.error !== "") {
      lines.push(st.error + ".");
    }
  }
  if (notes === null) {
    lines.push("Notes: not synced. Turn on the note sync in the settings on keyforge.cards.");
  } else if (notes.skipped !== "") {
    lines.push(`Notes: not synced, ${notes.skipped}.${when(notes.at)}`);
  } else if (notes.off) {
    lines.push(
      `Notes: not synced. Turn on the note sync in the settings on keyforge.cards.${when(notes.at)}`,
    );
  } else if (notes.unsupported) {
    lines.push(`keyforge.cards does not support the note sync yet.${when(notes.at)}`);
  } else if (notes.error !== "" && notes.read === 0) {
    lines.push(`Notes: not synced. ${notes.error}.${when(notes.at)}`);
  } else {
    lines.push(
      `Notes: ${plural(notes.read, "deck", "decks")} read from Master Vault, ` +
        `${notes.ok} new on keyforge.cards, ${notes.same} already the same, ` +
        `${notes.pushed} written to Master Vault` +
        (notes.kept > 0 ? `, ${plural(notes.kept, "conflict", "conflicts")} kept` : "") +
        `.${when(notes.at)}`,
    );
    if (notes.shared > 0) {
      lines.push(
        `${plural(notes.shared, "deck is", "decks are")} in more than one Master Vault account ` +
          "and was skipped.",
      );
    }
    if (notes.error !== "") {
      lines.push(notes.error + ".");
    }
  }
  return lines;
};

/** ReadMvSyncStatus reads the stored results of the last runs (the MV_SYNC_STATUS answer). */
export const readMvSyncStatus = async (store: {
  meta<T>(name: string): Promise<T | undefined>;
}): Promise<MvSyncStatus> => {
  const record = (await store.meta<RecordStatus>("record.status")) ?? null;
  const notes = (await store.meta<NotesStatus>("record.notes")) ?? null;
  return { record, notes, lines: describeRecord(record, notes) };
};
