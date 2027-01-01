import { describe, expect, it } from "vite-plus/test";

import { importEngine } from "../src/engine/import.ts";
import { ImportQueue } from "../src/import/queue.ts";
import { AuthError, HttpError } from "../src/http.ts";
import type { LocateResult, LocationItem } from "../src/sites/kfc.ts";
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
    clones: new Map<string, string>(),
  };
  const make = () =>
    new ImportQueue({
      kv,
      paced: (fn) => {
        w.paced++;
        return fn();
      },
      deckForCode: (code) => {
        w.lookups.push(code);
        if (w.limit > 0) {
          w.limit--;
          return Promise.reject(new MvRateLimit(null));
        }
        const id = w.codes.get(code);
        return Promise.resolve(id === undefined ? null : { id, name: null });
      },
      locate: (items) => {
        w.writes.push(items);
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
          if (w.mode === "unsupported") {
            out.set(i.deckId, "unsupported");
          } else if (w.known.has(i.deckId)) {
            (i.clone === true ? w.clones : w.texts).set(i.deckId, i.location);
            out.set(i.deckId, "ok");
          } else {
            out.set(i.deckId, "unknown");
          }
        }
        return Promise.resolve(out);
      },
      now: () => t,
      sleep: (ms) => {
        w.slept.push(ms);
        t += ms;
        return Promise.resolve();
      },
    });
  return { w, make };
};

describe("the Archivist import", () => {
  it("previews with counts and five rows, and changes nothing", async () => {
    const { make, w } = world();
    const q = make();
    const r = q.parse(csv(line({ mv: "a" }), line({ code: "X1" })), "dash");
    expect(r).toMatchObject({ ok: true, preview: { rows: 2, decks: 2, byCode: 1 } });
    expect(JSON.stringify(r)).not.toContain("X1");
    expect(w.writes).toEqual([]);
    expect(q.parse("nope", "space")).toMatchObject({ ok: false, error: { line: 1 } });
  });

  it("writes the text of the decks that kf.c knows, and lists the rest as skipped", async () => {
    const { make, w } = world();
    w.known.add("a");
    const q = make();
    const r = await q.start(
      csv(line({ mv: "a", label: "C1", pos: "24" }), line({ uuid: "b", name: "Unknown deck" })),
      "space",
    );
    expect(r.ok).toBe(true);
    await q.idle();
    expect(w.texts.get("a")).toBe("C1 24");
    const s = q.status();
    expect(s).toMatchObject({ state: "done", total: 2, applied: 1, skipped: 1, pending: 0 });
    expect(s.skippedList[0]).toMatchObject({
      name: "Unknown deck",
      reason: expect.stringContaining("Not in your collection"),
    });
    expect(w.paced).toBe(0);
  });

  it("uses the separator, and the last row of a deck wins", async () => {
    const { make, w } = world();
    w.known.add("a");
    const q = make();
    await q.start(
      csv(line({ mv: "a", label: "A", pos: "1" }), line({ mv: "a", label: "B", pos: "2" })),
      "dash",
    );
    await q.idle();
    expect(w.texts.get("a")).toBe("B-2");
    expect(w.writes.flat()).toHaveLength(1);
  });

  it("finds a code at the MV pace, drops the code, and a later row wins over an earlier one", async () => {
    const { make, w } = world();
    w.known.add("a");
    w.known.add("b");
    w.codes.set("CODEA", "a");
    w.codes.set("CODEB", "b");
    const q = make();
    // Row 1 has a code that finds deck a; row 3 has the ID of a. Row 3 is later: it wins.
    await q.start(
      csv(
        line({ code: "CODEA", label: "Old", pos: "1" }),
        line({ code: "CODEB", label: "B", pos: "5" }),
        line({ mv: "a", label: "New", pos: "9" }),
      ),
      "space",
    );
    await q.idle();
    expect(w.texts.get("a")).toBe("New 9");
    expect(w.texts.get("b")).toBe("B 5");
    expect(w.lookups.sort()).toEqual(["CODEA", "CODEB"]);
    expect(w.paced).toBe(2);
    expect(JSON.stringify([q.status(), w.kv.data])).not.toContain("CODEA");
    expect(q.status()).toMatchObject({ state: "done", applied: 2, skipped: 1 });
  });

  it("skips a code that MV does not know and a clone without an original", async () => {
    const { make, w } = world();
    w.known.add("a");
    const q = make();
    await q.start(
      csv(
        line({ code: "NOPE" }),
        line({ code: "C-CLONE", clone: "true" }),
        line({ mv: "a", clone: "true", label: "K", pos: "1" }),
      ),
      "space",
    );
    await q.idle();
    expect(w.clones.get("a")).toBe("K 1");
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

  it("backs off on a 429 of MV and goes on", async () => {
    const { make, w } = world();
    w.known.add("a");
    w.codes.set("CODEA", "a");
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
    const q = make();
    await q.start(csv(line({ mv: "a" }), line({ mv: "b" })), "space");
    await q.idle();
    expect(q.status()).toMatchObject({ state: "needs-newer", applied: 0, pending: 2 });
    expect(q.status().message).toContain("newer Decks");
    expect(JSON.stringify(w.kv.data["import.archivist"])).toContain("C1 1");
  });

  it("stops with a message when kf.c is down or the sign-in is gone", async () => {
    const a = world();
    a.w.mode = "down";
    const qa = a.make();
    await qa.start(csv(line({ mv: "a" })), "space");
    await qa.idle();
    expect(qa.status()).toMatchObject({
      state: "error",
      message: "Could not reach keyforge.cards",
    });
    const b = world();
    b.w.mode = "auth";
    const qb = b.make();
    await qb.start(csv(line({ mv: "a" })), "space");
    await qb.idle();
    expect(qb.status().message).toContain("Sign in");
  });

  it("goes on after a worker stop, from the stored job", async () => {
    const { make, w } = world();
    w.known.add("a");
    w.codes.set("CODEA", "a");
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const first = make();
    // The first worker stops while the code waits: its job is stored with the code.
    (first as unknown as { d: { paced: unknown } }).d.paced = () =>
      gate.then(() => Promise.reject(new Error("stopped")));
    await first.start(csv(line({ code: "CODEA" })), "space");
    await new Promise((r) => setTimeout(r, 5));
    expect(JSON.stringify(w.kv.data["import.archivist"])).toContain("CODEA");
    const second = make();
    await second.load();
    await second.idle();
    expect(second.status()).toMatchObject({ state: "done", applied: 1 });
    expect(w.texts.get("a")).toBe("C1 1");
    release();
  });

  it("cancels, and drops the codes", async () => {
    const { make, w } = world();
    w.codes.set("CODEA", "a");
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const q = make();
    (q as unknown as { d: { paced: unknown } }).d.paced = () =>
      gate.then(() => Promise.resolve({ id: "a", name: null }));
    await q.start(csv(line({ code: "CODEA" })), "space");
    await new Promise((r) => setTimeout(r, 5));
    const s = await q.cancel();
    expect(s.state).toBe("cancelled");
    expect(JSON.stringify(w.kv.data["import.archivist"])).not.toContain("CODEA");
    release();
    await q.idle();
    expect(w.writes).toEqual([]);
    expect(q.status().state).toBe("cancelled");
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

  it("checks what the page sends", async () => {
    const { make } = world();
    const e = importEngine(make());
    await expect(e.parse(5)).rejects.toThrow("bad request");
    await expect(e.parse("x", "tab")).rejects.toThrow("bad request");
    await expect(e.start("x".repeat(6 * 1024 * 1024))).rejects.toThrow("bad request");
    expect(await e.parse(csv(line({ mv: "a" })))).toMatchObject({ ok: true });
    expect(await e.status()).toMatchObject({ state: "none" });
    expect(await e.cancel()).toMatchObject({ state: "none" });
  });

  it("writes whole batches of 100, not one request for each deck", async () => {
    const { make, w } = world();
    const rows = Array.from({ length: 250 }, (_, i) => {
      w.known.add(`d${i}`);
      return line({ mv: `d${i}`, pos: String(i) });
    });
    const q = make();
    await q.start(csv(...rows), "space");
    await q.idle();
    expect(w.writes.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(q.status()).toMatchObject({ state: "done", applied: 250 });
  });

  it("batches the decks that a code resolved, with the decks that have an ID", async () => {
    const { make, w } = world();
    for (const id of ["a", "b", "c", "d"]) {
      w.known.add(id);
    }
    w.codes.set("C1", "c");
    w.codes.set("C2", "d");
    const q = make();
    await q.start(
      csv(line({ mv: "a" }), line({ mv: "b" }), line({ code: "C1" }), line({ code: "C2" })),
      "space",
    );
    await q.idle();
    expect(w.writes.length).toBeLessThanOrEqual(2);
    expect(q.status()).toMatchObject({ state: "done", applied: 4 });
  });

  it("honours Retry-After of a 429, and does not count it as a failure", async () => {
    const { make, w } = world();
    w.known.add("a");
    w.kfc429 = 2;
    w.retryAfter = 90_000;
    const q = make();
    await q.start(csv(line({ mv: "a" })), "space");
    await q.idle();
    expect(w.slept.filter((ms) => ms >= 90_000)).toHaveLength(2);
    expect(q.status()).toMatchObject({ state: "done", applied: 1 });
  });

  it("stops with a message after repeated 429s", async () => {
    const { make, w } = world();
    w.kfc429 = 100;
    const q = make();
    await q.start(csv(line({ mv: "a" })), "space");
    await q.idle();
    expect(w.writes).toHaveLength(6);
    expect(q.status()).toMatchObject({
      state: "error",
      message: "keyforge.cards is busy. Try again later",
    });
  });
});
