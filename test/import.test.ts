import { describe, expect, it } from "vite-plus/test";

import { importEngine } from "../src/engine/import.ts";
import { ImportQueue } from "../src/import/queue.ts";
import { AuthError, HttpError } from "../src/http.ts";
import { codeHash } from "../src/scan/code.ts";
import type { Copy } from "../src/scan/queue.ts";
import { type LocateResult, type LocationItem, locKey } from "../src/sites/kfc.ts";
import { MvRateLimit } from "../src/sites/mv.ts";
import { MemoryKV } from "./fakes.ts";

const head =
  "scanned_at,label,position,deck_name,deck_id,deck_code,deck_uuid,mv_id,set_id,is_clone,name_source";
const line = (o: {
  label?: string;
  pos?: string;
  name?: string;
  code?: string;
  mv?: string;
  uuid?: string;
  clone?: string;
}): string =>
  `2024,${o.label ?? "C1"},${o.pos ?? "1"},${o.name ?? "Deck"},,${o.code ?? ""},${o.uuid ?? ""},${o.mv ?? ""},CotA,${o.clone ?? "false"},mv`;
const csv = (...rows: string[]): string => [head, ...rows].join("\r\n") + "\r\n";

/** A deck ID in the shape of a UUID. */
const uid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const runes = (t: string): number => Array.from(t).length;

/**
 * The world behaves like keyforge-decks (internal/server/amasser_locations.go): an item is
 * {deckId, location, clone?: int 0..50}; a clone that is not a number, more than 200 items or a
 * body over 64 KB answer 400; a bad ID, a text over 32 characters or with control characters is
 * invalid; an unknown deck is unknown; IDs are lowercased.
 */
const world = () => {
  const kv = new MemoryKV();
  let t = 0;
  const w = {
    kv,
    known: new Set<string>(),
    codes: new Map<string, string>(),
    writes: [] as LocationItem[][],
    paced: 0,
    lookups: [] as string[],
    mode: "normal" as "normal" | "unsupported" | "down" | "auth",
    limit: 0,
    kfc429: 0,
    retryAfter: null as number | null,
    slept: [] as number[],
    texts: new Map<string, string>(),
    /** A text that makes the whole request a 400, to test the split. */
    poison: "",
    /** Called at the start of each deckForCode call: a test can hold it. */
    hold: null as Promise<void> | null,
    /** The most items that the fake takes in one request (a 400 above it). */
    maxItems: 200,
    /** The time of each locate call. */
    at: [] as number[],
    /** While set, a sleep never ends, like a 10 minute pause. */
    sleepHold: false,
    maxRequests: undefined as number | undefined,
    maxCopyRequests: undefined as number | undefined,
    /** The copies of kf.c (PUT /api/amasser/copies/{id}), with the clone ordinal that the server gave. */
    copies: new Map<string, { copy: Copy; n: number }>(),
    copyCalls: [] as Copy[],
    /** The copies that kf.c holds before the job (a deck: copy, an older scan). */
    held: [] as Copy[],
    /** The decks that mine makes known (the ones that Decks can load). */
    loads: new Set<string>(),
    mined: [] as string[],
    mineCalls: 0,
    mineAt: [] as number[],
    mine429: 0,
    copiesReads: 0,
    copiesFail: false,
    copyAt: [] as number[],
    /** What the copy route answers: a 400, a 429 (count), a network failure, or 401. */
    copyMode: "normal" as "normal" | "refused" | "down" | "auth",
    copy429: 0,
    /** The order of all the kf.c requests: "text" or "copy". */
    order: [] as string[],
  };
  const make = () =>
    new ImportQueue({
      kv,
      paced: (fn) => {
        w.paced++;
        return fn();
      },
      deckForCode: async (code) => {
        w.lookups.push(code);
        if (w.hold !== null) {
          await w.hold;
        }
        if (w.limit > 0) {
          w.limit--;
          throw new MvRateLimit(null);
        }
        const id = w.codes.get(code);
        return id === undefined ? null : { id, name: null };
      },
      mine: (ids) => {
        w.mineCalls++;
        w.mineAt.push(t);
        if (w.mine429 > 0) {
          w.mine429--;
          const e = new HttpError(429, "https://decks.keyforge.cards/x", null);
          e.retryAfterMs = w.retryAfter;
          return Promise.reject(e);
        }
        w.mined.push(...ids);
        // Decks loads a marked deck after a while: the server then knows it.
        for (const id of ids) {
          if (w.loads.has(id)) {
            w.known.add(id);
          }
        }
        return Promise.resolve();
      },
      copies: () => {
        w.copiesReads++;
        if (w.copiesFail) {
          return Promise.reject(new Error("net"));
        }
        return Promise.resolve([...w.held, ...[...w.copies.values()].map((x) => x.copy)]);
      },
      saveCopy: (c) => {
        w.copyCalls.push(c);
        w.copyAt.push(t);
        w.order.push("copy");
        if (w.copy429 > 0) {
          w.copy429--;
          const e = new HttpError(429, "https://decks.keyforge.cards/x", null);
          e.retryAfterMs = w.retryAfter;
          return Promise.reject(e);
        }
        if (w.copyMode === "down") {
          return Promise.reject(new Error("net"));
        }
        if (w.copyMode === "auth") {
          return Promise.reject(new AuthError(401, "https://decks.keyforge.cards/x", null));
        }
        // The server: a scan copy has its hash as ID, a slot is at most 32 characters, trimmed.
        if (
          w.copyMode === "refused" ||
          !/^[0-9a-f]{64}$/.test(c.copyId) ||
          (c.hash !== null && c.hash !== c.copyId) ||
          runes(c.slot ?? "") > 32 ||
          !["owned", "clone"].includes(c.status)
        ) {
          return Promise.reject(new HttpError(400, "https://decks.keyforge.cards/x", null));
        }
        const old = w.copies.get(c.copyId);
        let n = old?.n ?? 0;
        if (c.clone && (old === undefined || old.copy.deckId !== c.deckId || !old.copy.clone)) {
          // The first ordinal that no other copy holds and no text has.
          n = 1;
          while (
            [...w.copies.values()].some((o) => o.copy.deckId === c.deckId && o.n === n) ||
            w.texts.has(locKey(c.deckId ?? "", n))
          ) {
            n++;
          }
        }
        w.copies.set(c.copyId, { copy: c, n });
        if (c.clone && (old === undefined || old.copy.slot !== c.slot)) {
          w.texts.set(locKey(c.deckId ?? "", n), c.slot ?? "");
        } else if (!c.clone && (old === undefined || old.copy.slot !== c.slot)) {
          const slots = [...w.copies.values()]
            .filter((o) => o.copy.deckId === c.deckId && !o.copy.clone && o.copy.slot)
            .map((o) => o.copy.slot as string)
            .sort();
          w.texts.set(locKey(c.deckId ?? ""), slots.join(", "));
        }
        return Promise.resolve();
      },
      locate: (items) => {
        w.order.push("text");
        w.writes.push(items);
        w.at.push(t);
        const raw = items as unknown as { clone?: unknown }[];
        if (
          items.length === 0 ||
          items.length > w.maxItems ||
          JSON.stringify({ items }).length > 64 * 1024 ||
          raw.some((i) => i.clone !== undefined && typeof i.clone !== "number") ||
          items.some((i) => w.poison !== "" && i.location === w.poison)
        ) {
          return Promise.reject(new HttpError(400, "https://decks.keyforge.cards/x", null));
        }
        if (w.kfc429 > 0) {
          w.kfc429--;
          const e = new HttpError(429, "https://decks.keyforge.cards/x", null);
          e.retryAfterMs = w.retryAfter;
          return Promise.reject(e);
        }
        if (w.mode === "down") {
          return Promise.reject(new Error("net"));
        }
        if (w.mode === "auth") {
          return Promise.reject(new AuthError(401, "https://decks.keyforge.cards/x", null));
        }
        const out = new Map<string, LocateResult>();
        for (const i of items) {
          const id = i.deckId.toLowerCase();
          const k = locKey(id, i.clone);
          const clone = i.clone ?? 0;
          if (w.mode === "unsupported") {
            out.set(k, "unsupported");
          } else if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ||
            !Number.isInteger(clone) ||
            clone < 0 ||
            clone > 50 ||
            runes(i.location) > 32 ||
            // eslint-disable-next-line no-control-regex
            /[\u0000-\u001f\u007f-\u009f]/.test(i.location)
          ) {
            out.set(k, "invalid");
          } else if (w.known.has(id)) {
            w.texts.set(k, i.location);
            out.set(k, "ok");
          } else {
            out.set(k, "unknown");
          }
        }
        return Promise.resolve(out);
      },
      now: () => t,
      sleep: (ms) => {
        w.slept.push(ms);
        if (w.sleepHold) {
          return new Promise<void>(() => {});
        }
        t += ms;
        return Promise.resolve();
      },
      ...(w.maxRequests === undefined ? {} : { maxRequests: w.maxRequests }),
      ...(w.maxCopyRequests === undefined ? {} : { maxCopyRequests: w.maxCopyRequests }),
    });
  return { w, make };
};

const stored = (w: { kv: MemoryKV }): string =>
  JSON.stringify(w.kv.data["import.archivist"] ?? null);

describe("the Archivist import", () => {
  it("previews with counts and five rows, a notice, and changes nothing", async () => {
    const { make, w } = world();
    const q = make();
    const r = q.parse(csv(line({ mv: uid(1) }), line({ code: "X1" })), "dash");
    expect(r).toMatchObject({ ok: true, preview: { rows: 2, decks: 2, byCode: 1, invalid: 0 } });
    expect(JSON.stringify(r)).not.toContain("X1");
    expect(r.ok && r.preview.notice).toContain("overwrites the Location text of every deck");
    expect(w.writes).toEqual([]);
    expect(q.parse("nope", "space")).toMatchObject({ ok: false, error: { line: 1 } });
  });

  it("flags texts that kf.c would refuse in the preview: over 32 characters, control and bidi", () => {
    const { make } = world();
    const q = make();
    const r = q.parse(
      csv(
        line({ mv: uid(1), label: "L".repeat(33), pos: "" }),
        line({ mv: uid(2), label: "a\u202eb", pos: "1" }),
        line({ mv: uid(3), label: "Shelf", pos: "1" }),
      ),
      "space",
    );
    expect(r.ok && r.preview.invalid).toBe(2);
    expect(r.ok && r.preview.first.map((f) => f.problem !== "")).toEqual([true, true, false]);
  });

  it("writes the text of the decks that kf.c knows, and lists the rest as skipped", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    const q = make();
    const r = await q.start(
      csv(
        line({ mv: uid(1), label: "C1", pos: "24" }),
        line({ uuid: uid(2), name: "Unknown deck" }),
      ),
      "space",
    );
    expect(r.ok).toBe(true);
    await q.idle();
    expect(w.texts.get(uid(1))).toBe("C1 24");
    const s = q.status();
    expect(s).toMatchObject({ state: "done", total: 2, applied: 1, skipped: 1, pending: 0 });
    expect(s.skippedList[0]).toMatchObject({
      name: "Unknown deck",
      reason: expect.stringContaining("Not in your collection"),
    });
    expect(w.paced).toBe(0);
  });

  it("lowercases a deck ID and skips a value that is not a UUID, with the reason", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    const q = make();
    await q.start(
      csv(
        line({ mv: uid(1).toUpperCase(), label: "A", pos: "1" }),
        line({ mv: "not-a-uuid", name: "Odd" }),
      ),
      "space",
    );
    await q.idle();
    expect(w.writes.flat().map((i) => i.deckId)).toEqual([uid(1)]);
    expect(q.status().skippedList[0]).toMatchObject({ reason: "The deck ID is not a UUID" });
  });

  it("skips a text over 32 characters or with control characters, and lists the reason", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    w.known.add(uid(2));
    const q = make();
    await q.start(
      csv(
        line({ mv: uid(1), label: "L".repeat(20), pos: "P".repeat(20) }),
        line({ mv: uid(2), label: "a\u200bb", pos: "1" }),
      ),
      "space",
    );
    await q.idle();
    expect(w.writes).toEqual([]);
    expect(q.status().skippedList.map((s) => s.reason)).toEqual([
      "The location is longer than 32 characters",
      "The location has control or hidden characters",
    ]);
  });

  it("uses the separator, and the last row of a deck wins", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    const q = make();
    await q.start(
      csv(line({ mv: uid(1), label: "A", pos: "1" }), line({ mv: uid(1), label: "B", pos: "2" })),
      "dash",
    );
    await q.idle();
    expect(w.texts.get(uid(1))).toBe("B-2");
    expect(w.writes.flat()).toHaveLength(1);
  });

  it("finds a code at the MV pace, drops the code, and a later row wins over an earlier one", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    w.known.add(uid(2));
    w.codes.set("CODEA", uid(1));
    w.codes.set("CODEB", uid(2));
    const q = make();
    await q.start(
      csv(
        line({ code: "CODEA", label: "Old", pos: "1" }),
        line({ code: "CODEB", label: "B", pos: "5" }),
        line({ mv: uid(1), label: "New", pos: "9" }),
      ),
      "space",
    );
    await q.idle();
    expect(w.texts.get(uid(1))).toBe("New 9");
    expect(w.texts.get(uid(2))).toBe("B 5");
    expect(w.lookups.sort()).toEqual(["CODEA", "CODEB"]);
    expect(w.paced).toBe(2);
    expect(JSON.stringify([q.status(), w.kv.data])).not.toContain("CODEA");
    expect(q.status()).toMatchObject({ state: "done", applied: 2, skipped: 1 });
  });

  it("sends the ordinal of a clone, one for each clone of a deck, never a boolean", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    const q = make();
    await q.start(
      csv(
        line({ mv: uid(1), label: "Main", pos: "1" }),
        line({ mv: uid(1), clone: "true", label: "K", pos: "1" }),
        line({ mv: uid(1), clone: "true", label: "K", pos: "2" }),
        line({ mv: uid(1), clone: "true", label: "K", pos: "3" }),
      ),
      "space",
    );
    await q.idle();
    expect(w.writes.flat().map((i) => [i.clone ?? 0, i.location])).toEqual([
      [0, "Main 1"],
      [1, "K 1"],
      [2, "K 2"],
      [3, "K 3"],
    ]);
    expect(w.texts.get(locKey(uid(1), 2))).toBe("K 2");
    expect(q.status()).toMatchObject({ state: "done", applied: 4 });
  });

  it("keeps 50 clones of a deck and lists the rest", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    const q = make();
    const rows = Array.from({ length: 52 }, (_, i) =>
      line({ mv: uid(1), clone: "true", label: "K", pos: String(i) }),
    );
    await q.start(csv(...rows), "space");
    await q.idle();
    expect(q.status()).toMatchObject({ state: "done", applied: 50, skipped: 2 });
    expect(q.status().skippedList[0]?.reason).toBe("More than 50 clones of one deck");
  });

  it("skips a clone without its original, and a code that MV does not know", async () => {
    const { make, w } = world();
    const q = make();
    await q.start(csv(line({ code: "NOPE" }), line({ code: "C-CLONE", clone: "true" })), "space");
    await q.idle();
    expect(w.lookups).toEqual(["NOPE"]);
    const reasons = q
      .status()
      .skippedList.map((x) => x.reason)
      .sort();
    expect(reasons).toEqual([
      "A clone without its original deck",
      "Master Vault does not know this code",
    ]);
  });

  it("splits a 400 once into halves, and goes on when the halves are taken", async () => {
    const { make, w } = world();
    w.maxItems = 50;
    const rows = Array.from({ length: 100 }, (_, i) => {
      w.known.add(uid(i + 1));
      return line({ mv: uid(i + 1), pos: String(i + 1) });
    });
    const q = make();
    await q.start(csv(...rows), "space");
    await q.idle();
    expect(q.status()).toMatchObject({ state: "done", applied: 100 });
    expect(w.writes.map((b) => b.length)).toEqual([100, 50, 50]);
  });

  it("stops after one split: 1000 decks that the server refuses cost 3 requests, not 2000", async () => {
    const { make, w } = world();
    w.maxItems = 0;
    const rows = Array.from({ length: 1000 }, (_, i) => line({ mv: uid(i + 1), pos: String(i) }));
    const q = make();
    await q.start(csv(...rows), "space");
    await q.idle();
    expect(w.writes.length).toBeLessThanOrEqual(3);
    expect(q.status()).toMatchObject({
      state: "error",
      message: "keyforge.cards refused the request",
    });
  });

  it("makes its requests at least a second apart", async () => {
    const { make, w } = world();
    const rows = Array.from({ length: 450 }, (_, i) => {
      w.known.add(uid(i + 1));
      return line({ mv: uid(i + 1), pos: String(i) });
    });
    const q = make();
    await q.start(csv(...rows), "space");
    await q.idle();
    expect(w.at).toHaveLength(5);
    for (let i = 1; i < w.at.length; i++) {
      expect((w.at[i] ?? 0) - (w.at[i - 1] ?? 0)).toBeGreaterThanOrEqual(1000);
    }
  });

  it("stops a job that makes more requests than the cap", async () => {
    const { make, w } = world();
    w.maxRequests = 2;
    const rows = Array.from({ length: 450 }, (_, i) => {
      w.known.add(uid(i + 1));
      return line({ mv: uid(i + 1), pos: String(i) });
    });
    const q = make();
    await q.start(csv(...rows), "space");
    await q.idle();
    expect(w.writes).toHaveLength(2);
    expect(q.status()).toMatchObject({
      state: "error",
      message: expect.stringContaining("Too many requests"),
    });
  });

  it("keeps the last row of a deck when one row has the ID and an earlier row has the code", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    w.codes.set("CODEX", uid(1));
    const rows = [line({ code: "CODEX", label: "EARLY", pos: "1" })];
    for (let i = 2; i <= 102; i++) {
      const id = i === 102 ? 1 : i;
      w.known.add(uid(id));
      rows.push(line({ mv: uid(id), label: "L", pos: String(i) }));
    }
    const q = make();
    await q.start(csv(...rows), "space");
    await q.idle();
    expect(w.texts.get(uid(1))).toBe("L 102");
    expect(q.status().state).toBe("done");
  });

  it("cancels 30000 decks that wait for their codes in a moment", async () => {
    const { make, w } = world();
    w.hold = new Promise<void>(() => {});
    const rows = Array.from({ length: 30_000 }, (_, i) =>
      line({ code: `C${i}`, pos: String((i % 99) + 1) }),
    );
    const q = make();
    const r = await q.start(csv(...rows), "space");
    expect(r.ok).toBe(true);
    const t0 = performance.now();
    await q.cancel();
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(stored(w)).not.toContain('"c"');
  }, 60_000);

  it("ends a long pause at once on a cancel, and the next job runs", async () => {
    const { make, w } = world();
    w.known.add(uid(2));
    w.known.add(uid(1));
    w.kfc429 = 1;
    w.retryAfter = 600_000;
    w.sleepHold = true;
    const q = make();
    await q.start(csv(line({ mv: uid(1) })), "space");
    await new Promise((r) => setTimeout(r, 10));
    expect(w.slept.some((ms) => ms >= 600_000)).toBe(true);
    await q.cancel();
    w.sleepHold = false;
    const b = await q.start(csv(line({ mv: uid(2), label: "B", pos: "2" })), "space");
    expect(b.ok).toBe(true);
    await q.idle();
    expect(w.texts.get(uid(2))).toBe("B 2");
    expect(q.status()).toMatchObject({ state: "done", applied: 1 });
  });

  it("tries a staged job again when the extension starts, after a server that was too old", async () => {
    const { make, w } = world();
    w.mode = "unsupported";
    w.known.add(uid(1));
    const q = make();
    await q.start(csv(line({ mv: uid(1), label: "S", pos: "1" })), "space");
    await q.idle();
    expect(q.status()).toMatchObject({ state: "needs-newer", pending: 1 });
    expect(q.status().message).toContain("tries again when it starts");
    w.mode = "normal";
    const again = make();
    await again.load();
    await again.idle();
    expect(again.status()).toMatchObject({ state: "done", applied: 1 });
    expect(w.texts.get(uid(1))).toBe("S 1");
  });

  it("keeps a request under 64 KB and 200 items", async () => {
    const { make, w } = world();
    const rows = Array.from({ length: 250 }, (_, i) => {
      w.known.add(uid(i + 1));
      return line({ mv: uid(i + 1), label: "B", pos: String(i) });
    });
    const q = make();
    await q.start(csv(...rows), "space");
    await q.idle();
    for (const b of w.writes) {
      expect(b.length).toBeLessThanOrEqual(200);
      expect(JSON.stringify({ items: b }).length).toBeLessThan(64 * 1024);
    }
    expect(q.status()).toMatchObject({ state: "done", applied: 250 });
  });

  it("slows down on an MV 429 and goes on", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    w.codes.set("CODEA", uid(1));
    w.limit = 2;
    const q = make();
    await q.start(csv(line({ code: "CODEA" })), "space");
    await q.idle();
    expect(w.lookups).toHaveLength(3);
    expect(q.status()).toMatchObject({ state: "done", applied: 1 });
  });

  it("keeps the texts staged and says so on a server without the route", async () => {
    const { make, w } = world();
    w.mode = "unsupported";
    w.known.add(uid(1));
    const q = make();
    await q.start(csv(line({ mv: uid(1) }), line({ mv: uid(2) })), "space");
    await q.idle();
    expect(q.status()).toMatchObject({ state: "needs-newer", applied: 0, pending: 2 });
    expect(q.status().message).toContain("newer Decks");
    expect(stored(w)).toContain("C1 1");
  });

  it("stops with a message when kf.c is down or the sign-in is gone", async () => {
    const a = world();
    a.w.mode = "down";
    const qa = a.make();
    await qa.start(csv(line({ mv: uid(1) })), "space");
    await qa.idle();
    expect(qa.status()).toMatchObject({
      state: "error",
      message: "Could not reach keyforge.cards",
    });
    const b = world();
    b.w.mode = "auth";
    const qb = b.make();
    await qb.start(csv(line({ mv: uid(1) })), "space");
    await qb.idle();
    expect(qb.status().message).toContain("Sign in");
  });

  it("goes on after a worker stop: the second worker makes its own calls from the stored job", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    w.codes.set("CODEA", uid(1));
    let release = () => {};
    w.hold = new Promise<void>((r) => (release = r));
    const first = make();
    await first.start(csv(line({ code: "CODEA" })), "space");
    await new Promise((r) => setTimeout(r, 5));
    // The first worker waits in its MV call: the stored job still has the code and is running.
    expect(w.lookups).toEqual(["CODEA"]);
    expect(JSON.parse(stored(w))).toMatchObject({ state: "running", items: [{ c: "CODEA" }] });
    w.hold = null;
    const second = make();
    await second.load();
    await second.idle();
    expect(w.lookups).toEqual(["CODEA", "CODEA"]);
    expect(second.status()).toMatchObject({ state: "done", applied: 1 });
    expect(w.texts.get(uid(1))).toBe("C1 1");
    release();
    await first.idle();
  });

  it("starts a new job after a cancel while the step of the old one is on its way", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    w.known.add(uid(2));
    w.codes.set("CODEA", uid(1));
    let release = () => {};
    w.hold = new Promise<void>((r) => (release = r));
    const q = make();
    await q.start(csv(line({ code: "CODEA" })), "space");
    await new Promise((r) => setTimeout(r, 5));
    await q.cancel();
    w.hold = null;
    const b = await q.start(csv(line({ mv: uid(2), label: "B", pos: "2" })), "space");
    expect(b.ok).toBe(true);
    release();
    await q.idle();
    expect(q.status()).toMatchObject({ state: "done", applied: 1 });
    expect(w.texts.get(uid(2))).toBe("B 2");
  });

  it("keeps no deck code in the storage when the job ends in an error, needs a newer Decks, or is cancelled", async () => {
    const rows = csv(line({ mv: uid(1) }), line({ code: "SECRETA" }), line({ code: "SECRETB" }));
    // An error of kf.c.
    const a = world();
    a.w.mode = "down";
    a.w.codes.set("SECRETA", uid(5));
    const qa = a.make();
    await qa.start(rows, "space");
    await qa.idle();
    expect(qa.status().state).toBe("error");
    expect(stored(a.w)).not.toContain("SECRET");
    expect(qa.status().skippedList.some((s) => s.reason.includes("Not found"))).toBe(true);
    // A server that is too old.
    const b = world();
    b.w.mode = "unsupported";
    const qb = b.make();
    await qb.start(rows, "space");
    await qb.idle();
    expect(qb.status().state).toBe("needs-newer");
    expect(stored(b.w)).not.toContain("SECRET");
    // A cancel while running, and a cancel after the job ended in an error.
    const c = world();
    c.w.hold = new Promise<void>(() => {});
    const qc = c.make();
    await qc.start(rows, "space");
    await new Promise((r) => setTimeout(r, 5));
    expect(stored(c.w)).toContain("SECRET");
    await qc.cancel();
    expect(stored(c.w)).not.toContain("SECRET");
    // A job of an older build that ended with codes in the storage: load wipes them.
    const d = world();
    d.w.kv.data["import.archivist"] = {
      id: 1,
      state: "error",
      items: [{ i: 2, c: "SECRETC", l: "A 1", n: "x" }],
      seen: {},
      total: 1,
      applied: 0,
      skipped: [],
      skippedCount: 0,
      message: "",
    };
    await d.make().load();
    expect(stored(d.w)).not.toContain("SECRET");
  });

  it("forgets the job and its codes on a reset", async () => {
    const { make, w } = world();
    w.hold = new Promise<void>(() => {});
    const q = make();
    await q.start(csv(line({ code: "SECRETA" })), "space");
    await new Promise((r) => setTimeout(r, 5));
    expect(stored(w)).toContain("SECRETA");
    await q.reset();
    expect(w.kv.data["import.archivist"]).toBeUndefined();
    expect(q.status().state).toBe("none");
  });

  it("fails the start with a clear error when the storage is full, and keeps the old job", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    const q = make();
    await q.start(csv(line({ mv: uid(1) })), "space");
    await q.idle();
    const before = q.status();
    const real = w.kv.set.bind(w.kv);
    w.kv.set = () => Promise.reject(new Error("QUOTA_BYTES quota exceeded"));
    const r = await q.start(csv(line({ mv: uid(2) })), "space");
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringContaining("room") } });
    expect(q.status()).toEqual(before);
    w.kv.set = real;
  });

  it("refuses a file that would not fit in the storage", async () => {
    const { make } = world();
    const q = make();
    // Each deck keeps about 150 characters: a file of 50 000 decks would pass the limit.
    const rows = Array.from({ length: 36_000 }, (_, i) =>
      line({ mv: uid(i + 1), name: "N".repeat(60), label: "B", pos: String(i) }),
    );
    const text = csv(...rows);
    const r = await q.start(text, "space");
    expect(r).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("too many decks") },
    });
    expect(q.status().state).toBe("none");
  });

  it("reports a bad file with its line and starts nothing", async () => {
    const { make, w } = world();
    const q = make();
    expect(await q.start(`${head}\n1,2\n`, "space")).toMatchObject({
      ok: false,
      error: { line: 2 },
    });
    expect(q.status().state).toBe("none");
    expect(w.kv.data["import.archivist"]).toBeUndefined();
  });

  it("writes whole batches of 100, not one request for each deck", async () => {
    const { make, w } = world();
    const rows = Array.from({ length: 250 }, (_, i) => {
      w.known.add(uid(i + 1));
      return line({ mv: uid(i + 1), pos: String(i) });
    });
    const q = make();
    await q.start(csv(...rows), "space");
    await q.idle();
    expect(w.writes.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(q.status()).toMatchObject({ state: "done", applied: 250 });
  });

  it("batches the decks that a code resolved, with the decks that have an ID", async () => {
    const { make, w } = world();
    for (const n of [1, 2, 3, 4]) {
      w.known.add(uid(n));
    }
    w.codes.set("C1", uid(3));
    w.codes.set("C2", uid(4));
    const q = make();
    await q.start(
      csv(line({ mv: uid(1) }), line({ mv: uid(2) }), line({ code: "C1" }), line({ code: "C2" })),
      "space",
    );
    await q.idle();
    expect(w.writes.length).toBeLessThanOrEqual(2);
    expect(q.status()).toMatchObject({ state: "done", applied: 4 });
  });

  it("honours Retry-After of a 429, and does not count it as a failure", async () => {
    const { make, w } = world();
    w.known.add(uid(1));
    w.kfc429 = 2;
    w.retryAfter = 90_000;
    const q = make();
    await q.start(csv(line({ mv: uid(1) })), "space");
    await q.idle();
    expect(w.slept.filter((ms) => ms >= 90_000)).toHaveLength(2);
    expect(q.status()).toMatchObject({ state: "done", applied: 1 });
  });

  it("stops with a message after repeated 429s", async () => {
    const { make, w } = world();
    w.kfc429 = 100;
    const q = make();
    await q.start(csv(line({ mv: uid(1) })), "space");
    await q.idle();
    expect(w.writes).toHaveLength(6);
    expect(q.status()).toMatchObject({
      state: "error",
      message: "keyforge.cards is busy. Try again later",
    });
  });

  it("checks what the page sends", async () => {
    const { make } = world();
    const e = importEngine(make());
    await expect(e.parse(5)).rejects.toThrow("bad request");
    await expect(e.parse("x", "tab")).rejects.toThrow("bad request");
    await expect(e.start("x".repeat(6 * 1024 * 1024))).rejects.toThrow("bad request");
    expect(await e.parse(csv(line({ mv: uid(1) })))).toMatchObject({ ok: true });
    expect(await e.status()).toMatchObject({ state: "none" });
    expect(await e.cancel()).toMatchObject({ state: "none" });
  });

  describe("the copy with the code hash", () => {
    const codeA = "ABCDE-FGHJK-LMNPQ";
    const codeB = "BCDEF-GHJKL-MNPQR";
    const cloneCode = "CDEFG-HJKLM-NPQRS";

    it("stores a copy for a row with an ID and a code: hash, deck, text as the slot", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA, label: "C1", pos: "24" })), "space");
      await q.idle();
      const hash = await codeHash(codeA);
      expect(w.copyCalls).toHaveLength(1);
      expect(w.copyCalls[0]).toMatchObject({
        copyId: hash,
        hash,
        deckId: uid(1),
        slot: "C1 24",
        status: "owned",
        clone: false,
        history: [{ slot: "C1 24", status: "owned" }],
      });
      expect(w.texts.get(locKey(uid(1)))).toBe("C1 24");
      expect(q.status()).toMatchObject({ state: "done", applied: 1, pending: 0, message: "" });
    });

    it("finds the deck of a code first, then stores the copy; the code is never stored or sent", async () => {
      const { make, w } = world();
      w.known.add(uid(2));
      w.codes.set(codeA, uid(2));
      const q = make();
      await q.start(csv(line({ code: codeA })), "space");
      await q.idle();
      const hash = await codeHash(codeA);
      expect(w.copyCalls[0]).toMatchObject({ copyId: hash, deckId: uid(2) });
      expect(JSON.stringify(w.copyCalls)).not.toContain(codeA);
      expect(JSON.stringify(w.writes)).not.toContain(codeA);
      expect(stored(w)).not.toContain(codeA);
      expect(JSON.stringify(q.status())).not.toContain(codeA);
    });

    it("keeps the hash, not the code, while the job waits", async () => {
      const { make, w } = world();
      w.sleepHold = true;
      w.kfc429 = 100;
      w.known.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA })), "space");
      await new Promise((r) => setTimeout(r, 5));
      const hash = await codeHash(codeA);
      expect(stored(w)).toContain(hash);
      expect(stored(w)).not.toContain(codeA);
      await q.cancel();
    });

    it("stores no copy for a row that has only an ID, or a code that is not a deck code", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      w.known.add(uid(3));
      const q = make();
      await q.start(csv(line({ mv: uid(1) }), line({ mv: uid(3), code: "X1" })), "space");
      await q.idle();
      expect(w.copyCalls).toEqual([]);
      expect(q.status()).toMatchObject({ state: "done", applied: 2 });
    });

    it("stores no copy for a deck that kf.c does not have", async () => {
      const { make, w } = world();
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA })), "space");
      await q.idle();
      expect(w.copyCalls).toEqual([]);
      expect(q.status()).toMatchObject({ state: "done", applied: 0, skipped: 1 });
    });

    it("writes the text first, then the copy, with the same text: no fight", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA, label: "B2", pos: "5" })), "space");
      await q.idle();
      expect(w.order).toEqual(["text", "copy"]);
      // The server derives the main text from the slots of the copies: the same text.
      expect(w.texts.get(locKey(uid(1)))).toBe("B2 5");
      expect(w.copyCalls[0]?.slot).toBe("B2 5");
    });

    it("writes a clone by its copy only, so that the text is not there twice", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      const q = make();
      await q.start(
        csv(
          line({ mv: uid(1), code: codeA, label: "C1", pos: "1" }),
          line({ mv: uid(1), code: `C-${cloneCode}`, clone: "true", label: "D2", pos: "3" }),
        ),
        "space",
      );
      await q.idle();
      const clone = w.copyCalls.find((c) => c.clone);
      expect(clone).toMatchObject({
        copyId: await codeHash(cloneCode),
        deckId: uid(1),
        slot: "D2 3",
        status: "clone",
      });
      const cloneTexts = [...w.texts.keys()].filter((k) => k.includes("#"));
      expect(cloneTexts).toEqual([locKey(uid(1), 1)]);
      expect(w.texts.get(locKey(uid(1), 1))).toBe("D2 3");
      expect(w.writes.flat().some((x) => x.clone !== undefined)).toBe(false);
      expect(q.status()).toMatchObject({ state: "done", applied: 2, pending: 0 });
    });

    it("a clone without a code still goes by the text route", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1), clone: "true", label: "D2", pos: "3" })), "space");
      await q.idle();
      expect(w.copyCalls).toEqual([]);
      expect(w.writes.flat()).toEqual([{ deckId: uid(1), location: "D2 3", clone: 1 }]);
    });

    it("importing the same file again changes nothing", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      const file = csv(
        line({ mv: uid(1), code: codeA, label: "C1", pos: "1" }),
        line({ mv: uid(1), code: `C-${cloneCode}`, clone: "true", label: "D2", pos: "3" }),
      );
      const q = make();
      await q.start(file, "space");
      await q.idle();
      const texts = new Map(w.texts);
      await q.start(file, "space");
      await q.idle();
      expect(new Map(w.texts)).toEqual(texts);
      expect(w.copies.size).toBe(2);
    });

    it("makes all its requests at least a second apart, texts and copies", async () => {
      const { make, w } = world();
      for (let i = 1; i <= 3; i++) {
        w.known.add(uid(i));
      }
      const q = make();
      const codes = [codeA, codeB, cloneCode];
      await q.start(csv(...codes.map((c, i) => line({ mv: uid(i + 1), code: c }))), "space");
      await q.idle();
      const at = [...w.at, ...w.copyAt].sort((a, b) => a - b);
      expect(w.copyCalls).toHaveLength(3);
      for (let i = 1; i < at.length; i++) {
        expect((at[i] as number) - (at[i - 1] as number)).toBeGreaterThanOrEqual(1000);
      }
    });

    it("keeps the texts when kf.c does not take the copies, and says so", async () => {
      const { make, w } = world();
      w.copyMode = "down";
      w.known.add(uid(1));
      w.known.add(uid(2));
      const q = make();
      await q.start(
        csv(line({ mv: uid(1), code: codeA }), line({ mv: uid(2), code: codeB })),
        "space",
      );
      await q.idle();
      expect(q.status()).toMatchObject({
        state: "done",
        applied: 2,
        pending: 0,
        message: expect.stringContaining("not saved for a quick lookup"),
      });
      // No more copy requests after the switch-off: 3 failures on the first deck.
      expect(w.copyCalls).toHaveLength(3);
      expect(w.texts.size).toBe(2);
    });

    it("a clone goes by the text route when the copies are off", async () => {
      const { make, w } = world();
      w.copyMode = "down";
      w.known.add(uid(1));
      const q = make();
      await q.start(
        csv(line({ mv: uid(1), code: `C-${cloneCode}`, clone: "true", label: "D2", pos: "3" })),
        "space",
      );
      await q.idle();
      expect(w.writes.flat()).toEqual([{ deckId: uid(1), location: "D2 3", clone: 1 }]);
      expect(q.status()).toMatchObject({ state: "done", applied: 1, pending: 0 });
    });

    it("a refused copy is no failure of the job", async () => {
      const { make, w } = world();
      w.copyMode = "refused";
      w.known.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA })), "space");
      await q.idle();
      expect(q.status()).toMatchObject({ state: "done", applied: 1, pending: 0 });
      expect(q.status().message).toContain("not saved");
    });

    it("a refused clone copy is a skipped row", async () => {
      const { make, w } = world();
      w.copyMode = "refused";
      w.known.add(uid(1));
      const q = make();
      await q.start(
        csv(line({ mv: uid(1), code: `C-${cloneCode}`, clone: "true", label: "D2", pos: "3" })),
        "space",
      );
      await q.idle();
      expect(q.status()).toMatchObject({ state: "done", applied: 0, skipped: 1 });
    });

    it("waits after a 429 of the copy route and goes on", async () => {
      const { make, w } = world();
      w.copy429 = 1;
      w.retryAfter = 45_000;
      w.known.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA })), "space");
      await q.idle();
      expect(w.slept.some((ms) => ms >= 45_000)).toBe(true);
      expect(w.copies.size).toBe(1);
      expect(q.status()).toMatchObject({ state: "done", message: "" });
    });

    it("stops the job when the sign-in to kf.c is lost", async () => {
      const { make, w } = world();
      w.copyMode = "auth";
      w.known.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA })), "space");
      await q.idle();
      expect(q.status()).toMatchObject({
        state: "error",
        message: "Sign in to keyforge.cards again",
      });
      expect(stored(w)).not.toContain(codeA);
    });

    it("has its own cap of copy requests: the texts go on", async () => {
      const { make, w } = world();
      w.maxCopyRequests = 1;
      w.known.add(uid(1));
      w.known.add(uid(2));
      const q = make();
      await q.start(
        csv(line({ mv: uid(1), code: codeA }), line({ mv: uid(2), code: codeB })),
        "space",
      );
      await q.idle();
      expect(w.copyCalls).toHaveLength(1);
      expect(q.status()).toMatchObject({ state: "done", applied: 2, pending: 0 });
      expect(q.status().message).toContain("not saved");
    });

    const heldCopy = (o: Partial<Copy>): Copy => ({
      copyId: "deck:" + uid(1),
      hash: null,
      deckId: uid(1),
      slot: "A105",
      status: "owned",
      clone: false,
      history: [{ at: 5, slot: "A105", status: "owned" }],
      dirty: false,
      ...o,
    });

    it("stores no second main copy for a deck that a deck: copy holds, so the text stays", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      w.held.push(heldCopy({}));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA, label: "Shelf", pos: "3" })), "space");
      await q.idle();
      expect(w.copyCalls).toEqual([]);
      expect(w.texts.get(locKey(uid(1)))).toBe("Shelf 3");
      expect(q.status()).toMatchObject({ state: "done", applied: 1, pending: 0 });
    });

    it("leaves a copy that exists as it is: no one-entry history over its own", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      w.held.push(
        heldCopy({
          copyId: await codeHash(codeA),
          hash: await codeHash(codeA),
          history: [
            { at: 1, slot: "A1", status: "owned" },
            { at: 2, slot: "A105", status: "owned" },
          ],
        }),
      );
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA, label: "Shelf", pos: "3" })), "space");
      await q.idle();
      expect(w.copyCalls).toEqual([]);
      expect(q.status()).toMatchObject({ state: "done", applied: 1, message: "" });
    });

    it("stores no copy for a deck with a main copy that has no slot either: it may be filed later", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      w.held.push(heldCopy({ slot: null }));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA, label: "Shelf", pos: "3" })), "space");
      await q.idle();
      expect(w.copyCalls).toEqual([]);
      expect(w.texts.get(locKey(uid(1)))).toBe("Shelf 3");
    });

    it("still stores the copy when the deck has only a clone copy", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      w.known.add(uid(2));
      w.held.push(
        heldCopy({ copyId: "x".repeat(64), deckId: uid(2), clone: true, status: "clone" }),
      );
      const q = make();
      await q.start(
        csv(line({ mv: uid(1), code: codeA }), line({ mv: uid(2), code: codeB })),
        "space",
      );
      await q.idle();
      expect(new Set(w.copyCalls.map((c) => c.deckId))).toEqual(new Set([uid(1), uid(2)]));
    });

    it("skips a clone whose copy exists, and reads the copies once for the job", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      w.held.push(
        heldCopy({
          copyId: await codeHash(cloneCode),
          hash: await codeHash(cloneCode),
          clone: true,
          status: "clone",
          deckId: uid(1),
        }),
      );
      const q = make();
      await q.start(
        csv(
          line({ mv: uid(1), code: codeA, label: "C1", pos: "1" }),
          line({ mv: uid(1), code: `C-${cloneCode}`, clone: "true", label: "D2", pos: "3" }),
          line({ mv: uid(1), code: `C-${codeB}`, clone: "true", label: "D2", pos: "4" }),
        ),
        "space",
      );
      await q.idle();
      expect(w.copiesReads).toBe(1);
      expect(q.status()).toMatchObject({ state: "done", skipped: 1 });
      expect(q.status().skippedList[0]?.reason).toContain("clone");
      // The new clone still gets a copy; kf.c gives it a free ordinal.
      expect(w.copyCalls.map((c) => c.clone).sort((a, b) => Number(a) - Number(b))).toEqual([
        false,
        true,
      ]);
    });

    it("goes on without copies when kf.c cannot be read, and says so", async () => {
      const { make, w } = world();
      w.copiesFail = true;
      w.known.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1), code: codeA })), "space");
      await q.idle();
      expect(w.copyCalls).toEqual([]);
      expect(q.status()).toMatchObject({ state: "done", applied: 1 });
      expect(q.status().message).toContain("not saved");
    });

    it("marks a deck that kf.c does not know as mine, and writes its text when it is loaded", async () => {
      const { make, w } = world();
      w.loads.add(uid(1));
      w.codes.set(codeA, uid(1));
      const q = make();
      await q.start(csv(line({ code: codeA, label: "C1", pos: "2" })), "space");
      await q.idle();
      expect(w.mined).toEqual([uid(1)]);
      expect(w.writes).toHaveLength(2);
      // The second write is at least a minute after the first.
      expect((w.at[1] ?? 0) - (w.at[0] ?? 0)).toBeGreaterThanOrEqual(60_000);
      expect(w.texts.get(locKey(uid(1)))).toBe("C1 2");
      expect(w.copyCalls[0]).toMatchObject({ deckId: uid(1), slot: "C1 2" });
      expect(q.status()).toMatchObject({ state: "done", applied: 1, skipped: 0, pending: 0 });
    });

    it("gives up after three tries when the deck never loads, and lists it", async () => {
      const { make, w } = world();
      const q = make();
      await q.start(csv(line({ mv: uid(1), label: "C1", pos: "2" })), "space");
      await q.idle();
      expect(w.writes).toHaveLength(4);
      expect(w.mined).toEqual([uid(1), uid(1), uid(1)]);
      expect(q.status()).toMatchObject({ state: "done", applied: 0, skipped: 1 });
      expect(q.status().skippedList[0]?.reason).toContain("Not in your collection");
    });

    it("ends the wait for a deck to load when the import is cancelled", async () => {
      const { make, w } = world();
      w.known.add(uid(3));
      w.sleepHold = true;
      const q = make();
      await q.start(csv(line({ mv: uid(1) }), line({ mv: uid(2) }), line({ mv: uid(3) })), "space");
      await new Promise((r) => setTimeout(r, 10));
      await q.cancel();
      expect(q.status()).toMatchObject({ state: "cancelled", pending: 0 });
    });

    it("marks a deck of a code from the lookup of the code, and not a row whose ID and code both came from the file", async () => {
      const { make, w } = world();
      w.codes.set(codeA, uid(1));
      w.loads.add(uid(1));
      w.loads.add(uid(2));
      const q = make();
      await q.start(
        csv(
          // An ID and a code that may contradict each other: not marked, listed as skipped.
          line({ mv: uid(2), code: codeB, label: "D1", pos: "1" }),
          // A code only: the deck of the lookup is marked.
          line({ code: codeA, label: "C1", pos: "2" }),
        ),
        "space",
      );
      await q.idle();
      expect(w.mined).toEqual([uid(1)]);
      expect(q.status()).toMatchObject({ state: "done", applied: 1, skipped: 1 });
      expect(q.status().skippedList[0]?.reason).toContain("Not in your collection");
      // A row with an ID and no code is marked as before.
      const b = world();
      b.w.loads.add(uid(3));
      const qb = b.make();
      await qb.start(csv(line({ mv: uid(3) })), "space");
      await qb.idle();
      expect(b.w.mined).toEqual([uid(3)]);
      expect(qb.status()).toMatchObject({ state: "done", applied: 1 });
    });

    it("counts each mine request against the cap of requests", async () => {
      const { make, w } = world();
      w.maxRequests = 3;
      const q = make();
      await q.start(csv(line({ mv: uid(1) })), "space");
      await q.idle();
      // write, mine, write, mine: the fourth request is over the cap.
      expect(q.status()).toMatchObject({ state: "error" });
      expect(q.status().message).toContain("Too many requests");
      expect(w.writes.length + w.mineCalls).toBe(3);
    });

    it("waits for the Retry-After of a 429 on mine, and gives up after three", async () => {
      const { make, w } = world();
      w.mine429 = 1;
      w.retryAfter = 120_000;
      w.loads.add(uid(1));
      const q = make();
      await q.start(csv(line({ mv: uid(1) })), "space");
      await q.idle();
      expect(w.mineCalls).toBe(2);
      expect((w.mineAt[1] ?? 0) - (w.mineAt[0] ?? 0)).toBeGreaterThanOrEqual(120_000);
      expect(q.status()).toMatchObject({ state: "done", applied: 1 });
      const c = world();
      c.w.mine429 = 100;
      const qc = c.make();
      await qc.start(csv(line({ mv: uid(2) })), "space");
      await qc.idle();
      expect(c.w.mineCalls).toBeLessThanOrEqual(3 * 3);
      expect(qc.status().state).toBe("done");
    });

    it("a cancel while the copies wait leaves no code and no pending deck", async () => {
      const { make, w } = world();
      w.known.add(uid(1));
      w.known.add(uid(2));
      const q = make();
      w.sleepHold = true;
      await q.start(
        csv(line({ mv: uid(1), code: codeA }), line({ mv: uid(2), code: codeB })),
        "space",
      );
      await new Promise((r) => setTimeout(r, 5));
      await q.cancel();
      expect(q.status()).toMatchObject({ state: "cancelled", pending: 0 });
      expect(stored(w)).not.toContain(codeA);
      expect(stored(w)).not.toContain(codeB);
    });
  });
});
