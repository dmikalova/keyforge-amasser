import { describe, expect, it } from "vite-plus/test";

import { MvPacer } from "../src/mvpace.ts";
import { AuthError, HttpError } from "../src/http.ts";
import { codeHash } from "../src/scan/code.ts";
import { parseLayout, type Taken } from "../src/scan/layout.ts";
import {
  type Copy,
  type KfcScan,
  type MvScan,
  type ScanOpts,
  ScanQueue,
  type ScanSettings,
} from "../src/scan/queue.ts";
import { locKey } from "../src/sites/kfc.ts";
import type { RegisterResult } from "../src/sites/mv.ts";
import { MemoryKV } from "./fakes.ts";

const layout = "B1-B2 3\nC1 2 reserved";
const add: ScanOpts = { mode: "add", fileAway: true };
const codeN = (n: number): string => `AAAAA-BBBBB-${String(n).padStart(5, "0")}`;
const uuidOf = (code: string): string => `uuid-${btoa(code).replace(/=/g, "")}`;

/** A world: a clock that only the sleeps move, a fake MV and a fake kf.c. */
const world = (answers: (code: string, call: number) => RegisterResult | Error) => {
  let t = 1_000_000;
  const mvCalls: { at: number; kind: "register" | "codes"; code: string }[] = [];
  const kfcSeen: string[] = [];
  const known = new Map<string, string>(); // hash to deck ID
  const saved = new Map<string, Copy>();
  const mined: string[] = [];
  let n = 0;
  const tokenOk = { on: true };
  /** What kf.c answers for the taken ranges: ranges, null (no route) or an error. */
  const takenNow: { v: Taken | null | Error } = { v: null };
  /** What kf.c answers for the location texts: texts, null (no route: an old server) or an error. */
  const textsNow: { v: string[] | null | Error; reads: number } = { v: null, reads: 0 };
  /** While set, the read of the taken ranges waits for it. */
  const takenGate: { p: Promise<void> | null } = { p: null };
  /** Fail makes the copies read of kf.c throw, like a short or failed read. */
  const copiesFail = { on: false };
  /** The copies read: it can wait on a gate (and answer what kf.c had before), or hang until aborted. */
  /** While set, a save to kf.c waits for it. */
  const saveGate: { p: Promise<void> | null } = { p: null };
  /** The next `n` reads of the settings fail. */
  const settingsFail = { n: 0 };
  /** After `skip` reads, the next reads of the settings wait for `p`. */
  const settingsHold: { skip: number; p: Promise<void> | null } = { skip: 0, p: null };
  const copiesMode: { gate: Promise<void> | null; hang: boolean } = { gate: null, hang: false };
  const mv: MvScan = {
    register: (_t, code) => {
      mvCalls.push({ at: t, kind: "register", code });
      const a = answers(code, ++n);
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    },
    deckForCode: (code) => {
      mvCalls.push({ at: t, kind: "codes", code });
      return Promise.resolve({ id: uuidOf(code), name: `Deck ${uuidOf(code)}` });
    },
  };
  const spy =
    <A extends unknown[], R>(f: (...a: A) => R) =>
    (...a: A): R => {
      kfcSeen.push(JSON.stringify(a));
      return f(...a);
    };
  const kfc: KfcScan = {
    lookup: spy((h: string) => Promise.resolve(known.get(h) ?? null)),
    mine: spy((ids: string[]) => {
      mined.push(...ids);
      return Promise.resolve();
    }),
    copies: spy(async (signal?: AbortSignal) => {
      if (copiesFail.on) {
        throw new Error("short read");
      }
      const snapshot = [...saved.values()].map((c) => structuredClone(c));
      if (copiesMode.hang) {
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      await copiesMode.gate;
      return snapshot;
    }),
    locationTexts: spy(async () => {
      textsNow.reads++;
      if (textsNow.v instanceof Error) {
        throw textsNow.v;
      }
      return textsNow.v;
    }),
    taken: spy(async () => {
      await takenGate.p;
      if (takenNow.v instanceof Error) {
        throw takenNow.v;
      }
      return takenNow.v;
    }),
    deleteCopy: spy((id: string) => {
      saved.delete(id);
      return Promise.resolve();
    }),
    saveCopy: spy(async (c: Copy) => {
      await saveGate.p;
      saved.set(c.copyId, structuredClone(c));
    }),
  };
  const settings: ScanSettings = { layout, enabled: true, rescan: "keep", fill: "last" };
  const kv = new MemoryKV();
  const make = (pacer?: MvPacer) =>
    new ScanQueue({
      ...(pacer === undefined ? {} : { pacer }),
      kv,
      mv,
      kfc,
      token: () => Promise.resolve(tokenOk.on ? "tok" : null),
      settings: async () => {
        if (settingsFail.n > 0) {
          settingsFail.n--;
          throw new Error("settings");
        }
        if (settingsHold.p !== null) {
          if (settingsHold.skip > 0) {
            settingsHold.skip--;
          } else {
            await settingsHold.p;
          }
        }
        return settings;
      },
      syncBudgetMs: 200,
      now: () => t,
      sleep: (ms) => {
        if (virtual.on) {
          return new Promise<void>((go) => virtual.timers.push({ at: t + ms, go }));
        }
        t += ms;
        return Promise.resolve();
      },
    });
  /** A virtual clock: a sleep waits until `drive` moves the time to it, so that loops interleave like in time. */
  const virtual = { on: false, timers: [] as { at: number; go: () => void }[] };
  const drive = async (until: () => boolean): Promise<void> => {
    for (let guard = 0; !until() && guard < 100_000; guard++) {
      // Let every loop reach its next sleep before the time moves.
      await new Promise((r) => setTimeout(r, 3));
      const next = virtual.timers.sort((a, b) => a.at - b.at).shift();
      if (next !== undefined) {
        t = Math.max(t, next.at);
        next.go();
      }
    }
  };
  const advance = (ms: number): void => {
    t += ms;
  };
  return {
    make,
    kv,
    tokenOk,
    takenNow,
    textsNow,
    takenGate,
    copiesFail,
    copiesMode,
    saveGate,
    settingsFail,
    settingsHold,
    advance,
    virtual,
    drive,
    kfc,
    mv,
    mvCalls,
    kfcSeen,
    known,
    saved,
    mined,
    settings,
    clock: () => t,
  };
};

const created = (code: string): RegisterResult => ({ kind: "owned", deckId: uuidOf(code) });
const owned409: RegisterResult = { kind: "owned", deckId: null };

/** FailPick makes the next n picks of a queue throw, as a place that fails for any reason. */
const failPick = (q: ScanQueue, n: number): void => {
  const o = q as unknown as { pick: (...a: unknown[]) => Promise<string | null> };
  const real = o.pick.bind(q);
  let left = n;
  o.pick = (...a) => (left-- > 0 ? Promise.reject(new Error("pick")) : real(...a));
};

describe("ScanQueue", () => {
  it("registers 20 decks, marks them as mine, files them in order, 5 s apart", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    for (let i = 0; i < 20; i++) {
      await q.scan(codeN(i), add);
    }
    await q.idle();
    const items = q.queue();
    expect(items.every((i) => i.status === "owned")).toBe(true);
    expect(items.map((i) => i.slot).slice(0, 4)).toEqual(["B100", "B101", "B102", "B200"]);
    expect(items[19]?.slot).toBe("B701"); // boxes B3 to B7 are new boxes after the last
    expect(w.mined).toHaveLength(20);
    const gaps = w.mvCalls.slice(1).map((c, i) => c.at - (w.mvCalls[i]?.at ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5000);
  });

  it("skips MV for a known owned hash", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    const first = await q.scan(codeN(1), add);
    await q.idle();
    // The register call, and the public route for the name that the answer did not have.
    expect(w.mvCalls.map((c) => c.kind)).toEqual(["register", "codes"]);
    // A repeat scan is the same item (at the end of the list): no new item, no MV call.
    const again = await q.scan(codeN(1), add);
    await q.idle();
    expect(again.id).toBe(first.id);
    expect(q.queue()).toHaveLength(1);
    expect(w.mvCalls).toHaveLength(2);
    // An item that was dismissed: the scan is a new item that skips MV and keeps the slot.
    await q.dismiss(first.id);
    const third = await q.scan(codeN(1), add);
    await q.idle();
    expect(w.mvCalls).toHaveLength(2);
    expect(q.queue().find((i) => i.id === third.id)).toMatchObject({
      slot: "B100",
      message: "",
      name: `Deck ${uuidOf(codeN(1))}`,
    });
  });

  it("gets the UUID of a 409 from kf.c, and else from the codes route at the pace", async () => {
    const w = world(() => owned409);
    w.known.set(await codeHash(codeN(1)), "uuid-from-kfc");
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.scan(codeN(2), add);
    await q.idle();
    const [a, b] = q.queue();
    expect(a?.deckId).toBe("uuid-from-kfc");
    expect(b?.deckId).toBe(uuidOf(codeN(2)));
    // Each deck: the register call, and the name from the public route (for the deck that kf.c
    // knew, the route is asked for the name only).
    expect(w.mvCalls.map((c) => c.kind)).toEqual(["register", "codes", "register", "codes"]);
    const gaps = w.mvCalls.slice(1).map((c, i) => c.at - (w.mvCalls[i]?.at ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5000);
  });

  it("files claimed, invalid and error decks too", async () => {
    const results: RegisterResult[] = [
      { kind: "claimed" },
      { kind: "invalid", status: 404 },
      { kind: "error", status: 503, retryAfterMs: null },
    ];
    const w = world((_c, n) => results[n - 1] as RegisterResult);
    const q = w.make();
    for (let i = 0; i < 3; i++) {
      await q.scan(codeN(i), add);
    }
    await q.idle();
    expect(q.queue().map((i) => [i.status, i.slot])).toEqual([
      ["claimed", "B100"],
      ["invalid", "B101"],
      ["error", "B102"],
    ]);
    // The claimed deck is marked as mine on kf.c (its deck ID from the public route).
    expect(w.mined).toEqual([uuidOf(codeN(0))]);
  });

  it("keeps a slot in Add and frees the old slot in Refile", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.scan(codeN(2), add);
    await q.idle();
    await q.scan(codeN(1), { mode: "refile", fileAway: true });
    await q.idle();
    const last = q.queue().at(-1);
    // The old slot B100 is free, so append goes on after the last slot: B102.
    expect(last?.slot).toBe("B102");
    const hash = await codeHash(codeN(1));
    expect(
      q
        .allCopies()
        .find((c) => c.copyId === hash)
        ?.history.map((h) => h.slot),
    ).toEqual(["B100", "B102"]);
    // Fill gaps now takes the freed B100.
    w.settings.fill = "lowest";
    await q.scan(codeN(3), add);
    await q.idle();
    expect(q.queue().at(-1)?.slot).toBe("B100");
  });

  it("files nothing and saves no copy when File away is off", async () => {
    const w = world((c) => created(c));
    w.settings.enabled = false;
    const q = w.make();
    await q.scan(codeN(1));
    await q.idle();
    expect(q.queue()[0]?.slot).toBeNull();
    expect(w.saved.size).toBe(0);
    expect(w.mined).toHaveLength(1);
  });

  it("doubles the wait on a 429 up to 2 min and resets after a success", async () => {
    const tooMany: RegisterResult = { kind: "error", status: 429, retryAfterMs: null };
    const w = world((c, n) => (n <= 6 ? tooMany : created(c)));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    const gaps = w.mvCalls.slice(1).map((c, i) => c.at - (w.mvCalls[i]?.at ?? 0));
    expect(gaps.slice(0, 5)).toEqual([10_000, 20_000, 40_000, 80_000, 120_000]);
    expect(q.queue()[0]?.status).toBe("owned");
    await q.scan(codeN(2), add);
    await q.idle();
    const after = w.mvCalls.at(-1)?.at ?? 0;
    const before = w.mvCalls.at(-2)?.at ?? 0;
    expect(after - before).toBe(5000);
  });

  it("resumes the queue after a restart", async () => {
    const w = world((c) => created(c));
    w.tokenOk.on = false; // the first run cannot register: the scans stay in the storage
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.scan(codeN(2), add);
    await q.idle();
    expect(w.mvCalls).toHaveLength(0);
    expect(q.status().banner).toBe("Allow Master Vault access and sign in to scan");
    w.tokenOk.on = true;
    const q2 = w.make(); // the service worker restarted
    await q2.load();
    await q2.idle();
    expect(q2.queue().map((i) => i.status)).toEqual(["owned", "owned"]);
    expect(w.mvCalls.filter((c) => c.kind === "register")).toHaveLength(2);
  });

  it("pauses on a sign-out and goes on after a retry", async () => {
    let out = true;
    const w = world((c) =>
      out ? new AuthError(401, "https://www.keyforgegame.com/api/decks/v2/", null) : created(c),
    );
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.status).toBe("queued");
    expect(q.status().banner).toBe("Sign in to Master Vault again");
    out = false;
    await q.retryAll();
    await q.idle();
    expect(q.queue()[0]?.status).toBe("owned");
  });

  it("files a clone without MV, and links it to a deck", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    const clone = await q.scan(`C-${codeN(9)}`, add);
    await q.idle();
    expect(w.mvCalls.filter((c) => c.code === codeN(9))).toHaveLength(0);
    expect(q.queue().find((i) => i.id === clone.id)?.status).toBe("clone");
    const copy = q.allCopies().find((c) => c.clone);
    expect(copy?.deckId).toBeNull();
    await q.linkClone(copy?.copyId ?? "", { code: codeN(1) });
    expect(q.allCopies().find((c) => c.clone)?.deckId).toBe(uuidOf(codeN(1)));
    // The register call and the name; the link itself asks nobody (the copy has the deck).
    expect(w.mvCalls.filter((c) => c.code === codeN(1)).map((c) => c.kind)).toEqual([
      "register",
      "codes",
    ]);
  });

  it("never sends a code to kf.c, and keeps it out of the items", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    for (let i = 0; i < 3; i++) {
      await q.scan(codeN(i), add);
    }
    await q.scan(`C-${codeN(7)}`, add);
    await q.idle();
    const all = w.kfcSeen.join("\n") + JSON.stringify(q.queue()) + JSON.stringify(q.allCopies());
    for (const c of [0, 1, 2, 7]) {
      expect(all).not.toContain(codeN(c));
    }
    expect(w.kfcSeen.length).toBeGreaterThan(0);
    // After the decks are done, the storage holds no code either.
    expect(JSON.stringify(w.kv.data)).not.toContain(codeN(1));
  });
});

describe("Kfc scan routes", () => {
  it("looks up a hash, 404 is null, and sends no code", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("GET", /\/api\/amasser\/hashes\/abc$/, () => ({ json: { deckId: "d1" } }))
      .on("GET", /\/api\/amasser\/hashes\/none$/, () => ({ status: 404, json: { error: "nf" } }));
    const k = new Kfc(net.fetch, Date.now, 1);
    expect(await k.deckOfHash("r", "abc")).toBe("d1");
    expect(await k.deckOfHash("r", "none")).toBeNull();
    const get = net.calls.find((c) => c.url.endsWith("/hashes/abc"));
    expect(get?.auth).toBe("Bearer jwt");
  });
});

describe("ScanQueue review fixes", () => {
  it("retries a deck that MV failed on, with its code kept", async () => {
    let fail = true;
    const w = world((c) =>
      fail ? { kind: "error", status: 503, retryAfterMs: null } : created(c),
    );
    const q = w.make();
    const it1 = await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.status).toBe("error");
    fail = false;
    await q.retry(it1.id);
    await q.idle();
    expect(q.queue()[0]?.status).toBe("owned");
    expect(q.queue()[0]?.slot).toBe("B100");
    expect(w.mvCalls.map((c) => c.kind)).toEqual(["register", "register", "codes"]);
    expect(JSON.stringify(w.kv.data)).not.toContain(codeN(1));
  });

  it("does not strand a scan that comes while the loop ends", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.load();
    // Hold the write that the loop makes when it has nothing left to do.
    const real = w.kv.set.bind(w.kv);
    let release: (() => void) | null = null;
    let held = false;
    w.kv.set = async (items) => {
      const list = items["scan.queue"] as { item: { status: string } }[];
      if (!held && list.length > 0 && list.every((e) => e.item.status !== "queued")) {
        held = true;
        await new Promise<void>((r) => {
          release = r;
        });
      }
      return real(items);
    };
    await q.scan(codeN(1), add);
    while (!held) {
      await new Promise((r) => setTimeout(r, 1));
    }
    await q.scan(codeN(2), add); // the loop is still in its last write
    (release as (() => void) | null)?.();
    await q.idle();
    expect(q.queue().map((i) => i.status)).toEqual(["owned", "owned"]);
  });

  it("gives a slot at once, also without a token", async () => {
    const w = world((c) => created(c));
    w.tokenOk.on = false;
    const q = w.make();
    const a = await q.scan(codeN(1), add);
    const b = await q.scan(codeN(2), add);
    expect([a.slot, b.slot]).toEqual(["B100", "B101"]);
  });

  it("keeps one slot for a deck that is scanned as a URL and as a code", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    const uuid = uuidOf(codeN(1));
    await q.scan(
      `https://www.keyforgegame.com/deck-details/${"8e1f2a3b-0000-4000-8000-123456789abc"}`,
      add,
    );
    await q.idle();
    // The same deck by its code: MV answers with the same UUID.
    const w2 = world(() => ({ kind: "owned", deckId: "8e1f2a3b-0000-4000-8000-123456789abc" }));
    const q2 = w2.make();
    await q2.scan(
      "https://www.keyforgegame.com/deck-details/8e1f2a3b-0000-4000-8000-123456789abc",
      add,
    );
    await q2.idle();
    const second = await q2.scan(codeN(1), add);
    await q2.idle();
    const items = q2.queue();
    expect(items.map((i) => i.slot)).toEqual(["B100", "B100"]);
    expect(items[1]?.id).toBe(second.id);
    expect(q2.allCopies().filter((c) => c.slot !== null)).toHaveLength(1);
    expect(uuid).toBeTruthy();
  });

  it("sends a copy again that kf.c did not get", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    const real = w.saved.set.bind(w.saved);
    let down = true;
    w.saved.set = (k, v) => {
      if (down) {
        throw new Error("503");
      }
      return real(k, v);
    };
    await q.scan(codeN(1), add);
    await q.idle();
    expect(w.saved.size).toBe(0);
    down = false;
    await q.sync();
    expect(w.saved.size).toBe(1);
  });

  it("does not mark a 409 without a deck ID as owned, and keeps the code to retry", async () => {
    const w = world(() => owned409);
    const real = w.mv.deckForCode.bind(w.mv);
    w.mv.deckForCode = () => Promise.resolve(null);
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.status).toBe("error");
    expect(w.mined).toEqual([]);
    expect(JSON.stringify(w.kv.data["scan.queue"])).toContain(codeN(1));
    w.mv.deckForCode = real;
    await q.retryAll();
    await q.idle();
    expect(q.queue()[0]?.status).toBe("owned");
  });

  it("gives a new slot in Refile also with fill gaps", async () => {
    const w = world((c) => created(c));
    w.settings.fill = "lowest";
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    const r = await q.scan(codeN(1), { mode: "refile", fileAway: true });
    expect(r.slot).toBe("B101");
    await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue().at(-1)?.slot).toBe("B100");
  });

  it("shows an existing slot also when File away is off", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    const again = await q.scan(codeN(1), { mode: "add", fileAway: false });
    expect(again.slot).toBe("B100");
  });

  it("tells a kf.c sign-out from an MV sign-out", async () => {
    const w = world((c) => created(c));
    w.mined.push = () => {
      throw new AuthError(401, "https://login.keyforge.cards/api/extension/access", null);
    };
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.status().banner).toBe("Sign in to keyforge.cards again");
  });

  it("backs off on a 429 of the codes route and does not register again", async () => {
    const { MvRateLimit } = await import("../src/sites/mv.ts");
    const w = world(() => owned409);
    const at: number[] = [];
    w.mv.deckForCode = () => {
      at.push(w.clock());
      return at.length <= 3
        ? Promise.reject(new MvRateLimit(null))
        : Promise.resolve({ id: "uuid-x", name: "X" });
    };
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.status).toBe("owned");
    expect(w.mvCalls.filter((c) => c.kind === "register")).toHaveLength(1);
    const gaps = at.slice(1).map((x, i) => x - (at[i] ?? 0));
    expect(gaps).toEqual([10_000, 20_000, 40_000]);
  });

  it("keeps one copy on kf.c when a code joins a deck URL, and a rescan skips MV", async () => {
    const id = "8e1f2a3b-0000-4000-8000-123456789abc";
    const w = world(() => ({ kind: "owned", deckId: id }));
    const q = w.make();
    await q.scan(`https://www.keyforgegame.com/deck-details/${id}`, add);
    await q.idle();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(w.saved.size).toBe(1);
    expect([...w.saved.keys()]).toEqual([`deck:${id}`]);
    const calls = w.mvCalls.length;
    const again = await q.scan(codeN(1), add);
    await q.idle();
    expect(again.slot).toBe("B100");
    expect(w.mvCalls).toHaveLength(calls);
    await q.sync();
    expect(q.allCopies().filter((c) => c.slot !== null)).toHaveLength(1);
  });

  it("pushes a status change when File away is off", async () => {
    let bad = true;
    const w = world((c) => (bad ? { kind: "error", status: 500, retryAfterMs: null } : created(c)));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect([...w.saved.values()][0]?.status).toBe("error");
    bad = false;
    await q.scan(codeN(1), { mode: "add", fileAway: false });
    await q.idle();
    expect([...w.saved.values()][0]?.status).toBe("owned");
  });

  it("drops the code of an old failed scan when a later scan of the deck is done", async () => {
    let bad = true;
    const w = world((c) => (bad ? { kind: "error", status: 500, retryAfterMs: null } : created(c)));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    bad = false;
    // The repeat scan of a failed code is the same item, and runs again.
    await q.scan(codeN(1), add);
    await q.idle();
    expect(JSON.stringify(w.kv.data["scan.queue"])).not.toContain(codeN(1));
    expect(q.queue().map((i) => i.status)).toEqual(["owned"]);
  });

  it("does not strand an entry when a write fails, and dismiss removes it", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.load();
    const real = w.kv.set.bind(w.kv);
    let broken = false;
    w.kv.set = (items) => (broken ? Promise.reject(new Error("quota")) : real(items));
    await q.scan(codeN(1), add);
    await q.idle();
    broken = true;
    await q.scan(codeN(2), add).catch(() => undefined);
    await q.idle();
    expect(q.queue().some((i) => i.status === "working")).toBe(false);
    broken = false;
    await q.dismiss(q.queue()[0]?.id ?? "");
    expect(q.queue().length).toBeLessThan(2);
  });
});

describe("desktop engine", () => {
  const make = async () => {
    const { desktopEngine } = await import("../src/engine/scan.ts");
    const w = world((c) => created(c));
    let stored: ScanSettings = { layout, enabled: true, rescan: "keep", fill: "last" };
    const e = desktopEngine(w.make(), {
      get: () => Promise.resolve(stored),
      set: (s) => {
        stored = s;
        return Promise.resolve();
      },
    });
    return { e, w };
  };

  it("scans, answers without a code or a token, and lists unlinked clones", async () => {
    const { e, w } = await make();
    const item = await e.scan(codeN(1), add);
    await e.scan(`C-${codeN(2)}`, add);
    await new Promise((r) => setTimeout(r, 10));
    const answers = JSON.stringify([
      item,
      await e.queue(),
      await e.status(),
      await e.unlinkedClones(),
    ]);
    expect(answers).not.toContain(codeN(1));
    expect(answers).not.toContain(codeN(2));
    expect(answers).not.toContain("tok");
    expect((await e.unlinkedClones()).length).toBe(1);
    expect(w.mvCalls.length).toBeGreaterThan(0);
  });

  it("checks what the page sends", async () => {
    const { e } = await make();
    await expect(e.scan(codeN(1), { mode: "bad" } as never)).rejects.toThrow("bad request");
    await expect(e.scan("x".repeat(5000), add)).rejects.toThrow("bad request");
    await expect(e.retry(5 as never)).rejects.toThrow("bad request");
    await expect(e.scanSettings({ layout: 5 } as never)).rejects.toThrow("bad request");
    await expect(e.linkClone("a", null as never)).rejects.toThrow("bad request");
  });

  it("reads and writes the scan settings", async () => {
    const { e } = await make();
    // The answer also has fillGaps, which an old page reads.
    expect(await e.scanSettings()).toEqual({
      layout,
      enabled: true,
      rescan: "keep",
      fill: "last",
      fillGaps: false,
    });
    // An old page sends fillGaps: it becomes fill, and the new fields keep their value.
    expect(await e.scanSettings({ layout: "A1 10", fillGaps: true })).toEqual({
      layout: "A1 10",
      enabled: true,
      rescan: "keep",
      fill: "lowest",
      fillGaps: true,
    });
    expect(await e.scanSettings({ enabled: false, rescan: "assign", fill: "last" })).toEqual({
      layout: "A1 10",
      enabled: false,
      rescan: "assign",
      fill: "last",
      fillGaps: false,
    });
  });

  it("tells the page when the queue changes", async () => {
    const { e } = await make();
    const seen: number[] = [];
    const off = e.onChange((s) => seen.push(s.left));
    await e.scan(codeN(1), add);
    await new Promise((r) => setTimeout(r, 10));
    off();
    expect(seen.length).toBeGreaterThan(0);
  });
});

describe("scan answer", () => {
  it("says queued, not working, for a new scan", async () => {
    const w = world((c) => created(c));
    const item = await w.make().scan(codeN(1), add);
    expect(item.status).toBe("queued");
    expect(item.slot).toBe("B100");
  });
});

describe("bridge review fixes", () => {
  it("ends on a huge box number", () => {
    expect(parseLayout("A9007199254740993 10").errors?.[0]?.line).toBe(1);
    expect(parseLayout("A9007199254740990-A9007199254740993 10").errors?.[0]?.line).toBe(1);
    expect(parseLayout("A1234567 10").errors?.[0]?.line).toBe(1);
    expect(parseLayout("A999999 10").errors).toBeUndefined();
  });

  it("forgets the queue and the codes on reset", async () => {
    const w = world((c) => created(c));
    w.tokenOk.on = false;
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(JSON.stringify(w.kv.data)).toContain(codeN(1));
    await q.reset();
    expect(q.queue()).toEqual([]);
    expect(JSON.stringify(w.kv.data)).not.toContain(codeN(1));
    w.tokenOk.on = true;
    await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue().map((i) => i.id)).toEqual(["1"]);
    expect(w.mvCalls.map((c) => c.code)).toEqual([codeN(2), codeN(2)]);
  });

  it("does not send the copies of an old kf.c account to a new one", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.allCopies()).toHaveLength(1);
    await q.forgetCopies();
    expect(q.allCopies()).toHaveLength(0);
    const again = await q.scan(codeN(1), add);
    expect(again.slot).toBe("B100");
  });
});

describe("Kfc.saveCopy", () => {
  it("sends only the newest 50 history rows", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("PUT", /\/api\/amasser\/copies\/abc$/, () => ({ status: 204 }));
    const history = Array.from({ length: 80 }, (_, i) => ({
      at: i,
      slot: `B${i}`,
      status: "owned",
    }));
    await new Kfc(net.fetch, Date.now, 1).saveCopy("r", {
      copyId: "abc",
      hash: "abc",
      deckId: null,
      slot: "B79",
      status: "owned",
      clone: false,
      history,
      dirty: true,
    });
    const put = net.calls.find((c) => c.method === "PUT");
    const sent = (put?.body as { history: { at: number }[]; dirty?: boolean }).history;
    expect(sent).toHaveLength(50);
    expect(sent[0]?.at).toBe(30);
    expect((put?.body as { dirty?: boolean }).dirty).toBeUndefined();
  });

  it("does not send the deck name to keyforge.cards", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("PUT", /\/api\/amasser\/copies\/abc$/, () => ({ status: 204 }));
    await new Kfc(net.fetch, Date.now, 1).saveCopy("r", {
      copyId: "abc",
      hash: "abc",
      deckId: "d",
      slot: "B1",
      status: "owned",
      clone: false,
      name: "A Deck Name",
      history: [],
      dirty: true,
    });
    const put = net.calls.find((c) => c.method === "PUT");
    expect(JSON.stringify(put?.body)).not.toContain("A Deck Name");
    expect(put?.body).not.toHaveProperty("name");
  });
});

describe("Kfc.copies paging", () => {
  it("follows next until the last page", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("GET", /\/api\/amasser\/copies\?limit=500$/, () => ({
        json: { copies: [{ copyId: "a", status: "owned" }], next: "a" },
      }))
      .on("GET", /\/api\/amasser\/copies\?limit=500&after=a$/, () => ({
        json: { copies: [{ copyId: "b" }], next: null },
      }));
    const got = await new Kfc(net.fetch, Date.now, 1).copies("r");
    expect(got.map((c) => c.copyId)).toEqual(["a", "b"]);
    expect(got[1]?.history).toEqual([]);
  });
});

describe("scan item clone fields", () => {
  it("tells a clone and gives its copy ID, and a junk scan has neither", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    const clone = await q.scan(`C-${codeN(1)}`, add);
    const deck = await q.scan(codeN(2), add);
    const junk = await q.scan("nonsense", add);
    expect([clone.clone, deck.clone, junk.clone]).toEqual([true, false, false]);
    expect(clone.copyId).toBe(await codeHash(codeN(1)));
    expect(junk.copyId).toBe("");
    await q.idle();
    const unlinked = q.allCopies().find((c) => c.clone);
    expect(unlinked?.copyId).toBe(clone.copyId);
  });
});

describe("clone and blank layout review fixes", () => {
  it("gives a linked clone its deck ID and refuses to link it again", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    const first = await q.scan(`C-${codeN(9)}`, add);
    await q.idle();
    expect(first.deckId).toBeNull();
    await q.linkClone(first.copyId, { code: codeN(1) });
    const again = await q.scan(`C-${codeN(9)}`, add);
    expect(again.clone).toBe(true);
    expect(again.deckId).toBe(uuidOf(codeN(1)));
    await expect(q.linkClone(first.copyId, { code: codeN(1) })).rejects.toThrow("already linked");
  });

  it("files nothing and shows no error for a blank layout", async () => {
    const w = world((c) => created(c));
    w.settings.layout = "  ";
    const q = w.make();
    const item = await q.scan(codeN(1), add);
    await q.idle();
    expect(item.slot).toBeNull();
    expect(item.message).toBe("");
    expect(q.queue()[0]?.message).toBe("");
  });
});

describe("linked clone row", () => {
  it("keeps the deck of a linked clone after the queue has processed it", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    const c = await q.scan(`C-${codeN(9)}`, add);
    await q.idle();
    await q.linkClone(c.copyId, { code: codeN(1) });
    // Scan the linked clone again and let the queue process it.
    await q.scan(`C-${codeN(9)}`, add);
    await q.idle();
    const rows = q.queue().filter((i) => i.clone);
    expect(rows.at(-1)?.deckId).toBe(uuidOf(codeN(1)));
  });
});

const realLayout = JSON.stringify({
  v: 2,
  groups: [
    {
      primary: { kind: "letters", from: "A", to: "A" },
      secondary: { from: 1, to: 2 },
      capacity: 100,
      perBox: { A1: 60 },
    },
    {
      primary: { kind: "letters", from: "B", to: "B" },
      secondary: { from: 3, to: 4 },
      capacity: 100,
    },
  ],
});

describe("box and position on a copy", () => {
  it("stores the box and the position of the real layout when it files", async () => {
    const w = world((c) => created(c));
    w.settings.layout = realLayout;
    const q = w.make();
    for (let i = 0; i < 61; i++) {
      await q.scan(codeN(i), add);
    }
    await q.idle();
    const bySlot = new Map([...w.saved.values()].map((c) => [c.slot, c]));
    expect([bySlot.get("A100")?.box, bySlot.get("A100")?.pos]).toEqual(["A1", 0]);
    expect([bySlot.get("A159")?.box, bySlot.get("A159")?.pos]).toEqual(["A1", 59]);
    expect([bySlot.get("A200")?.box, bySlot.get("A200")?.pos]).toEqual(["A2", 0]);
  });

  it("sends neither field for a copy with no slot or a box ID over 16 characters", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("PUT", /\/api\/amasser\/copies\//, () => ({ status: 204 }));
    const base: Copy = {
      copyId: "abc",
      hash: "abc",
      deckId: null,
      slot: "A100",
      status: "owned",
      clone: false,
      history: [],
      dirty: true,
    };
    const body = () => net.calls.filter((c) => c.method === "PUT").at(-1)?.body as object;
    const kfc = new Kfc(net.fetch, Date.now, 1);
    await kfc.saveCopy("r", { ...base, box: "A1", pos: 0 });
    expect(body()).toMatchObject({ box: "A1", pos: 0 });
    await kfc.saveCopy("r", { ...base, slot: null, box: "A1", pos: 0 });
    expect(body()).not.toHaveProperty("box");
    expect(body()).not.toHaveProperty("pos");
    await kfc.saveCopy("r", { ...base, box: "ABCDEFGHIJKLMNOPQ", pos: 0 });
    expect(body()).not.toHaveProperty("box");
    expect(body()).not.toHaveProperty("pos");
    await kfc.saveCopy("r", { ...base, box: "A1", pos: null });
    expect(body()).not.toHaveProperty("box");
    await kfc.saveCopy("r", { ...base, box: "A1", pos: 100_000 });
    expect(body()).not.toHaveProperty("pos");
  });

  it("clears the box and the position when the slot is cleared", async () => {
    const w = world((c) => created(c));
    w.settings.layout = realLayout;
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    const copy = [...w.saved.values()][0] as Copy;
    expect(copy.box).toBe("A1");
    // A copy that lost its slot is tracked as nothing.
    const { Kfc } = await import("../src/sites/kfc.ts");
    const { FakeFetch } = await import("./fakes.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("PUT", /\/api\/amasser\/copies\//, () => ({ status: 204 }));
    await new Kfc(net.fetch, Date.now, 1).saveCopy("r", { ...copy, slot: null });
    const sent = net.calls.find((c) => c.method === "PUT")?.body as object;
    expect(sent).not.toHaveProperty("box");
  });
});

describe("taken ranges of kf.c", () => {
  it("steers append past the taken positions", async () => {
    const w = world((c) => created(c));
    w.takenNow.v = new Map([["B1", [[0, 1]]]]);
    const q = w.make();
    const item = await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue().find((i) => i.id === item.id)?.slot).toBe("B102");
  });

  it("steers fill gaps to the lowest free position", async () => {
    const w = world((c) => created(c));
    w.settings.fill = "lowest";
    w.takenNow.v = new Map([
      [
        "B1",
        [
          [0, 0],
          [2, 2],
        ],
      ],
    ]);
    const q = w.make();
    const item = await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue().find((i) => i.id === item.id)?.slot).toBe("B101");
  });

  it("reads the ranges again for a new run: a slot that only kf.c frees comes back", async () => {
    const w = world((c) => created(c));
    w.settings.fill = "lowest";
    w.takenNow.v = new Map([["B1", [[0, 1]]]]);
    const q = w.make();
    const first = await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue().find((i) => i.id === first.id)?.slot).toBe("B102");
    // kf.c frees B101 (no copy here holds it): the next run sees it, after the read has aged.
    w.advance(61_000);
    w.takenNow.v = new Map([
      [
        "B1",
        [
          [0, 0],
          [2, 2],
        ],
      ],
    ]);
    const second = await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue().find((i) => i.id === second.id)?.slot).toBe("B101");
  });

  it("gives two quick scans two slots while the ranges are on their way", async () => {
    const w = world((c) => created(c));
    w.settings.fill = "lowest";
    let release = () => {};
    w.takenGate.p = new Promise<void>((r) => (release = r));
    const q = w.make();
    const a = q.scan(codeN(1), add);
    const b = q.scan(codeN(2), add);
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [x, y] = await Promise.all([a, b]);
    await q.idle();
    const slots = [x, y].map((i) => q.queue().find((e) => e.id === i.id)?.slot);
    expect(new Set(slots).size).toBe(2);
    expect([...slots].sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["B100", "B101"]);
  });

  it("ignores a server that has no taken route (404)", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("GET", /\/api\/amasser\/taken$/, () => ({ status: 404, json: {} }));
    expect(await new Kfc(net.fetch, Date.now, 1).takenRanges("r")).toBeNull();
  });

  it("reads the ranges that the server sends", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("GET", /\/api\/amasser\/taken$/, () => ({
        json: {
          boxes: {
            A1: [
              [0, 14],
              [16, 59],
            ],
            Bad: [["x", 1]],
          },
        },
      }));
    const t = await new Kfc(net.fetch, Date.now, 1).takenRanges("r");
    expect(t?.get("A1")).toEqual([
      [0, 14],
      [16, 59],
    ]);
    expect(t?.get("Bad")).toEqual([]);
  });

  it("goes on with the local copies when /taken fails with a 401 or a 5xx", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    for (const status of [401, 500]) {
      const net = new FakeFetch()
        .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
          json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
        }))
        .on("GET", /\/api\/amasser\/taken$/, () => ({ status, json: {} }));
      await expect(new Kfc(net.fetch, Date.now, 1).takenRanges("r")).rejects.toThrow();
    }
    const w = world((c) => created(c));
    w.takenNow.v = new Error("HTTP 500");
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue().map((i) => [i.status, i.slot])).toEqual([
      ["owned", "B100"],
      ["owned", "B101"],
    ]);
    expect(w.mined).toHaveLength(2);
  });

  it("keeps the codes out of what it sends to kf.c for the ranges", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(w.kfcSeen.join(" ")).not.toContain(codeN(1));
  });
});

describe("sync with kf.c", () => {
  const MIN = 60_000;
  const fill = async (q: ScanQueue, n: number) => {
    for (let i = 0; i < n; i++) {
      await q.scan(codeN(i), add);
    }
    await q.idle();
  };

  it("frees the slot of a copy that was deleted on the site, after a sync that a scan starts", async () => {
    const w = world((c) => created(c));
    w.settings.fill = "lowest";
    const q = w.make();
    await fill(q, 3);
    const gone = [...w.saved.values()].find((c) => c.slot === "B101") as Copy;
    w.saved.delete(gone.copyId);
    // Within five minutes no sync runs: the local copy still holds B101.
    const early = await q.scan(codeN(8), add);
    await q.idle();
    expect(q.queue().find((i) => i.id === early.id)?.slot).toBe("B200");
    w.advance(6 * MIN);
    const late = await q.scan(codeN(9), add);
    await q.idle();
    expect(q.queue().find((i) => i.id === late.id)?.slot).toBe("B101");
  });

  it("keeps a copy that kf.c never had, and a copy with no slot", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), { mode: "add", fileAway: false });
    await q.idle();
    expect(q.allCopies()).toHaveLength(1);
    w.advance(6 * MIN);
    await q.scan(codeN(2), { mode: "add", fileAway: false });
    await q.idle();
    expect(q.allCopies()).toHaveLength(2);
  });

  it("prunes nothing when the read of the copies fails", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await fill(q, 2);
    w.saved.clear();
    w.copiesFail.on = true;
    w.advance(6 * MIN);
    await q.scan(codeN(5), add);
    await q.idle();
    expect(q.allCopies().length).toBeGreaterThanOrEqual(3);
    // The scan itself was not blocked by the failed read.
    expect(q.queue().every((i) => i.status === "owned")).toBe(true);
  });

  it("keeps the box and the position when the layout is blank later", async () => {
    const w = world((c) => created(c));
    w.settings.layout = realLayout;
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect([...w.saved.values()][0]?.box).toBe("A1");
    w.settings.layout = "";
    await q.scan(codeN(1), add);
    await q.idle();
    const copy = [...w.saved.values()][0] as Copy;
    expect([copy.box, copy.pos]).toEqual(["A1", 0]);
  });

  it("does not send the bookkeeping fields to kf.c", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("PUT", /\/api\/amasser\/copies\//, () => ({ status: 204 }));
    await new Kfc(net.fetch, Date.now, 1).saveCopy("r", {
      copyId: "abc",
      hash: "abc",
      deckId: null,
      slot: "B100",
      status: "owned",
      clone: false,
      history: [],
      dirty: true,
      synced: true,
      tracked: "B100",
      box: "B1",
      pos: 0,
    });
    const body = net.calls.find((c) => c.method === "PUT")?.body as object;
    expect(body).not.toHaveProperty("synced");
    expect(body).not.toHaveProperty("tracked");
    expect(body).toMatchObject({ box: "B1", pos: 0 });
  });
});

describe("Kfc reads that are short", () => {
  const login = () => ({
    json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
  });

  it("throws on a body with no copies, no next, or too many pages", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const bodies: unknown[] = [{ next: null }, { copies: [] }, { copies: [], next: "x" }];
    for (const body of bodies) {
      const net = new FakeFetch()
        .on("POST", "https://login.keyforge.cards/api/extension/access", login)
        .on("GET", /\/api\/amasser\/copies\?/, () => ({ json: body }));
      await expect(new Kfc(net.fetch, Date.now, 1).copies("r")).rejects.toThrow();
    }
    const none = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", login)
      .on("GET", /\/api\/amasser\/copies\?/, () => ({ json: { copies: [], next: null } }));
    expect(await new Kfc(none.fetch, Date.now, 1).copies("r")).toEqual([]);
  });

  it("gives up on a /taken read that hangs", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", login)
      .on("GET", /\/api\/amasser\/taken$/, () => ({ json: { boxes: {} } }));
    net.hold = new Promise<void>(() => {});
    const t = Date.now();
    await expect(new Kfc(net.fetch, Date.now, 1, 30).takenRanges("r")).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe("sync that does not block the scans", () => {
  const MIN = 60_000;

  it("stores a scan before it waits for its place, and places it after a restart", async () => {
    const w = world((c) => created(c));
    w.settings.fill = "lowest";
    w.takenGate.p = new Promise<void>(() => {});
    const q = w.make();
    void q.scan(codeN(1), add);
    await new Promise((r) => setTimeout(r, 20));
    const stored = (await w.kv.get(["scan.queue"]))["scan.queue"] as { item: { id: string } }[];
    expect(stored).toHaveLength(1);
    // The worker stopped: a new queue on the same storage places the scan.
    w.takenGate.p = null;
    const q2 = w.make();
    await q2.load();
    await q2.idle();
    expect(q2.queue()).toHaveLength(1);
    expect(q2.queue()[0]?.slot).toBe("B100");
    expect(q2.queue()[0]?.status).toBe("owned");
  });

  it("does not hold a scan behind a sync that hangs, and ends the sync at its budget", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    w.copiesMode.hang = true;
    w.advance(6 * MIN);
    const t = Date.now();
    const item = await q.scan(codeN(2), add);
    await q.idle();
    expect(Date.now() - t).toBeLessThan(150);
    expect(q.queue().find((i) => i.id === item.id)?.slot).toBe("B101");
  });

  it("prunes nothing when the sync runs out of time", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.scan(codeN(2), add);
    await q.idle();
    w.saved.clear();
    w.copiesMode.hang = true;
    await expect(q.sync()).rejects.toThrow();
    expect(q.allCopies()).toHaveLength(2);
  });

  it("does not apply a read that is older than a change that landed meanwhile", async () => {
    const w = world((c) => created(c));
    w.tokenOk.on = false;
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.allCopies()[0]?.status).toBe("pending");
    let release = () => {};
    w.copiesMode.gate = new Promise<void>((r) => (release = r));
    const reading = q.sync();
    await new Promise((r) => setTimeout(r, 10));
    // The sign-in is back: the loop finishes the scan while kf.c is being read.
    w.tokenOk.on = true;
    await q.scan(codeN(2), add);
    await q.idle();
    expect(q.allCopies().find((c) => c.hash !== null && c.status === "owned")).toBeDefined();
    w.copiesMode.gate = null;
    release();
    await reading;
    const statuses = q.allCopies().map((c) => c.status);
    expect(statuses.every((x) => x === "owned")).toBe(true);
    expect(q.allCopies().every((c) => c.deckId !== null)).toBe(true);
  });

  it("writes nothing back when the copies are forgotten or reset during a read", async () => {
    for (const how of ["forget", "reset"] as const) {
      const w = world((c) => created(c));
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      let release = () => {};
      w.copiesMode.gate = new Promise<void>((r) => (release = r));
      const reading = q.sync();
      await new Promise((r) => setTimeout(r, 10));
      if (how === "forget") {
        await q.forgetCopies();
      } else {
        await q.reset();
      }
      w.copiesMode.gate = null;
      release();
      await reading;
      expect(q.allCopies()).toHaveLength(0);
      const stored = (await w.kv.get(["scan.copies"]))["scan.copies"] as unknown[] | undefined;
      expect(stored ?? []).toHaveLength(0);
    }
  });

  it("gives up on a kf.c call that hangs, for the copies, a save and a delete", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("GET", /copies/, () => ({ json: { copies: [], next: null } }))
      .on("PUT", /copies/, () => ({ status: 204 }))
      .on("DELETE", /copies/, () => ({ status: 204 }));
    net.hold = new Promise<void>(() => {});
    const kfc = new Kfc(net.fetch, Date.now, 1, 30, 30);
    const copy: Copy = {
      copyId: "abc",
      hash: "abc",
      deckId: null,
      slot: "B100",
      status: "owned",
      clone: false,
      history: [],
      dirty: true,
    };
    const t = Date.now();
    await expect(kfc.copies("r")).rejects.toThrow();
    await expect(kfc.saveCopy("r", copy)).rejects.toThrow();
    await expect(kfc.deleteCopy("r", "abc")).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe("placing and the sync", () => {
  const refile: ScanOpts = { mode: "refile", fileAway: true };
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it("ends with one slot when a sync merges while a refile waits in its pick", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.allCopies()[0]?.slot).toBe("B100");
    let release = () => {};
    w.takenGate.p = new Promise<void>((r) => (release = r));
    const again = q.scan(codeN(1), refile);
    await tick();
    // The sync reads kf.c and merges while the refile waits for its ranges.
    await q.sync();
    w.takenGate.p = null;
    release();
    const item = await again;
    await q.idle();
    const copies = q.allCopies();
    expect(copies).toHaveLength(1);
    expect(copies[0]?.slot).toBe("B101");
    expect([...w.saved.values()].map((c) => c.slot)).toEqual(["B101"]);
    expect(q.queue().find((i) => i.id === item.id)?.slot).toBe("B101");
    // B101 is in use: the next deck does not get it.
    const next = await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue().find((i) => i.id === next.id)?.slot).toBe("B102");
  });

  it("keeps the slot of a half-placed refile after a restart", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    // The refile has its slot, and its push waits for kf.c: the worker stops here.
    w.saveGate.p = new Promise<void>(() => {});
    void q.scan(codeN(1), refile);
    await tick();
    await q.retryAll();
    const stored = (await w.kv.get(["scan.queue"]))["scan.queue"] as {
      placed?: boolean;
      item: { slot: string | null };
    }[];
    expect(stored.at(-1)?.placed).toBe(false);
    expect(stored.at(-1)?.item.slot).toBe("B101");
    w.saveGate.p = null;
    const q2 = w.make();
    await q2.load();
    await q2.idle();
    const rows = q2.queue();
    expect(rows.at(-1)?.slot).toBe("B101");
    expect(q2.allCopies()).toHaveLength(1);
    expect(q2.allCopies()[0]?.slot).toBe("B101");
    expect([...w.saved.values()][0]?.slot).toBe("B101");
  });

  it("does not poison the queue when a stored scan cannot be placed on load", async () => {
    const w = world((c) => created(c));
    w.takenGate.p = new Promise<void>(() => {});
    const q = w.make();
    void q.scan(codeN(1), add);
    await tick();
    w.takenGate.p = null;
    const q2 = w.make();
    failPick(q2, 1);
    await expect(q2.load()).resolves.toBeUndefined();
    expect(q2.queue()[0]?.status).toBe("queued");
    expect(q2.status().banner).toContain("could not be filed");
    // A later scan works, and the stored one gets its place again.
    await q2.scan(codeN(2), add);
    await q2.idle();
    expect(q2.queue().map((i) => i.status)).toEqual(["owned", "owned"]);
    await expect(q2.sync()).resolves.toBeUndefined();
  });

  it("does not push a copy of the old account when the copies are forgotten in the pick", async () => {
    const w = world((c) => created(c));
    let release = () => {};
    w.takenGate.p = new Promise<void>((r) => (release = r));
    const q = w.make();
    const pending = q.scan(codeN(1), add);
    await tick();
    await q.forgetCopies();
    w.takenGate.p = null;
    release();
    await pending;
    await q.idle();
    expect(q.allCopies()).toHaveLength(1);
    expect(q.allCopies()[0]?.slot).toBe("B100");
    expect(w.saved.size).toBe(1);
  });

  it("leaves no stuck scan when the place throws", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.load();
    failPick(q, 1);
    await expect(q.scan(codeN(1), add)).rejects.toThrow();
    expect(q.queue()).toHaveLength(0);
    expect(q.status().left).toBe(0);
    const stored = (await w.kv.get(["scan.queue"]))["scan.queue"] as unknown[];
    expect(stored).toHaveLength(0);
    await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue().map((i) => i.status)).toEqual(["owned"]);
  });

  it("does not let a sync prune or replace a clone that a link works on", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    const c = await q.scan(`C-${codeN(9)}`, add);
    await q.idle();
    const clone = q.allCopies().find((x) => x.clone) as Copy;
    expect(clone.copyId).toBe(c.copyId);
    let release = () => {};
    w.takenGate.p = null;
    const gate = new Promise<void>((r) => (release = r));
    const real = w.mv.deckForCode.bind(w.mv);
    w.mv.deckForCode = async (code) => {
      await gate;
      return real(code);
    };
    // Make the link slow (it asks MV), sync meanwhile, then let it finish.
    w.known.clear();
    const linking = q.linkClone(clone.copyId, { code: codeN(5) });
    await tick();
    await q.sync();
    release();
    await linking;
    expect(q.allCopies().find((x) => x.copyId === clone.copyId)?.deckId).not.toBeNull();
  });
});

describe("quick scans, reset and a new account", () => {
  const refile: ScanOpts = { mode: "refile", fileAway: true };
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it("places a scan once when a second scan comes while the first one stores itself", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    const real = w.kv.set.bind(w.kv);
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    let held = false;
    w.kv.set = async (items) => {
      if (!held) {
        held = true;
        await gate;
      }
      return real(items);
    };
    const first = q.scan(codeN(1), refile);
    // The first scan is stored and waits for its save: the second one finds it unplaced.
    await tick();
    const second = q.scan(codeN(2), add);
    await tick();
    open();
    const [a, b] = await Promise.all([first, second]);
    await q.idle();
    const rows = q.queue();
    // Either scan may get B101 first: the deck of the refile moves once, not twice.
    const slots = [a, b].map((x) => rows.find((i) => i.id === x.id)?.slot);
    expect(new Set(slots)).toEqual(new Set(["B101", "B102"]));
    const hash1 = await codeHash(codeN(1));
    const moved = q.allCopies().find((c) => c.copyId === hash1);
    expect(moved?.history.map((h) => h.slot)).toHaveLength(2);
    expect(q.allCopies()).toHaveLength(2);
  });

  it("writes nothing after Reset all data that comes while a scan waits for its pick", async () => {
    const w = world((c) => created(c));
    let release = () => {};
    w.takenGate.p = new Promise<void>((r) => (release = r));
    const q = w.make();
    const pending = q.scan(codeN(1), add);
    await tick();
    await q.reset();
    w.takenGate.p = null;
    release();
    await pending;
    await q.idle();
    const stored = (await w.kv.get(["scan.copies", "scan.queue"])) as Record<string, unknown[]>;
    expect(stored["scan.copies"] ?? []).toHaveLength(0);
    expect(stored["scan.queue"] ?? []).toHaveLength(0);
    expect(w.saved.size).toBe(0);
    expect(q.queue()).toHaveLength(0);
    expect(q.allCopies()).toHaveLength(0);
  });

  it("keeps the copy that the new account already has when the old pick ends", async () => {
    const w = world((c) => created(c));
    let release = () => {};
    w.takenGate.p = new Promise<void>((r) => (release = r));
    const q = w.make();
    const pending = q.scan(codeN(1), add);
    await tick();
    await q.forgetCopies();
    // The new account has this deck at B205 on kf.c; a sync loads it.
    const hash = await codeHash(codeN(1));
    w.saved.set(hash, {
      copyId: hash,
      hash,
      deckId: uuidOf(codeN(1)),
      slot: "B205",
      status: "owned",
      clone: false,
      history: [{ at: 1, slot: "B205", status: "owned" }],
      dirty: false,
    });
    await q.sync();
    w.takenGate.p = null;
    release();
    await pending;
    await q.idle();
    const copies = q.allCopies();
    expect(copies).toHaveLength(1);
    expect(copies[0]?.slot).toBe("B205");
    expect(copies[0]?.history).toHaveLength(1);
    expect(w.saved.get(hash)?.slot).toBe("B205");
    expect(q.queue()[0]?.slot).toBe("B205");
  });

  it("places the scan again on the new copies when they are forgotten while the layout is read", async () => {
    const w = world((c) => created(c));
    let release = () => {};
    w.settingsHold.skip = 1;
    w.settingsHold.p = new Promise<void>((r) => (release = r));
    const q = w.make();
    const pending = q.scan(codeN(1), add);
    await tick();
    await q.forgetCopies();
    w.settingsHold.p = null;
    release();
    const item = await pending;
    await q.idle();
    // The copy of the old login is not sent; the scan is placed on the new copies.
    expect(q.allCopies()).toHaveLength(1);
    expect(q.allCopies()[0]?.slot).toBe("B100");
    expect(q.queue().find((i) => i.id === item.id)?.slot).toBe("B100");
    expect(q.queue().find((i) => i.id === item.id)?.status).toBe("owned");
    expect([...w.saved.values()].map((c) => c.slot)).toEqual(["B100"]);
  });

  it("places no scan that waits behind another one when Reset all data comes", async () => {
    const w = world((c) => created(c));
    let release = () => {};
    w.takenGate.p = new Promise<void>((r) => (release = r));
    const q = w.make();
    const first = q.scan(codeN(1), add);
    await tick();
    const second = q.scan(codeN(2), add);
    await tick();
    await q.reset();
    w.takenGate.p = null;
    release();
    const [a, b] = await Promise.all([first, second]);
    await q.idle();
    expect(a.slot).toBeNull();
    expect(b.slot).toBeNull();
    expect(w.saved.size).toBe(0);
    expect(q.allCopies()).toHaveLength(0);
    expect(q.queue()).toHaveLength(0);
    const stored = (await w.kv.get(["scan.copies", "scan.queue"])) as Record<string, unknown[]>;
    expect(stored["scan.copies"] ?? []).toHaveLength(0);
    expect(stored["scan.queue"] ?? []).toHaveLength(0);
  });

  it("places a waiting scan once when two scans come after a failed load", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    // The read of the texts is 60 s old: the refile reads again, and waits at the gate.
    w.advance(61_000);
    w.takenGate.p = new Promise<void>(() => {});
    void q.scan(codeN(1), refile);
    await tick();
    w.takenGate.p = null;
    const q2 = w.make();
    failPick(q2, 1);
    await q2.load();
    expect(q2.queue().at(-1)?.status).toBe("queued");
    // The lock is busy while two scans come: both see the waiting scan, and both queue for it.
    let release = () => {};
    const busy = new Promise<void>((r) => (release = r));
    const lock = (
      q2 as unknown as { exclusive: (f: () => Promise<void>) => Promise<void> }
    ).exclusive(() => busy);
    const more = Promise.all([q2.scan(codeN(2), add), q2.scan(codeN(3), add)]);
    await tick();
    release();
    await Promise.all([lock, more]);
    await q2.idle();
    const hash1 = await codeHash(codeN(1));
    const moved = q2.allCopies().find((c) => c.copyId === hash1);
    // B100, then one move: the refile was placed once.
    expect(moved?.history.map((h) => h.slot)).toHaveLength(2);
    expect(q2.queue().every((i) => i.status === "owned")).toBe(true);
    const slots = q2.allCopies().map((c) => c.slot);
    expect(new Set(slots).size).toBe(slots.length);
  });

  it("counts two jobs on one clone: the first to end does not free it for a sync", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    const c = await q.scan(`C-${codeN(9)}`, add);
    await q.idle();
    const clone = q.allCopies().find((x) => x.copyId === c.copyId) as Copy;
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const real = w.mv.deckForCode.bind(w.mv);
    w.mv.deckForCode = async (code) => {
      await gate;
      return real(code);
    };
    const linking = q.linkClone(clone.copyId, { code: codeN(5) });
    await tick();
    await q.sync();
    release();
    await linking;
    expect(q.allCopies().find((x) => x.copyId === clone.copyId)?.deckId).not.toBeNull();
  });
});

describe("a layout made by the editor (JSON, version 2)", () => {
  // The exact layout of the report: A..C with 1..6, capacity 100.
  const editor =
    '{"v":2,"groups":[{"primary":{"kind":"letters","from":"A","to":"C"},"secondary":{"from":1,"to":6},"capacity":100}]}';

  it("files with both fill policies without a layout error", async () => {
    for (const fill of ["last", "lowest"] as const) {
      const w = world((c) => created(c));
      w.settings.layout = editor;
      w.settings.fill = fill;
      const q = w.make();
      const a = await q.scan(codeN(1), add);
      const b = await q.scan(codeN(2), add);
      await q.idle();
      const rows = q.queue();
      expect(rows.map((r) => r.message).join("")).not.toContain("Fix the box layout");
      const slots = [a, b].map((x) => rows.find((r) => r.id === x.id)?.slot);
      expect(slots).toEqual(["A100", "A101"]);
    }
  });

  it("reads the same layout in the scan settings of the engine", async () => {
    const { parseScanSettings, defaultScanSettings } = await import("../src/scan/settings.ts");
    expect(
      parseScanSettings({ layout: editor, fillGaps: false }, defaultScanSettings()).layout,
    ).toBe(editor);
    expect(parseLayout(editor).errors).toBeUndefined();
    expect(parseLayout(editor).boxes).toHaveLength(18);
  });

  it("never dumps a whole layout into a message", async () => {
    const w = world((c) => created(c));
    // Old text parser fed with a JSON text: a short message, not the layout.
    const l = parseLayout("1 " + editor.replace(/^\{/, "x").repeat(3));
    expect((l.errors?.[0]?.message ?? "").length).toBeLessThan(120);
    // A bad JSON layout names its group.
    const bad = parseLayout(
      '{"v":2,"groups":[{"primary":{"kind":"letters","from":"A","to":"A"},"capacity":0}]}',
    );
    expect(bad.errors?.[0]?.message).toMatch(/^group 1: /);
    w.settings.layout =
      '{"v":2,"groups":[{"primary":{"kind":"letters","from":"A","to":"A"},"capacity":0}]}';
    const q = w.make();
    const item = await q.scan(codeN(1), add);
    await q.idle();
    const msg = q.queue().find((i) => i.id === item.id)?.message ?? "";
    expect(msg).toContain("Fix the box layout: group 1:");
    expect(msg.length).toBeLessThanOrEqual(200);
  });
});

describe("the deck name on an item (T-80)", () => {
  const named = (c: string): RegisterResult => ({
    kind: "owned",
    deckId: uuidOf(c),
    name: `Name of ${c.slice(0, 6)}`,
  });

  it("takes the name of the register response and keeps it after a reload", async () => {
    const w = world((c) => named(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    const item = q.queue()[0];
    expect(item?.status).toBe("owned");
    expect(item?.name).toBe(`Name of ${codeN(1).slice(0, 6)}`);
    expect(item?.slot).not.toBeNull();
    const again = w.make();
    expect(again.queue()).toEqual([]);
    await again.load();
    expect(again.queue()[0]?.name).toBe(item?.name);
    expect(again.allCopies()[0]?.name).toBe(item?.name);
  });

  it("takes the name of the codes route after a 409, with one MV call for it", async () => {
    const w = world(() => owned409);
    const q = w.make();
    await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue()[0]?.status).toBe("owned");
    expect(q.queue()[0]?.name).toBe(`Deck ${uuidOf(codeN(2))}`);
  });

  it("is null when nothing gives a name, and for a deck that is not mine", async () => {
    const w = world(() => owned409);
    w.known.set(await codeHash(codeN(3)), uuidOf(codeN(3)));
    const q = w.make();
    await q.scan(codeN(3), add);
    await q.idle();
    // A deck that kf.c knows gets its name from the public route.
    expect(q.queue()[0]).toMatchObject({ status: "owned", name: `Deck ${uuidOf(codeN(3))}` });
    // Nothing gives a name (the route does not know the code): null.
    const none = world(() => owned409);
    none.mv.deckForCode = () => Promise.resolve(null);
    none.known.set(await codeHash(codeN(5)), "uuid-known");
    const qn = none.make();
    await qn.scan(codeN(5), add);
    await qn.idle();
    expect(qn.queue()[0]).toMatchObject({ status: "owned", name: null });
    // A deck of another user is named and has its deck ID, and is not an error.
    const c = world(() => ({ kind: "claimed" }));
    const qc = c.make();
    await qc.scan(codeN(4), add);
    await qc.idle();
    expect(qc.queue()[0]).toMatchObject({
      status: "claimed",
      name: `Deck ${uuidOf(codeN(4))}`,
      deckId: uuidOf(codeN(4)),
    });
  });

  it("never holds the code", async () => {
    const w = world((c) => named(c));
    const q = w.make();
    await q.scan(codeN(5), add);
    await q.idle();
    await q.sync();
    expect(JSON.stringify(q.queue())).not.toContain(codeN(5));
  });

  it("is null in a queue that an older build stored", async () => {
    const w = world((c) => named(c));
    const q = w.make();
    await q.scan(codeN(6), add);
    await q.idle();
    const stored = w.kv.data["scan.queue"] as { item: Record<string, unknown> }[];
    for (const e of stored) {
      delete e.item["name"];
    }
    const again = w.make();
    await again.load();
    expect(again.queue()[0]?.name).toBeNull();
  });
});

describe("dismiss all and the counts of the status (T-81)", () => {
  const answers = (code: string): RegisterResult | Error => {
    if (code === codeN(2)) {
      return { kind: "claimed" };
    }
    if (code === codeN(3)) {
      return { kind: "invalid", status: 404 };
    }
    if (code === codeN(4)) {
      return { kind: "error", status: 500, retryAfterMs: null };
    }
    return created(code);
  };

  it("dismisses what is done and keeps what waits, and the status counts both", async () => {
    const w = world(answers);
    const q = w.make();
    for (const i of [1, 2, 3, 4]) {
      await q.scan(codeN(i), add);
    }
    await q.idle();
    expect(q.queue().map((i) => i.status)).toEqual(["owned", "claimed", "invalid", "error"]);
    // One scan waits: MV is not reachable without a token.
    w.tokenOk.on = false;
    await q.scan(codeN(5), add);
    await q.idle();
    expect(q.status()).toMatchObject({ left: 1, retryable: 1, dismissable: 4 });

    await q.dismissAll();
    expect(q.queue().map((i) => i.status)).toEqual(["queued"]);
    expect(q.status()).toMatchObject({ left: 1, retryable: 0, dismissable: 0 });
    // The code of the dismissed error is gone from the storage; the waiting one stays.
    const stored = JSON.stringify(w.kv.data["scan.queue"]);
    expect(stored).not.toContain(codeN(4));
    expect(stored).toContain(codeN(5));
    // The waiting scan still runs when MV is back.
    w.tokenOk.on = true;
    await q.retryAll();
    await q.idle();
    expect(q.queue()[0]?.status).toBe("owned");
  });

  it("keeps a scan that MV works on now", async () => {
    const w = world(answers);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const real = w.mv.register.bind(w.mv);
    w.mv.register = async (t, code) => {
      if (code === codeN(6)) {
        await gate;
      }
      return real(t, code);
    };
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    await q.scan(codeN(6), add);
    await new Promise((r) => setTimeout(r, 10));
    expect(q.queue().map((i) => i.status)).toEqual(["owned", "working"]);
    expect(q.status().dismissable).toBe(1);
    await q.dismissAll();
    expect(q.queue().map((i) => i.status)).toEqual(["working"]);
    release();
    await q.idle();
    expect(q.queue().map((i) => i.status)).toEqual(["owned"]);
  });

  it("is on the bridge, with no argument to check, and the answers hold no code", async () => {
    const { desktopEngine } = await import("../src/engine/scan.ts");
    const w = world(answers);
    const e = desktopEngine(w.make(), {
      get: () =>
        Promise.resolve({ layout, enabled: true, rescan: "keep" as const, fill: "last" as const }),
      set: () => Promise.resolve(),
    });
    await e.scan(codeN(4), add);
    await new Promise((r) => setTimeout(r, 10));
    expect(await e.status()).toMatchObject({ retryable: 1, dismissable: 1 });
    await e.dismissAll();
    expect(await e.queue()).toEqual([]);
    expect(await e.status()).toMatchObject({ retryable: 0, dismissable: 0 });
  });
});

describe("review fixes of the name and the status (T-80, T-81)", () => {
  const id = "8e1f2a3b-0000-4000-8000-123456789abc";
  const url = `https://www.keyforgegame.com/deck-details/${id}`;
  const named = (): RegisterResult => ({ kind: "owned", deckId: id, name: "The Deck" });

  it("keeps the name when a code joins a deck URL (add), and a rescan shows it", async () => {
    const w = world(named);
    const q = w.make();
    await q.scan(url, add);
    await q.idle();
    expect(q.allCopies()[0]?.name ?? null).toBeNull();
    await q.scan(codeN(1), add);
    await q.idle();
    const copies = q.allCopies().filter((c) => c.slot !== null);
    expect(copies).toHaveLength(1);
    expect(copies[0]?.name).toBe("The Deck");
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue().at(-1)?.name).toBe("The Deck");
  });

  it("keeps the name when a deck URL refiles a named copy", async () => {
    const w = world(named);
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    await q.scan(url, { mode: "refile", fileAway: true });
    await q.idle();
    const copies = q.allCopies().filter((c) => c.slot !== null);
    expect(copies).toHaveLength(1);
    expect(copies[0]?.name).toBe("The Deck");
    expect(q.queue().at(-1)?.name).toBe("The Deck");
  });

  it("gives the name to an older failed scan that a later scan completes", async () => {
    let bad = true;
    const w = world((c) =>
      bad
        ? { kind: "error", status: 500, retryAfterMs: null }
        : ({ ...created(c), name: "N" } as RegisterResult),
    );
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    bad = false;
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue().map((i) => i.name)).toEqual(["N"]);
  });

  it("counts a stored queue right after a restart, through the engine", async () => {
    const { desktopEngine } = await import("../src/engine/scan.ts");
    const w = world(() => ({ kind: "error", status: 500, retryAfterMs: null }));
    const first = w.make();
    await first.scan(codeN(1), add);
    await first.idle();
    const e = desktopEngine(w.make(), {
      get: () =>
        Promise.resolve({ layout, enabled: true, rescan: "keep" as const, fill: "last" as const }),
      set: () => Promise.resolve(),
    });
    expect(await e.status()).toMatchObject({ retryable: 1, dismissable: 1 });
    const e2 = desktopEngine(w.make(), {
      get: () =>
        Promise.resolve({ layout, enabled: true, rescan: "keep" as const, fill: "last" as const }),
      set: () => Promise.resolve(),
    });
    expect(await e2.queue()).toHaveLength(1);
  });
});

type Loc = "ok" | "unknown" | "invalid" | "unsupported" | "error";
/** A locate that answers each deck of a batch by itself. */
const each =
  (f: (id: string, text: string) => Promise<Loc>) =>
  async (items: { deckId: string; location: string }[]): Promise<Map<string, Loc>> =>
    new Map(
      await Promise.all(
        items.map(async (i) => [locKey(i.deckId), await f(i.deckId, i.location)] as const),
      ),
    );

describe("a new deck is done when Decks has it (T-294)", () => {
  it("goes registered, labelled, waiting for Decks, done, and writes the label as text", async () => {
    // The answer has the name: no extra MV call moves the fake clock between the polls.
    const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
    const asked: { id: string; text: string; at: number }[] = [];
    let unknown = 3;
    w.kfc.locate = each((id, text) => {
      asked.push({ id, text, at: w.clock() });
      return Promise.resolve(unknown-- > 0 ? "unknown" : "ok");
    });
    const q = w.make();
    const stages: (string | null)[] = [];
    q.onChange(() => stages.push(q.queue()[0]?.stage ?? null));
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", stage: "done", slot: "B100" });
    expect(stages).toContain("registered");
    expect(stages).toContain("importing");
    expect(q.queue()[0]?.message).toBe("");
    expect(asked).toHaveLength(4);
    expect(asked.every((a) => a.text === "B100")).toBe(true);
    // Backoff: x1.3 each poll from 5 s.
    const gaps = asked.slice(1).map((a, i) => a.at - (asked[i]?.at ?? 0));
    expect(gaps).toEqual([6_500, 8_450, 10_985]);
    expect(JSON.stringify([q.queue(), w.kv.data["scan.queue"]])).not.toContain(codeN(1));
  });

  it("shows the waiting item and counts it, while the next scan is not held up", async () => {
    const w = world((c) => created(c));
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    w.kfc.locate = each(async () => {
      await gate;
      return "ok";
    });
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.scan(codeN(2), add);
    await new Promise((r) => setTimeout(r, 30));
    expect(q.queue().map((i) => i.status)).toEqual(["waiting", "waiting"]);
    expect(q.status()).toMatchObject({ waiting: 2, left: 0, dismissable: 0, retryable: 0 });
    await q.dismissAll();
    expect(q.queue()).toHaveLength(2);
    release();
    await q.idle();
    expect(q.queue().map((i) => i.status)).toEqual(["owned", "owned"]);
  });

  it("goes on after a worker restart, and stops after 27 polls with an error that Retry resumes", async () => {
    const w = world((c) => created(c));
    let mode: "unknown" | "ok" = "unknown";
    let polls = 0;
    w.kfc.locate = each(() => {
      polls++;
      return Promise.resolve(mode);
    });
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(polls).toBe(27);
    expect(q.queue()[0]).toMatchObject({ status: "error", stage: "importing" });
    expect(q.status()).toMatchObject({ retryable: 1, dismissable: 1 });
    mode = "ok";
    await q.retryAll();
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", stage: "done" });
  });

  it("goes on after a worker restart: the second worker reads the stored wait and polls itself", async () => {
    const v = world((c) => created(c));
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let callsA = 0;
    v.kfc.locate = async () => {
      callsA++;
      await gate;
      return new Map();
    };
    const a = v.make();
    await a.scan(codeN(2), add);
    await new Promise((r) => setTimeout(r, 20));
    // The first worker is in its poll. Its stored item waits, and it has the next poll time.
    expect(callsA).toBe(1);
    const stored = v.kv.data["scan.queue"] as {
      item: { status: string };
      wait?: { tries: number };
    }[];
    expect(stored).toHaveLength(1);
    expect(stored[0]?.item.status).toBe("waiting");
    expect(stored[0]?.wait).toMatchObject({ tries: 0 });
    // The second worker (a restart) polls with its own calls, and ends the wait.
    let callsB = 0;
    v.kfc.locate = each(() => {
      callsB++;
      return Promise.resolve("ok");
    });
    const b = v.make();
    await b.load();
    await b.idle();
    expect(callsB).toBe(1);
    expect(b.queue()[0]).toMatchObject({ status: "owned", stage: "done" });
    release();
    await a.idle();
  });

  it("never writes the label again after an ok poll", async () => {
    const w = world((c) => created(c));
    let calls = 0;
    w.kfc.locate = each(() => {
      calls++;
      return Promise.resolve(calls < 2 ? "unknown" : "ok");
    });
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(calls).toBe(2);
    // Later syncs, scans of other decks and restarts do not poll this deck again.
    await q.sync();
    w.advance(3_600_000);
    await q.scan(codeN(2), add);
    await q.idle();
    const again = w.make();
    await again.load();
    await again.idle();
    expect(calls).toBe(3);
    expect(q.queue()[0]).toMatchObject({ status: "owned", stage: "done" });
  });

  it("says that the deck is not loaded or cannot be claimed after 12 polls", async () => {
    const w = world((c) => created(c));
    w.kfc.locate = each(() => Promise.resolve("unknown"));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.message).toBe(
      "Decks has not loaded this deck, or this account cannot claim it. Retry later",
    );
  });

  it("takes its turns at a pace that the sync engine shares", async () => {
    const w = world((c) => created(c));
    const pacer = new MvPacer(w.clock, (ms) => {
      w.advance(ms);
      return Promise.resolve();
    });
    const q = w.make(pacer);
    await q.load();
    // The engine got a 429 on its own MV call: the queue waits the doubled gap too.
    pacer.lastMv = w.clock();
    pacer.slow(null);
    const t0 = w.clock();
    await q.scan(codeN(1), add);
    await q.idle();
    const reg = w.mvCalls.find((c) => c.kind === "register");
    expect((reg?.at ?? 0) - t0).toBeGreaterThanOrEqual(10_000);
    // A scan that MV answered well brings the pace back for both.
    expect(pacer.wait).toBe(5_000);
    expect(pacer.lastMv).toBeGreaterThan(t0);
  });

  it("slows the shared MV pace when the import gets a 429", async () => {
    const { MvRateLimit } = await import("../src/sites/mv.ts");
    const w = world((c) => created(c));
    const q = w.make();
    await q.load();
    await q.paced(() => Promise.reject(new MvRateLimit(null))).catch(() => undefined);
    expect(q.status().banner).toContain("Master Vault is slow");
    // A scan that comes next waits the doubled gap before its register call.
    const t0 = w.clock();
    await q.scan(codeN(1), add);
    await q.idle();
    const reg = w.mvCalls.find((c) => c.kind === "register");
    expect((reg?.at ?? 0) - t0).toBeGreaterThanOrEqual(10_000);
  });

  it("is done at once on a server without the locations route", async () => {
    const w = world((c) => created(c));
    w.kfc.locate = each(() => Promise.resolve("unsupported"));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", stage: "done" });
  });

  it("does not wait when File away is off", async () => {
    const w = world((c) => created(c));
    let asked = 0;
    w.kfc.locate = each(() => {
      asked++;
      return Promise.resolve("unknown");
    });
    w.settings.enabled = false;
    const q = w.make();
    await q.scan(codeN(1));
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", stage: "done" });
    expect(asked).toBe(0);
  });
});

describe("Kfc.locate", () => {
  const sign = () => ({
    json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
  });

  it("sends deck and label only, and reads the result of each deck", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("PUT", /\/api\/amasser\/locations$/, () => ({
        json: {
          results: [
            { deckId: "a", result: "ok" },
            { deckId: "b", result: "unknown" },
          ],
        },
      }));
    const r = await new Kfc(net.fetch, Date.now, 1).locate("r", [
      { deckId: "a", location: "B1" },
      { deckId: "b", location: "B2" },
    ]);
    expect([...r]).toEqual([
      ["a", "ok"],
      ["b", "unknown"],
    ]);
    const put = net.calls.find((c) => c.method === "PUT");
    expect(put?.body).toEqual({
      items: [
        { deckId: "a", location: "B1" },
        { deckId: "b", location: "B2" },
      ],
    });
  });

  it("answers unsupported on a 404 and throws on an odd body", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const none = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("PUT", /\/api\/amasser\/locations$/, () => ({ status: 404, json: {} }));
    const r = await new Kfc(none.fetch, Date.now, 1).locate("r", [{ deckId: "a", location: "B1" }]);
    expect(r.get("a")).toBe("unsupported");
    const odd = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("PUT", /\/api\/amasser\/locations$/, () => ({ json: { nope: 1 } }));
    await expect(
      new Kfc(odd.fetch, Date.now, 1).locate("r", [{ deckId: "a", location: "B1" }]),
    ).rejects.toThrow("unexpected body");
  });
});

describe("the account of a scan on the status (T-295)", () => {
  it("puts the account in the status, refreshes when a scan starts, and follows the cookie", async () => {
    const { desktopEngine } = await import("../src/engine/scan.ts");
    const { scanAccountReader } = await import("../src/scan/account.ts");
    const w = world((c) => created(c));
    let token = "t-ada";
    let calls = 0;
    const account = scanAccountReader({
      access: () => Promise.resolve(true),
      token: () => Promise.resolve(token),
      whoami: (t) => {
        calls++;
        return Promise.resolve(
          t === "t-ada" ? { id: "1", username: "ada" } : { id: "2", username: "bob" },
        );
      },
      now: () => w.clock(),
    });
    const e = desktopEngine(
      w.make(),
      {
        get: () =>
          Promise.resolve({
            layout,
            enabled: true,
            rescan: "keep" as const,
            fill: "last" as const,
          }),
        set: () => Promise.resolve(),
      },
      account,
    );
    expect(await e.status()).toMatchObject({
      scanAccount: { id: "1", name: "ada" },
      scanAccountState: "ok",
      left: 0,
    });
    await e.scan(codeN(1), add);
    await new Promise((r) => setTimeout(r, 10));
    token = "t-bob";
    expect(await e.status()).toMatchObject({
      scanAccount: { name: "bob" },
      scanAccountState: "ok",
    });
    expect(await e.refreshAccount()).toMatchObject({ scanAccount: { name: "bob" } });
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(await e.status())).not.toContain('t-bob"');
  });

  it("tells the account reader when MV answers a register with a 401", async () => {
    const { AuthError } = await import("../src/http.ts");
    const w = world(() => new AuthError(401, "https://www.keyforgegame.com/api/decks/v2/", null));
    let failed = 0;
    const q = new ScanQueue({
      kv: w.kv,
      mv: w.mv,
      kfc: w.kfc,
      token: () => Promise.resolve("tok"),
      settings: () => Promise.resolve(w.settings),
      mvAuthFailed: () => failed++,
      now: w.clock,
      sleep: () => Promise.resolve(),
    });
    await q.scan(codeN(1), add);
    await q.idle();
    expect(failed).toBe(1);
  });
});

describe("the limits of kf.c on the waiting polls (decks 21e5375)", () => {
  it("asks for one deck at a time, the oldest first, and the next one at once when it is done", async () => {
    const w = world((c) => created(c));
    const asked: { id: string; at: number }[] = [];
    w.kfc.locate = async (items) => {
      for (const i of items) {
        asked.push({ id: i.deckId, at: w.clock() });
      }
      // The oldest deck is not loaded until all three are registered and waiting.
      return new Map(
        items.map((i) => {
          const wait = i.deckId === uuidOf(codeN(1)) && w.mined.length < 3;
          return [locKey(i.deckId), wait ? "unknown" : "ok"] as const;
        }),
      );
    };
    // A virtual clock: the MV loop and the waiting loop sleep in the same time.
    w.virtual.on = true;
    const q = w.make();
    for (let i = 1; i <= 3; i++) {
      await q.scan(codeN(i), add);
    }
    await w.drive(() => q.queue().length === 3 && q.queue().every((i) => i.status === "owned"));
    const ids = asked.map((a) => a.id);
    // One deck in each request, and the younger decks wait until the oldest is done.
    const first = uuidOf(codeN(1));
    const lastOfFirst = ids.lastIndexOf(first);
    expect(ids.slice(0, lastOfFirst + 1).every((id) => id === first)).toBe(true);
    expect(lastOfFirst).toBeGreaterThan(0);
    expect(ids.slice(lastOfFirst + 1)).toEqual([uuidOf(codeN(2)), uuidOf(codeN(3))]);
    // The next deck is asked at once: no wait between the end of the oldest and its poll.
    expect(asked[lastOfFirst + 1]!.at).toBe(asked[lastOfFirst]!.at);
    expect(q.queue().every((i) => i.status === "owned")).toBe(true);
  });

  it("passes a deck that Decks never loads, and goes on with the next one", async () => {
    const w = world((c) => created(c));
    const polls = new Map<string, number>();
    w.kfc.locate = async (items) => {
      for (const i of items) {
        polls.set(i.deckId, (polls.get(i.deckId) ?? 0) + 1);
      }
      return new Map(
        items.map(
          (i) => [locKey(i.deckId), i.deckId === uuidOf(codeN(1)) ? "unknown" : "ok"] as const,
        ),
      );
    };
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.scan(codeN(2), add);
    await q.idle();
    expect(polls.get(uuidOf(codeN(1)))).toBe(27);
    expect(polls.get(uuidOf(codeN(2)))).toBe(1);
    expect(q.queue().map((i) => i.status)).toEqual(["error", "owned"]);
    expect(q.queue()[0]).toMatchObject({ stage: "importing" });
    expect(q.queue()[0]?.message).toContain("has not loaded this deck");
  });

  it("backs off the whole loop on a 429 with Retry-After, and does not count it as a poll", async () => {
    const { HttpError } = await import("../src/http.ts");
    const w = world((c) => created(c));
    const at: number[] = [];
    let n = 0;
    w.kfc.locate = (items) => {
      at.push(w.clock());
      if (++n <= 3) {
        const e = new HttpError(429, "https://decks.keyforge.cards/api/amasser/locations", null);
        e.retryAfterMs = n === 1 ? 90_000 : 0;
        return Promise.reject(e);
      }
      return Promise.resolve(new Map(items.map((i) => [locKey(i.deckId), "unknown"] as const)));
    };
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    // Three 429s, then 27 polls that found no deck: the 429s did not use up the 27.
    expect(at).toHaveLength(3 + 27);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(90_000);
    // With no Retry-After it waits at least 30 s, and doubles when it repeats.
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(60_000);
    expect(q.queue()[0]).toMatchObject({ status: "error", stage: "importing" });
  });

  it("stops after repeated 429s and keeps the decks waiting", async () => {
    const { HttpError } = await import("../src/http.ts");
    const w = world((c) => created(c));
    let n = 0;
    w.kfc.locate = () => {
      n++;
      return Promise.reject(new HttpError(429, "https://decks.keyforge.cards/x", null));
    };
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(n).toBe(6);
    expect(q.queue()[0]?.status).toBe("waiting");
    expect(q.status().banner).toContain("busy");
  });

  it("ends a deck with invalid text as an error, not a poll forever", async () => {
    const w = world((c) => created(c));
    w.kfc.locate = async (items) =>
      new Map(items.map((i) => [locKey(i.deckId), "invalid"] as const));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "error" });
    expect(q.queue()[0]?.message).toContain("location text");
  });
});

describe("Kfc.locate under the limits", () => {
  const sign = () => ({
    json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
  });

  it("splits 450 decks into batches of 200, and reads invalid", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("PUT", /\/api\/amasser\/locations$/, (r) => ({
        json: {
          results: (r.body as { items: { deckId: string }[] }).items.map((i) => ({
            deckId: i.deckId,
            result: i.deckId === "d0" ? "invalid" : "ok",
          })),
        },
      }));
    const items = Array.from({ length: 450 }, (_, i) => ({ deckId: `d${i}`, location: "B1" }));
    const out = await new Kfc(net.fetch, Date.now, 1).locate("r", items);
    expect(net.calls.filter((c) => c.method === "PUT")).toHaveLength(3);
    expect(out.size).toBe(450);
    expect(out.get("d0")).toBe("invalid");
  });

  it("does not retry a 429 inside, and gives the Retry-After to the caller", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("PUT", /\/api\/amasser\/locations$/, () => ({
        status: 429,
        json: {},
        headers: { "retry-after": "42" },
      }));
    const err = await new Kfc(net.fetch, Date.now, 1)
      .locate("r", [{ deckId: "a", location: "B1" }])
      .catch((e: unknown) => e);
    expect(net.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect((err as { status: number; retryAfterMs: number }).status).toBe(429);
    expect((err as { retryAfterMs: number }).retryAfterMs).toBe(42_000);
  });
});

describe("the taken slots come from the Location texts (T-294)", () => {
  // The real layout of the user: A1 holds 60 (sleeved), A2, B3-B4, C1-C5, D1-D6, E1-E6.
  const real = JSON.stringify({
    v: 2,
    groups: [
      {
        primary: { kind: "letters", from: "A", to: "A" },
        secondary: { from: 1, to: 2 },
        capacity: 100,
        perBox: { A1: 60 },
      },
      {
        primary: { kind: "letters", from: "B", to: "B" },
        secondary: { from: 3, to: 4 },
        capacity: 100,
      },
      {
        primary: { kind: "letters", from: "C", to: "C" },
        secondary: { from: 1, to: 5 },
        capacity: 100,
      },
      {
        primary: { kind: "letters", from: "D", to: "D" },
        secondary: { from: 1, to: 6 },
        capacity: 100,
      },
      {
        primary: { kind: "letters", from: "E", to: "E" },
        secondary: { from: 1, to: 6 },
        capacity: 100,
      },
    ],
  });
  const a1 = Array.from({ length: 60 }, (_, i) => `A1${String(i).padStart(2, "0")}`);

  const scanOne = async (w: ReturnType<typeof world>, n = 1) => {
    w.settings.layout = real;
    const q = w.make();
    await q.scan(codeN(n), add);
    await q.idle();
    return q;
  };

  it("counts the texts A100 to A159 as taken: the next deck goes to A200", async () => {
    const w = world((c) => created(c));
    w.textsNow.v = a1;
    const q = await scanOne(w);
    expect(q.queue()[0]?.slot).toBe("A200");
  });

  it("ignores a free text that the layout cannot split", async () => {
    const w = world((c) => created(c));
    w.textsNow.v = ["C 24", "Shelf by the door", "", "A1", "zz9"];
    const q = await scanOne(w);
    expect(q.queue()[0]?.slot).toBe("A100");
  });

  it("counts the texts that a person wrote: spaces, dashes, case", async () => {
    const w = world((c) => created(c));
    // Edited by hand or imported from Archivist: "A1 00" means box A1, position 00.
    w.textsNow.v = ["a1 00", "A1-01", " a1_02 ", "A1.03"];
    const q = await scanOne(w);
    expect(q.queue()[0]?.slot).toBe("A104");
  });

  it("ignores a hand-written text that is not a slot (no arithmetic on digits)", async () => {
    const w = world((c) => created(c));
    w.textsNow.v = ["A1 5", "A1 60"];
    const q = await scanOne(w);
    expect(q.queue()[0]?.slot).toBe("A100");
  });

  it("counts the text of a clone: it occupies a slot", async () => {
    const w = world((c) => created(c));
    // The Kfc client puts the main texts and the clone texts in one list.
    w.textsNow.v = ["A100", "A101", "A102"];
    const q = await scanOne(w);
    expect(q.queue()[0]?.slot).toBe("A103");
  });

  it("merges the texts with the slots of the local copies", async () => {
    const w = world((c) => created(c));
    w.textsNow.v = ["A100"];
    const q = await scanOne(w);
    expect(q.queue()[0]?.slot).toBe("A101");
    await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue()[1]?.slot).toBe("A102");
  });

  it("falls back to the taken ranges when the texts route answers 404", async () => {
    const w = world((c) => created(c));
    w.textsNow.v = null;
    w.takenNow.v = new Map([["A1", [[0, 9]]]]);
    const q = await scanOne(w);
    expect(q.queue()[0]?.slot).toBe("A110");
    expect(w.textsNow.reads).toBe(1);
    // An old server still gets box and pos.
    expect([...w.saved.values()][0]).toMatchObject({ box: "A1", pos: 10 });
  });

  it("stops sending box and pos once the server serves the texts", async () => {
    const w = world((c) => created(c));
    w.textsNow.v = [];
    const q = await scanOne(w);
    const sent = [...w.saved.values()][0];
    expect(sent?.slot).toBe("A100");
    expect(sent?.box ?? null).toBeNull();
    expect(sent?.pos ?? null).toBeNull();
    expect(q.allCopies()[0]?.box).toBe("A1");
  });

  it("uses its own copies when the read of the texts fails, and never blocks the scan", async () => {
    const w = world((c) => created(c));
    w.textsNow.v = new Error("timeout");
    const q = await scanOne(w);
    expect(q.queue()[0]).toMatchObject({ status: "owned", slot: "A100" });
  });

  it("reads the texts again after a sync, and uses what it reads", async () => {
    const w = world((c) => created(c));
    w.textsNow.v = ["A100"];
    const q = await scanOne(w);
    expect(q.queue()[0]?.slot).toBe("A101");
    // Somebody filled more slots on the site: the next read after the sync sees them.
    w.textsNow.v = ["A100", "A101", "A102", "A103", "A104"];
    const before = w.textsNow.reads;
    await q.sync();
    await q.scan(codeN(2), add);
    await q.idle();
    expect(w.textsNow.reads).toBeGreaterThan(before);
    expect(q.queue().at(-1)?.slot).toBe("A105");
  });
});

describe("Kfc.locationTexts", () => {
  const sign = () => ({
    json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
  });

  it("reads the pages, with the main texts and the clone texts", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("GET", /\/api\/amasser\/locations\?limit=500$/, () => ({
        json: {
          items: [
            { deckId: "a", location: "A100", clones: [{ clone: 1, location: "A101" }] },
            { deckId: "b", location: "", clones: [] },
          ],
          next: "b",
        },
      }))
      .on("GET", /\/api\/amasser\/locations\?limit=500&after=b$/, () => ({
        json: { items: [{ deckId: "c", location: "C 24", clones: [] }], next: null },
      }));
    expect(await new Kfc(net.fetch, Date.now, 1).locationTexts("r")).toEqual([
      "A100",
      "A101",
      "C 24",
    ]);
  });

  it("answers null on a 404, and throws on an odd body or more than 40 pages", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    const none = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("GET", /\/api\/amasser\/locations/, () => ({ status: 404, json: {} }));
    expect(await new Kfc(none.fetch, Date.now, 1).locationTexts("r")).toBeNull();
    const odd = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("GET", /\/api\/amasser\/locations/, () => ({ json: { nope: 1 } }));
    await expect(new Kfc(odd.fetch, Date.now, 1).locationTexts("r")).rejects.toThrow("unexpected");
    let n = 0;
    const endless = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", sign)
      .on("GET", /\/api\/amasser\/locations/, () => ({
        json: { items: [], next: `d${++n}` },
      }));
    await expect(new Kfc(endless.fetch, Date.now, 1).locationTexts("r")).rejects.toThrow("more");
    expect(n).toBe(40);
  });
});

describe("one shared timer for the waiting decks (review)", () => {
  it("polls the oldest deck alone: 50 scans make one request for each poll", async () => {
    const w = world((c) => created(c));
    const sizes: number[] = [];
    w.kfc.locate = async (items) => {
      sizes.push(items.length);
      return new Map(items.map((i) => [locKey(i.deckId), "unknown"] as const));
    };
    w.virtual.on = true;
    const q = w.make();
    for (let i = 1; i <= 50; i++) {
      await q.scan(codeN(i), add);
    }
    await w.drive(
      () => q.status().left === 0 && q.status().waiting === 0 && q.queue().length === 50,
    );
    // Each deck gets at most 27 polls, and every poll carries one deck.
    expect(sizes.length).toBeLessThanOrEqual(50 * 27);
    expect(Math.max(...sizes)).toBe(1);
    expect(q.queue().every((i) => i.status === "error")).toBe(true);
  });

  it("asks a deck no more than 27 times", async () => {
    const w = world((c) => created(c));
    let polls = 0;
    w.kfc.locate = async (items) => {
      polls += items.length;
      return new Map(items.map((i) => [locKey(i.deckId), "unknown"] as const));
    };
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(polls).toBe(27);
  });
});

describe("a failed read of the texts (review)", () => {
  const real = JSON.stringify({
    v: 2,
    groups: [
      {
        primary: { kind: "letters", from: "A", to: "A" },
        secondary: { from: 1, to: 2 },
        capacity: 100,
      },
      {
        primary: { kind: "letters", from: "C", to: "C" },
        secondary: { from: 1, to: 5 },
        capacity: 100,
      },
    ],
  });

  it("reuses the last good texts, so that an imported label is not handed out twice", async () => {
    const w = world((c) => created(c));
    w.settings.layout = real;
    w.settings.fill = "lowest";
    w.textsNow.v = ["A100", "A101"];
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.slot).toBe("A102");
    // The read fails (a 429 on a late page): the imported texts A100 and A101 still count.
    w.advance(61_000);
    w.textsNow.v = new Error("429");
    await q.scan(codeN(2), add);
    await q.idle();
    expect(q.queue()[1]?.slot).toBe("A103");
  });

  it("leaves a deck unfiled when the server serves texts but none could be read", async () => {
    const w = world((c) => created(c));
    w.settings.layout = real;
    w.textsNow.v = [];
    const first = w.make();
    await first.scan(codeN(1), add);
    await first.idle();
    // The extension restarted, and the read fails: no blind pick.
    w.textsNow.v = new Error("timeout");
    const q = w.make();
    await q.scan(codeN(2), add);
    await q.idle();
    const item = q.queue().at(-1);
    expect(item?.slot).toBeNull();
    expect(item?.message).toBe("Could not read your locations from keyforge.cards, try again");
    expect(item?.status).toBe("owned");
    // It reads again soon, and the next scan is filed.
    w.textsNow.v = [];
    w.advance(11_000);
    await q.scan(codeN(3), add);
    await q.idle();
    expect(q.queue().at(-1)?.slot).toBe("A101");
  });

  it("still files locally when the server never served texts and the read fails", async () => {
    const w = world((c) => created(c));
    w.settings.layout = real;
    w.textsNow.v = new Error("down");
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.slot).toBe("A100");
  });

  it("reads the texts again only after a minute, or after a sync", async () => {
    const w = world((c) => created(c));
    w.settings.layout = real;
    w.textsNow.v = [];
    const q = w.make();
    for (const n of [1, 2, 3]) {
      await q.scan(codeN(n), add);
      await q.idle();
    }
    expect(w.textsNow.reads).toBe(1);
    w.advance(61_000);
    await q.scan(codeN(4), add);
    await q.idle();
    expect(w.textsNow.reads).toBe(2);
    await q.sync();
    await q.scan(codeN(5), add);
    await q.idle();
    expect(w.textsNow.reads).toBe(3);
  });

  it("does not split thousands of texts again for each pick", async () => {
    const w = world((c) => created(c));
    w.settings.layout = real;
    w.textsNow.v = Array.from({ length: 20_000 }, (_, i) => `Shelf ${i}`);
    const q = w.make();
    const t0 = performance.now();
    for (let n = 1; n <= 12; n++) {
      await q.scan(codeN(n), add);
    }
    await q.idle();
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(q.queue().at(-1)?.slot).toBe("A111");
  });
});

describe("Kfc.locationTexts on a 429", () => {
  it("waits for the Retry-After of a page and reads it again", async () => {
    const { FakeFetch } = await import("./fakes.ts");
    const { Kfc } = await import("../src/sites/kfc.ts");
    let hits = 0;
    const net = new FakeFetch()
      .on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
        json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
      }))
      .on("GET", /\/api\/amasser\/locations\?limit=500$/, () => ({
        json: { items: [{ deckId: "a", location: "A100", clones: [] }], next: "a" },
      }))
      .on("GET", /\/api\/amasser\/locations\?limit=500&after=a$/, () =>
        ++hits === 1
          ? { status: 429, json: {}, headers: { "retry-after": "0" } }
          : { json: { items: [{ deckId: "b", location: "A101", clones: [] }], next: null } },
      );
    const out = await new Kfc(net.fetch, Date.now, 1).locationTexts("r");
    expect(out).toEqual(["A100", "A101"]);
    expect(hits).toBe(2);
  });
});

describe("claimed decks, names, repeat scans and edits of the location (feedback batch)", () => {
  const engineOf = async (q: ScanQueue) => {
    const { desktopEngine } = await import("../src/engine/scan.ts");
    return desktopEngine(q, {
      get: () =>
        Promise.resolve({ layout, enabled: true, rescan: "keep" as const, fill: "last" as const }),
      set: () => Promise.resolve(),
    });
  };

  describe("a deck that another user owns", () => {
    it("gets a slot, a copy on kf.c with the deck, and its name; it is not an error", async () => {
      const w = world(() => ({ kind: "claimed" }));
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      expect(q.queue()[0]).toMatchObject({
        status: "claimed",
        slot: "B100",
        deckId: uuidOf(codeN(1)),
        name: `Deck ${uuidOf(codeN(1))}`,
        stage: "done",
        message: "Claimed by another user",
      });
      expect(q.status()).toMatchObject({ retryable: 0, dismissable: 1 });
      const copy = [...w.saved.values()][0];
      expect(copy).toMatchObject({ status: "claimed", slot: "B100", deckId: uuidOf(codeN(1)) });
      // It is marked as mine on kf.c, once.
      expect(w.mined).toEqual([uuidOf(codeN(1))]);
      expect(JSON.stringify([...w.saved.values()])).not.toContain(codeN(1));
    });

    it("goes registered, labelled, waiting for Decks, done, and stays claimed", async () => {
      const w = world(() => ({ kind: "claimed" }));
      const asked: string[] = [];
      let unknown = 2;
      w.kfc.locate = each((_id, text) => {
        asked.push(text);
        return Promise.resolve(unknown-- > 0 ? "unknown" : "ok");
      });
      const q = w.make();
      const stages: (string | null)[] = [];
      const statuses: string[] = [];
      q.onChange(() => {
        stages.push(q.queue()[0]?.stage ?? null);
        statuses.push(q.queue()[0]?.status ?? "");
      });
      await q.scan(codeN(1), add);
      await q.idle();
      expect(stages).toContain("registered");
      expect(stages).toContain("importing");
      // A claimed deck keeps its status while it waits.
      expect(statuses).not.toContain("waiting");
      expect(asked).toEqual(["B100", "B100", "B100"]);
      expect(q.queue()[0]).toMatchObject({
        status: "claimed",
        stage: "done",
        slot: "B100",
        message: "Claimed by another user",
      });
      expect(w.mined).toEqual([uuidOf(codeN(1))]);
      expect(w.saved.get(q.queue()[0]?.copyId ?? "")).toMatchObject({
        status: "claimed",
        slot: "B100",
      });
    });

    it("marks the deck once: a repeat scan, and a scan after a dismiss, do not ask again", async () => {
      const w = world(() => ({ kind: "claimed" }));
      const q = w.make();
      const a = await q.scan(codeN(1), add);
      await q.idle();
      await q.scan(codeN(1), add);
      await q.idle();
      expect(w.mined).toHaveLength(1);
      await q.dismiss(a.id);
      await q.scan(codeN(1), add);
      await q.idle();
      expect(w.mined).toHaveLength(1);
      expect(q.queue()[0]).toMatchObject({ status: "claimed", slot: "B100" });
    });

    it("marks no deck that is not known: a claimed code that the public route does not know", async () => {
      const w = world(() => ({ kind: "claimed" }));
      w.mv.deckForCode = () => Promise.resolve(null);
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      expect(w.mined).toEqual([]);
      expect(q.queue()[0]).toMatchObject({ status: "claimed", deckId: null, slot: "B100" });
    });

    it("is filed also when the public route fails, and the next scan goes on", async () => {
      const { MvRateLimit } = await import("../src/sites/mv.ts");
      const w = world((c) => (c === codeN(1) ? { kind: "claimed" } : created(c)));
      let n = 0;
      const real = w.mv.deckForCode.bind(w.mv);
      w.mv.deckForCode = (code) => (++n === 1 ? Promise.reject(new MvRateLimit(null)) : real(code));
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.scan(codeN(2), add);
      await q.idle();
      const [a, b] = q.queue();
      expect(a).toMatchObject({ status: "claimed", slot: "B100", deckId: null });
      expect(b).toMatchObject({ status: "owned", slot: "B101" });
      expect([...w.saved.values()].find((c) => c.status === "claimed")?.slot).toBe("B100");
    });

    it("takes the deck of a claimed code from MV, not from a stale hash on kf.c", async () => {
      const w = world(() => ({ kind: "claimed" }));
      w.known.set(await codeHash(codeN(1)), "uuid-stale");
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      expect(q.queue()[0]).toMatchObject({ status: "claimed", deckId: uuidOf(codeN(1)) });
      expect(w.mined).toEqual([uuidOf(codeN(1))]);
    });

    it("does not mark a deck when MV does not answer, and files it with what is known", async () => {
      const w = world(() => ({ kind: "claimed" }));
      w.known.set(await codeHash(codeN(1)), "uuid-stale");
      w.mv.deckForCode = () => Promise.reject(new Error("net"));
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      expect(w.mined).toEqual([]);
      expect(q.queue()[0]).toMatchObject({ status: "claimed", slot: "B100", deckId: "uuid-stale" });
    });

    it("files a claimed deck when kf.c fails on mine, and the waiting loop marks it later", async () => {
      const w = world(() => ({ kind: "claimed" }));
      let fails = 2;
      w.kfc.mine = (ids) => {
        if (fails-- > 0) {
          return Promise.reject(new HttpError(503, "https://decks.keyforge.cards/x", null));
        }
        w.mined.push(...ids);
        return Promise.resolve();
      };
      w.kfc.locate = each(() => Promise.resolve("ok"));
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      // MV was asked once to register; the queue was not paused; the deck was filed.
      expect(w.mvCalls.filter((c) => c.kind === "register")).toHaveLength(1);
      expect(q.status().banner).toBe("");
      expect(q.queue()[0]).toMatchObject({
        status: "claimed",
        stage: "done",
        slot: "B100",
        message: "Claimed by another user",
      });
      expect(w.mined).toEqual([uuidOf(codeN(1))]);
      expect(JSON.stringify(w.kv.data["scan.queue"])).not.toContain(codeN(1));
      expect([...w.saved.values()][0]).toMatchObject({ status: "claimed", slot: "B100" });
    });

    it("waits for the Retry-After of kf.c when mine is limited", async () => {
      const w = world(() => ({ kind: "claimed" }));
      let limited = true;
      w.kfc.mine = (ids) => {
        if (limited) {
          limited = false;
          const e = new HttpError(429, "https://decks.keyforge.cards/x", null);
          e.retryAfterMs = 90_000;
          return Promise.reject(e);
        }
        w.mined.push(...ids);
        return Promise.resolve();
      };
      const q = w.make();
      await q.scan(codeN(1), add);
      const t0 = w.clock();
      await q.idle();
      expect(w.mined).toEqual([uuidOf(codeN(1))]);
      expect(w.clock() - t0).toBeGreaterThanOrEqual(90_000);
      expect(q.queue()[0]).toMatchObject({ status: "claimed", stage: "done" });
    });

    it("stops on a lost sign-in of kf.c, and an edit of the item then stays a local one", async () => {
      const w = world(() => ({ kind: "claimed" }));
      w.kfc.mine = () => Promise.reject(new AuthError(401, "https://decks.keyforge.cards/x", null));
      const asked: string[] = [];
      w.kfc.locate = each((_id, text) => {
        asked.push(text);
        return Promise.resolve("ok");
      });
      const q = w.make();
      const item = await q.scan(codeN(1), add);
      await q.idle();
      expect(q.queue()[0]?.status).toBe("queued");
      expect(q.status().banner).toBe("Sign in to keyforge.cards again");
      expect(await q.setLocation(item.id, "Box 7")).toEqual({ ok: true, slot: "Box 7" });
      // Not in the collection, and the code is still there: no locate, no waiting.
      expect(asked).toEqual([]);
      expect(q.queue()[0]?.status).toBe("queued");
      expect(JSON.stringify(w.kv.data["scan.queue"])).toContain(codeN(1));
    });
  });

  describe("the deck name", () => {
    it("is asked for once after a 201 without a name, after the filing", async () => {
      const w = world((c) => created(c));
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      expect(q.queue()[0]).toMatchObject({ slot: "B100", name: `Deck ${uuidOf(codeN(1))}` });
      expect(q.allCopies()[0]?.name).toBe(`Deck ${uuidOf(codeN(1))}`);
      expect(w.mvCalls.map((c) => c.kind)).toEqual(["register", "codes"]);
      // The name stays on the device.
      expect(JSON.stringify([...w.saved.values()])).not.toContain("Deck ");
    });

    it("is not asked for when the register answer has it, and not again on a retry", async () => {
      const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      expect(w.mvCalls.map((c) => c.kind)).toEqual(["register"]);
      const none = world((c) => created(c));
      none.mv.deckForCode = () => Promise.reject(new Error("net"));
      const qn = none.make();
      await qn.scan(codeN(2), add);
      await qn.idle();
      expect(qn.queue()[0]).toMatchObject({ status: "owned", slot: "B100", name: null });
      await qn.scan(codeN(2), add);
      await qn.idle();
      expect(none.mvCalls.filter((c) => c.kind === "register")).toHaveLength(1);
    });

    it("keeps the pace of MV: the name call is 5 s after the register call", async () => {
      const w = world((c) => created(c));
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      expect(w.mvCalls[1]?.at).toBeGreaterThanOrEqual((w.mvCalls[0]?.at ?? 0) + 5000);
    });

    it("slows down after a 429 of the public route, and the scan stays done", async () => {
      const { MvRateLimit } = await import("../src/sites/mv.ts");
      const w = world((c) => created(c));
      w.mv.deckForCode = () => Promise.reject(new MvRateLimit(null));
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.scan(codeN(2), add);
      await q.idle();
      expect(q.queue()[0]).toMatchObject({ status: "owned", name: null, slot: "B100" });
      // The 429 slowed the pace for the next scan: 10 s instead of 5.
      const regs = w.mvCalls.filter((c) => c.kind === "register");
      expect((regs[1]?.at ?? 0) - (regs[0]?.at ?? 0)).toBeGreaterThanOrEqual(10_000);
    });
  });

  describe("a repeat scan", () => {
    it("moves the item to the end with a new time, and keeps its status and slot", async () => {
      const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
      const q = w.make();
      const a = await q.scan(codeN(1), add);
      await q.idle();
      const b = await q.scan(codeN(2), add);
      await q.idle();
      expect(q.queue().map((i) => i.id)).toEqual([a.id, b.id]);
      w.advance(60_000);
      const again = await q.scan(codeN(1), add);
      await q.idle();
      expect(again.id).toBe(a.id);
      expect(q.queue().map((i) => i.id)).toEqual([b.id, a.id]);
      const [, moved] = q.queue();
      expect(moved).toMatchObject({ status: "owned", slot: "B100" });
      expect(moved?.scannedAt).toBe(w.clock());
      expect(moved?.scannedAt).toBeGreaterThan(q.queue()[0]?.scannedAt ?? 0);
      expect(w.mvCalls.filter((c) => c.kind === "register")).toHaveLength(2);
    });

    it("runs a failed item again, and leaves a waiting or done one alone", async () => {
      let bad = true;
      const w = world((c) =>
        bad ? { kind: "error", status: 500, retryAfterMs: null } : created(c),
      );
      const q = w.make();
      const a = await q.scan(codeN(1), add);
      await q.idle();
      expect(q.queue()[0]?.status).toBe("error");
      bad = false;
      await q.scan(codeN(1), add);
      await q.idle();
      expect(q.queue()).toHaveLength(1);
      expect(q.queue()[0]).toMatchObject({ id: a.id, status: "owned" });
      // A done item is not run again.
      const calls = w.mvCalls.length;
      await q.scan(codeN(1), add);
      await q.idle();
      expect(w.mvCalls).toHaveLength(calls);
    });

    it("finds a deck URL, a clone and a code that joined a deck URL", async () => {
      const id = "8e1f2a3b-0000-4000-8000-123456789abc";
      const url = `https://www.keyforgegame.com/deck-details/${id}`;
      const w = world(() => ({ kind: "owned", deckId: id, name: "The Deck" }));
      const q = w.make();
      await q.scan(url, add);
      await q.scan(codeN(1), add);
      await q.scan(`C-${codeN(9)}`, add);
      await q.idle();
      expect(q.queue()).toHaveLength(3);
      await q.scan(url, add);
      await q.scan(`C-${codeN(9)}`, add);
      await q.scan(codeN(1), add);
      await q.idle();
      expect(q.queue()).toHaveLength(3);
      expect(q.queue().at(-1)?.name).toBe("The Deck");
    });

    it("makes a new item for a refile, which takes a new slot", async () => {
      const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
      const q = w.make();
      await q.scan(codeN(1), add);
      await q.idle();
      await q.scan(codeN(1), { mode: "refile", fileAway: true });
      await q.idle();
      expect(q.queue()).toHaveLength(2);
    });

    it("has a scannedAt on every item, also for an old stored queue", async () => {
      const w = world((c) => created(c));
      const q = w.make();
      const item = await q.scan(codeN(1), add);
      expect(item.scannedAt).toBe(w.clock());
      await q.idle();
      const stored = w.kv.data["scan.queue"] as { item: { scannedAt?: number } }[];
      delete stored[0]?.item.scannedAt;
      const q2 = w.make();
      await q2.load();
      expect(q2.queue()[0]?.scannedAt).toBe(0);
    });
  });

  describe("SCAN_SET_LOCATION", () => {
    /** What Decks answers after the scan: the scan itself is written with "ok". */
    const later: { answer: Loc[] } = { answer: [] };
    const owned = async (
      locate?: (id: string, text: string) => Promise<Loc>,
      make: (c: string) => RegisterResult = (c) => ({ ...created(c), name: "N" }) as RegisterResult,
    ) => {
      const w = world(make);
      const asked: { id: string; text: string }[] = [];
      w.kfc.locate = each((id, text) => {
        asked.push({ id, text });
        return locate === undefined ? Promise.resolve("ok") : locate(id, text);
      });
      const q = w.make();
      const item = await q.scan(codeN(1), add);
      await q.idle();
      asked.length = 0;
      return { w, q, item, asked };
    };

    it("writes the text through PUT /locations, and updates the copy and the item", async () => {
      const { w, q, item, asked } = await owned();
      expect(await q.setLocation(item.id, "  Shelf 3, row 2 ")).toEqual({
        ok: true,
        slot: "Shelf 3, row 2",
      });
      expect(asked).toEqual([{ id: uuidOf(codeN(1)), text: "Shelf 3, row 2" }]);
      expect(q.queue()[0]).toMatchObject({ slot: "Shelf 3, row 2", status: "owned" });
      expect(q.allCopies()[0]).toMatchObject({ slot: "Shelf 3, row 2" });
      expect([...w.saved.values()][0]?.slot).toBe("Shelf 3, row 2");
      expect(q.allCopies()[0]?.history.at(-1)).toMatchObject({ slot: "Shelf 3, row 2" });
    });

    it("clears the location with an empty text", async () => {
      const { w, q, item, asked } = await owned();
      expect(await q.setLocation(item.id, "")).toEqual({ ok: true, slot: null });
      expect(asked).toEqual([{ id: uuidOf(codeN(1)), text: "" }]);
      expect(q.queue()[0]?.slot).toBeNull();
      expect([...w.saved.values()][0]?.slot).toBeNull();
    });

    it("refuses a text that is too long, has control or bidi characters, or is not text", async () => {
      const { q, item, asked } = await owned();
      for (const bad of ["x".repeat(33), "a\nb", "a\u0000b", "a\u202eb", "a\u2066b", "a\u200bb"]) {
        expect(await q.setLocation(item.id, bad)).toMatchObject({ ok: false });
      }
      // 32 characters are fine, counted as characters and not as bytes.
      expect(await q.setLocation(item.id, "é".repeat(32))).toMatchObject({ ok: true });
      expect(await q.setLocation("nope", "A1")).toMatchObject({
        ok: false,
        error: expect.stringContaining("not in the list"),
      });
      expect(asked).toHaveLength(1);
      expect(q.queue()[0]?.slot).toBe("é".repeat(32));
    });

    it("keeps the text pending when Decks has not loaded the deck, and the waiting loop writes it", async () => {
      const { q, item, asked } = await owned(() => Promise.resolve(later.answer.shift() ?? "ok"));
      later.answer = ["unknown"];
      expect(await q.setLocation(item.id, "Box 7")).toEqual({ ok: true, slot: "Box 7" });
      expect(q.queue()[0]).toMatchObject({
        status: "waiting",
        stage: "importing",
        message: "",
        slot: "Box 7",
      });
      await q.idle();
      expect(asked.map((a) => a.text)).toEqual(["Box 7", "Box 7"]);
      expect(q.queue()[0]).toMatchObject({ status: "owned", stage: "done", slot: "Box 7" });
    });

    it("keeps it pending when kf.c does not answer", async () => {
      const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
      const q = w.make();
      const item = await q.scan(codeN(1), add);
      await q.idle();
      let fail = true;
      w.kfc.locate = () => (fail ? Promise.reject(new Error("net")) : Promise.resolve(new Map()));
      expect(await q.setLocation(item.id, "Box 7")).toEqual({ ok: true, slot: "Box 7" });
      expect(q.queue()[0]).toMatchObject({ status: "waiting" });
      fail = false;
      w.kfc.locate = each(() => Promise.resolve("ok"));
      await q.idle();
      expect(q.queue()[0]).toMatchObject({ status: "owned", slot: "Box 7" });
    });

    it("sends the text that the person typed last when it changes during a poll", async () => {
      const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
      const asked: string[] = [];
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      let first = true;
      w.kfc.locate = each(async (_id, text) => {
        asked.push(text);
        if (first) {
          first = false;
          await gate;
          return "unknown";
        }
        return "ok";
      });
      const q = w.make();
      const item = await q.scan(codeN(1), add);
      await new Promise((r) => setTimeout(r, 20));
      // The poll is on its way with B100.
      expect(asked).toEqual(["B100"]);
      await q.setLocation(item.id, "Box 7");
      release();
      await q.idle();
      expect(asked.at(-1)).toBe("Box 7");
      expect(q.queue()[0]).toMatchObject({ status: "owned", slot: "Box 7" });
    });

    it("refuses a text that Decks calls invalid, and keeps the old one", async () => {
      const { q, item } = await owned(() => Promise.resolve(later.answer.shift() ?? "ok"));
      later.answer = ["invalid"];
      expect(await q.setLocation(item.id, "Box 7")).toMatchObject({ ok: false });
      expect(q.queue()[0]?.slot).toBe("B100");
      expect(q.allCopies()[0]?.slot).toBe("B100");
    });

    it("writes the copy only for a deck of another user and for a clone", async () => {
      const w = world((c) => (c === codeN(1) ? { kind: "claimed" } : created(c)));
      const asked: string[] = [];
      w.kfc.locate = each((_id, text) => {
        asked.push(text);
        return Promise.resolve("ok");
      });
      const q = w.make();
      const a = await q.scan(codeN(1), add);
      const c = await q.scan(`C-${codeN(8)}`, add);
      await q.idle();
      asked.length = 0;
      expect(await q.setLocation(a.id, "Shelf")).toEqual({ ok: true, slot: "Shelf" });
      expect(await q.setLocation(c.id, "Shelf 2")).toEqual({ ok: true, slot: "Shelf 2" });
      // The claimed deck is in the collection of kf.c now: PUT /locations; the clone is copy only.
      expect(asked).toEqual(["Shelf"]);
      expect(q.queue().map((i) => i.status)).toEqual(["claimed", "clone"]);
      expect(w.saved.get(a.copyId)?.slot).toBe("Shelf");
      expect(w.saved.get(c.copyId)?.slot).toBe("Shelf 2");
    });

    it("counts a text as a taken slot for the next pick, also as c1 24 writes it", async () => {
      const { q, item } = await owned();
      expect(item).toBeDefined();
      await q.setLocation(q.queue()[0]?.id ?? "", "b1-01");
      const next = await q.scan(codeN(2), add);
      await q.idle();
      // B100 is free now, but the last slot was B100: append goes on after it and skips B101.
      expect(q.queue().find((i) => i.id === next.id)?.slot).toBe("B102");
    });

    it("is not lost on a restart, and a reset removes nothing from a deck", async () => {
      const { w, q, item } = await owned();
      await q.setLocation(item.id, "Box 7");
      const q2 = w.make();
      await q2.load();
      expect(q2.queue()[0]?.slot).toBe("Box 7");
      expect(q2.allCopies()[0]?.slot).toBe("Box 7");
    });

    it("works on an old server without the locations route: the copy carries the text", async () => {
      const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
      w.kfc.locate = each(() => Promise.resolve("unsupported"));
      const q = w.make();
      const item = await q.scan(codeN(1), add);
      await q.idle();
      expect(await q.setLocation(item.id, "Box 7")).toEqual({ ok: true, slot: "Box 7" });
      expect(q.queue()[0]).toMatchObject({ status: "owned", slot: "Box 7" });
      expect(w.saved.get(item.copyId)?.slot).toBe("Box 7");
    });

    it("checks what the page sends through the engine", async () => {
      const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
      const e = await engineOf(w.make());
      const item = await e.scan(codeN(1), add);
      await new Promise((r) => setTimeout(r, 20));
      expect(await e.setLocation(item.id, "Box 7")).toEqual({ ok: true, slot: "Box 7" });
      for (const [id, text] of [
        [5, "x"],
        ["1", 5],
        ["1", null],
        ["x".repeat(40), "x"],
        ["1", "x".repeat(300)],
      ] as const) {
        expect(await e.setLocation(id as unknown as string, text as unknown as string)).toEqual({
          ok: false,
          error: "Bad request",
        });
      }
    });
  });
});

describe("a repeat scan of an item without a slot", () => {
  it("files it: scan without filing, then with", async () => {
    const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
    w.settings.enabled = false;
    const q = w.make();
    const a = await q.scan(codeN(1));
    await q.idle();
    expect(q.queue()[0]?.slot).toBeNull();
    w.settings.enabled = true;
    const again = await q.scan(codeN(1), add);
    await q.idle();
    expect(again.id).toBe(a.id);
    expect(q.queue()).toHaveLength(1);
    expect(q.queue()[0]?.slot).toBe("B100");
    expect(q.allCopies()[0]?.slot).toBe("B100");
    expect([...w.saved.values()][0]?.slot).toBe("B100");
  });

  it("files it after the person cleared the text, and not twice", async () => {
    const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
    const q = w.make();
    const a = await q.scan(codeN(1), add);
    await q.idle();
    await q.setLocation(a.id, "");
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()).toHaveLength(1);
    expect(q.queue()[0]?.slot).not.toBeNull();
    const slot = q.queue()[0]?.slot;
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.slot).toBe(slot);
  });
});

describe("a repeat scan that files an item (review)", () => {
  const id = "8e1f2a3b-0000-4000-8000-123456789abc";
  const url = `https://www.keyforgegame.com/deck-details/${id}`;

  it("does not write its slot onto a copy that the loop joined to another one", async () => {
    const w = world(() => ({ kind: "owned", deckId: id, name: "N" }));
    const q = w.make();
    await q.scan(url, add);
    await q.idle();
    expect(q.queue()[0]?.slot).toBe("B100");
    // MV answers late: the loop works on the code while the third scan picks a slot.
    let answer = () => {};
    const late = new Promise<void>((r) => (answer = r));
    const register = w.mv.register.bind(w.mv);
    w.mv.register = async (t, c) => {
      await late;
      return register(t, c);
    };
    await q.scan(codeN(1), { mode: "add", fileAway: false });
    await new Promise((r) => setTimeout(r, 20));
    let release = () => {};
    w.settingsHold.skip = 0;
    w.settingsHold.p = new Promise<void>((r) => (release = r));
    const third = q.scan(codeN(1), add);
    await new Promise((r) => setTimeout(r, 20));
    answer();
    await new Promise((r) => setTimeout(r, 20));
    release();
    await third;
    await q.idle();
    const slotted = q.allCopies().filter((c) => c.slot !== null);
    expect(slotted).toHaveLength(1);
    expect(slotted[0]).toMatchObject({ slot: "B100", deckId: id });
    // kf.c has one copy with a location, not two.
    expect([...w.saved.values()].filter((c) => c.slot !== null)).toHaveLength(1);
    expect(q.queue().map((i) => i.slot)).toEqual(["B100", "B100"].slice(0, q.queue().length));
  });

  it("does not reject when the placing fails, and the loop still works on the item", async () => {
    const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
    w.tokenOk.on = false;
    const q = w.make();
    w.settings.enabled = false;
    const first = await q.scan(codeN(1));
    await q.idle();
    expect(q.queue()[0]?.status).toBe("queued");
    w.tokenOk.on = true;
    w.settings.enabled = true;
    failPick(q, 1);
    const again = await q.scan(codeN(1), add);
    expect(again.id).toBe(first.id);
    await q.idle();
    expect(q.queue()).toHaveLength(1);
    expect(q.queue()[0]).toMatchObject({ status: "owned" });
    expect(q.queue()[0]?.message).toContain("Could not file");
    // A new scan files it.
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.slot).toBe("B100");
  });
});

describe("a deck URL is marked as mine too", () => {
  it("calls mine once for the deck of a URL, and not again for a repeat", async () => {
    const id = "8e1f2a3b-0000-4000-8000-123456789abc";
    const w = world(() => ({ kind: "owned", deckId: id, name: "N" }));
    const q = w.make();
    await q.scan(`https://www.keyforgegame.com/deck-details/${id}`, add);
    await q.idle();
    expect(w.mined).toEqual([id]);
    await q.scan(`https://www.keyforgegame.com/deck-details/${id}`, add);
    await q.scan(codeN(1), add);
    await q.idle();
    expect(w.mined).toEqual([id]);
  });
});

describe("the Archivist settings (scan round 3)", () => {
  it("reads an old store: fillGaps becomes fill, the new fields get their defaults", async () => {
    const { normalizeScanSettings } = await import("../src/scan/settings.ts");
    // A store from before the switch filed whenever it had a layout: it stays on.
    expect(normalizeScanSettings({ layout: "A1 5", fillGaps: true })).toEqual({
      layout: "A1 5",
      enabled: true,
      rescan: "keep",
      fill: "lowest",
    });
    expect(normalizeScanSettings({ layout: "A1 5", fillGaps: false }).fill).toBe("last");
    expect(normalizeScanSettings(undefined)).toEqual({
      layout: "",
      enabled: false,
      rescan: "keep",
      fill: "lowest",
    });
    expect(normalizeScanSettings({ layout: "x", fill: "last", fillGaps: true }).fill).toBe("last");
  });

  it("refuses a bad field and keeps the old one for a field that is missing", async () => {
    const { parseScanSettings, defaultScanSettings } = await import("../src/scan/settings.ts");
    const cur = { ...defaultScanSettings(), layout: "A1 5" };
    for (const bad of [
      { enabled: "yes" },
      { rescan: "refile" },
      { fill: "first" },
      { layout: 5 },
      { layout: "x".repeat(20_001) },
      { fillGaps: 1 },
      null,
    ]) {
      expect(() => parseScanSettings(bad, cur)).toThrow("bad request");
    }
    expect(parseScanSettings({ enabled: true }, cur)).toEqual({ ...cur, enabled: true });
  });

  it("with the Archivist off it names and marks the deck, gives no slot and keeps the old one", async () => {
    const w = world((c) => ({ ...created(c), name: "N" }) as RegisterResult);
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.slot).toBe("B100");
    w.settings.enabled = false;
    const again = await q.scan(codeN(1), add);
    const other = await q.scan(codeN(2), { mode: "refile", fileAway: true });
    await q.idle();
    expect(q.queue().find((i) => i.id === again.id)).toMatchObject({ slot: "B100", message: "" });
    expect(q.queue().find((i) => i.id === other.id)).toMatchObject({
      status: "owned",
      slot: null,
      name: "N",
    });
    expect(w.mined).toHaveLength(2);
    expect(q.allCopies().map((c) => c.slot)).toEqual(["B100", null]);
  });

  it("rescan assign gives a repeat scan a new slot; keep does not", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    await q.scan(codeN(1));
    await q.idle();
    expect(q.allCopies()[0]?.slot).toBe("B100");
    w.settings.rescan = "assign";
    await q.scan(codeN(1));
    await q.idle();
    expect(q.allCopies()[0]?.slot).toBe("B101");
    expect(q.allCopies()[0]?.history.map((h) => h.slot)).toEqual(["B100", "B101"]);
  });

  describe("the state of the page", () => {
    const filled = async () => {
      const w = world((c) => created(c));
      const q = w.make();
      for (let i = 1; i <= 3; i++) {
        await q.scan(codeN(i), add);
      }
      await q.idle();
      return { w, q };
    };

    it("is empty while the Archivist is off", async () => {
      const w = world((c) => created(c));
      w.settings.enabled = false;
      const q = w.make();
      await q.scan(codeN(1));
      await q.idle();
      expect(await q.archivist()).toEqual({
        scanFillExamples: { lowest: null, last: null },
        scanNoSlots: false,
        scanBacklog: 0,
      });
    });

    it("gives the slot that each fill policy would give next", async () => {
      const { q } = await filled();
      expect((await q.archivist()).scanFillExamples).toEqual({ lowest: "B200", last: "B200" });
      // A hole at the start: lowest fills it, last goes on after the highest.
      const first = q.queue()[0]!;
      await q.setLocation(first.id, "");
      const a = await q.archivist();
      expect(a.scanFillExamples).toEqual({ lowest: "B100", last: "B200" });
      expect(a.scanNoSlots).toBe(false);
      // Asking changes nothing: the next scan gets what the example said.
      await q.scan(codeN(9), add);
      await q.idle();
      expect(q.queue().at(-1)?.slot).toBe("B200");
    });

    it("says that there is no free slot, or no layout", async () => {
      const w = world((c) => created(c));
      // One box of one slot with no number: the layout cannot start a new box.
      w.settings.layout =
        '{"v":2,"groups":[{"primary":{"kind":"letters","from":"A","to":"A"},"capacity":1}]}';
      const q = w.make();
      expect((await q.archivist()).scanNoSlots).toBe(false);
      await q.scan(codeN(1), add);
      await q.idle();
      expect(await q.archivist()).toMatchObject({
        scanFillExamples: { lowest: null, last: null },
        scanNoSlots: true,
      });
      w.settings.layout = "";
      expect((await q.archivist()).scanNoSlots).toBe(true);
    });

    it("counts the items that lack a slot, not the errors, and SCAN_ASSIGN fills them oldest first", async () => {
      const w = world((c) => (c === codeN(3) ? { kind: "invalid", status: 404 } : created(c)));
      const asked: string[] = [];
      w.kfc.locate = each((_id, text) => {
        asked.push(text);
        return Promise.resolve("ok");
      });
      w.settings.enabled = false;
      const q = w.make();
      for (let i = 1; i <= 3; i++) {
        await q.scan(codeN(i));
      }
      await q.idle();
      // Off: no backlog, and assign refuses.
      expect((await q.archivist()).scanBacklog).toBe(0);
      expect(await q.assign()).toEqual({ ok: false, error: "Archivist is off" });
      w.settings.enabled = true;
      expect((await q.archivist()).scanBacklog).toBe(2);
      expect(await q.assign()).toEqual({ ok: true, assigned: 2 });
      await q.idle();
      expect(q.queue().map((i) => i.slot)).toEqual(["B100", "B101", null]);
      expect(q.allCopies().filter((c) => c.slot !== null)).toHaveLength(2);
      expect(asked).toEqual(["B100", "B101"]);
      expect(
        q
          .queue()
          .slice(0, 2)
          .map((i) => i.status),
      ).toEqual(["owned", "owned"]);
      expect((await q.archivist()).scanBacklog).toBe(0);
      expect(await q.assign()).toEqual({ ok: true, assigned: 0 });
    });
  });
});

describe("the bridge of the Archivist", () => {
  it("honours the old options, maps refile to a new slot for that scan, and answers SCAN_ASSIGN", async () => {
    const { desktopEngine, parseOpts } = await import("../src/engine/scan.ts");
    expect(parseOpts(undefined)).toEqual({});
    // An old page's per-scan options are honoured (no slot for this scan, or a reserved box).
    expect(parseOpts({ mode: "add", fileAway: false, reservedBox: "B3" })).toEqual({
      fileAway: false,
      reservedBox: "B3",
    });
    expect(parseOpts({ mode: "add", fileAway: true })).toEqual({});
    expect(parseOpts({ mode: "refile", fileAway: false })).toEqual({
      mode: "refile",
      fileAway: false,
    });
    expect(() => parseOpts({ mode: "bad" })).toThrow("bad request");
    const w = world((c) => created(c));
    w.settings.enabled = false;
    // The queue reads the settings of the world: the engine writes to the same object.
    const e = desktopEngine(w.make(), {
      get: () => Promise.resolve({ ...w.settings }),
      set: (s) => {
        Object.assign(w.settings, s);
        return Promise.resolve();
      },
    });
    // Off: an old page that says fileAway: true still gets no slot.
    await e.scan(codeN(1), { mode: "add", fileAway: true });
    await e.scan(codeN(2));
    await new Promise((r) => setTimeout(r, 20));
    expect((await e.queue()).map((i) => i.slot)).toEqual([null, null]);
    expect(await e.archivist()).toMatchObject({ scanBacklog: 0 });
    expect(await e.assign()).toEqual({ ok: false, error: "Archivist is off" });
    await e.scanSettings({ enabled: true });
    expect((await e.archivist()).scanBacklog).toBe(2);
    expect(await e.assign()).toEqual({ ok: true, assigned: 2 });
    expect((await e.queue()).map((i) => i.slot)).toEqual(["B100", "B101"]);
  });
});

describe("an item in error stays editable (scan round 3, D)", () => {
  it("keeps the location text on an error item and writes it when Retry resolves the deck", async () => {
    let fail = true;
    const w = world((c) =>
      fail ? { kind: "error", status: 500, retryAfterMs: null } : created(c),
    );
    const asked: string[] = [];
    w.kfc.locate = each((_id, text) => {
      asked.push(text);
      return Promise.resolve("ok");
    });
    const q = w.make();
    const item = await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "error", slot: "B100" });
    expect(await q.setLocation(item.id, "Box 7")).toEqual({ ok: true, slot: "Box 7" });
    expect(q.queue()[0]).toMatchObject({ status: "error", slot: "Box 7" });
    expect(asked).toEqual([]);
    // Clearing works too.
    expect(await q.setLocation(item.id, "")).toEqual({ ok: true, slot: null });
    expect(await q.setLocation(item.id, "Box 8")).toEqual({ ok: true, slot: "Box 8" });
    fail = false;
    await q.retry(item.id);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", slot: "Box 8", stage: "done" });
    expect(asked).toEqual(["Box 8"]);
  });

  it("keeps the text of an error item that has no slot yet (the Archivist is off)", async () => {
    let fail = true;
    const w = world((c) =>
      fail ? { kind: "error", status: 500, retryAfterMs: null } : created(c),
    );
    w.settings.enabled = false;
    const asked: string[] = [];
    w.kfc.locate = each((_id, text) => {
      asked.push(text);
      return Promise.resolve("ok");
    });
    const q = w.make();
    const item = await q.scan(codeN(1));
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "error", slot: null });
    expect(await q.setLocation(item.id, "Shelf 2")).toEqual({ ok: true, slot: "Shelf 2" });
    fail = false;
    await q.retry(item.id);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", slot: "Shelf 2" });
    expect(asked).toEqual(["Shelf 2"]);
  });
});

describe("a deck name for every row (scan round 3, B)", () => {
  const noCodes = (w: ReturnType<typeof world>) => {
    w.mv.deckForCode = () => Promise.resolve(null);
  };

  it("takes the name of the register answer first, then the codes route, then kf.c, then MV by ID", async () => {
    const w = world((c) => ({ ...created(c), name: c === codeN(1) ? "From register" : null }));
    const calls: string[] = [];
    w.mv.deckForCode = async (code) => {
      calls.push("codes");
      return code === codeN(2) ? { id: uuidOf(code), name: "From codes" } : null;
    };
    w.kfc.deckName = async (id) => {
      calls.push("kfc");
      return id === uuidOf(codeN(3)) ? "From kfc" : null;
    };
    w.mv.deckName = async () => {
      calls.push("mv");
      return "From MV";
    };
    const q = w.make();
    for (const i of [1, 2, 3, 4]) {
      await q.scan(codeN(i), add);
    }
    await q.idle();
    expect(q.queue().map((i) => i.name)).toEqual([
      "From register",
      "From codes",
      "From kfc",
      "From MV",
    ]);
    // Deck 1 needed no lookup at all; deck 3 stopped at kf.c; deck 4 went through all of them.
    expect(calls).toEqual(["codes", "codes", "kfc", "codes", "kfc", "mv"]);
  });

  it("asks again later until the name is found, and stops after the bound", async () => {
    const w = world((c) => created(c));
    noCodes(w);
    let asks = 0;
    w.mv.deckName = async () => (++asks < 3 ? null : "Found late");
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.name).toBe("Found late");
    expect(asks).toBe(3);
    // Never found: one try in the scan and six later ones, then no more.
    const v = world((c) => created(c));
    noCodes(v);
    let never = 0;
    v.mv.deckName = async () => {
      never++;
      return null;
    };
    const p = v.make();
    await p.scan(codeN(1), add);
    await p.idle();
    expect(never).toBe(7);
    expect(p.queue()[0]?.name).toBeNull();
    await p.scan(codeN(1), add);
    await p.idle();
    expect(never).toBe(13);
  });

  it("names a deck URL by the deck ID", async () => {
    const w = world((c) => created(c));
    w.mv.deckName = async (_t, id) => `Deck of ${id}`;
    const q = w.make();
    await q.scan("https://decksofkeyforge.com/decks/0a1b2c3d-1111-2222-3333-444455556666", add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({
      status: "filed",
      deckId: "0a1b2c3d-1111-2222-3333-444455556666",
      name: "Deck of 0a1b2c3d-1111-2222-3333-444455556666",
    });
  });

  it("names a deck that another user owns, and gives the page its deck ID", async () => {
    const w = world(() => ({ kind: "claimed" }));
    w.mv.deckForCode = async (code) => ({ id: uuidOf(code), name: null });
    w.mv.deckName = async (_t, id) => `Claimed ${id}`;
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({
      status: "claimed",
      deckId: uuidOf(codeN(1)),
      name: `Claimed ${uuidOf(codeN(1))}`,
    });
    expect(w.mined).toEqual([uuidOf(codeN(1))]);
  });

  it("names a deck that was registered before (a 409)", async () => {
    const w = world(() => owned409);
    w.mv.deckForCode = async (code) => ({ id: uuidOf(code), name: null });
    w.mv.deckName = async () => "Old deck";
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", name: "Old deck" });
  });
});

describe("Registered, but the deck is not known (scan round 3, C)", () => {
  it("resolves a deck that kf.c has by a copy of the code, and by the codes route as the user", async () => {
    const w = world(() => owned409);
    // The public route knows nothing; the same route as the user does.
    w.mv.deckForCode = async (code, _s, token) =>
      token === undefined ? null : { id: uuidOf(code), name: "Mine" };
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", deckId: uuidOf(codeN(1)), name: "Mine" });
    expect(q.queue()[0]?.message).toBe("");
  });

  it("resolves it from a copy that knows its deck, without asking MV again", async () => {
    const w = world(() => owned409);
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    // The same code again as a new item (refile): the copy knows the deck.
    w.mv.deckForCode = () => Promise.resolve(null);
    const again = await q.scan(codeN(1), { mode: "refile", fileAway: true });
    await q.idle();
    expect(q.queue().find((i) => i.id === again.id)).toMatchObject({
      status: "owned",
      deckId: uuidOf(codeN(1)),
    });
  });

  it("keeps the error only when nothing knows the deck, and a Retry resolves it later", async () => {
    const w = world(() => owned409);
    let known = false;
    w.mv.deckForCode = async (code) => (known ? { id: uuidOf(code), name: "N" } : null);
    const q = w.make();
    const item = await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({
      status: "error",
      message: "Registered, but the deck is not known. Retry",
    });
    known = true;
    await q.retry(item.id);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "owned", deckId: uuidOf(codeN(1)) });
  });

  it("takes the deck ID from a 409 that names it", async () => {
    const { Mv } = await import("../src/sites/mv.ts");
    const fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ detail: "Deck is already in your collection", data: { id: "d-1" } }),
          {
            status: 409,
          },
        ),
      );
    expect(await new Mv(fetch).register("t", "CODE")).toEqual({ kind: "owned", deckId: "d-1" });
  });
});

describe("a repeat scan says nothing new (scan round 3, E)", () => {
  it("does not repeat 'Claimed by another user' on a repeat scan, and keeps the status", async () => {
    const w = world(() => ({ kind: "claimed" }));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "claimed", message: "Claimed by another user" });
    const again = await q.scan(codeN(1), add);
    await q.idle();
    expect(again.id).toBe(q.queue()[0]?.id);
    expect(q.queue()).toHaveLength(1);
    expect(q.queue()[0]).toMatchObject({ status: "claimed", message: "" });
  });

  it("does not repeat it for a new item of a deck that is claimed already, or 'Already filed'", async () => {
    const w = world(() => ({ kind: "claimed" }));
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    const second = await q.scan(codeN(1), { mode: "refile", fileAway: true });
    await q.idle();
    expect(q.queue().find((i) => i.id === second.id)).toMatchObject({
      status: "claimed",
      message: "",
    });
    const v = world((c) => created(c));
    const p = v.make();
    await p.scan(codeN(1), add);
    await p.idle();
    const rescan = await p.scan(codeN(1), add);
    expect(rescan.message).toBe("");
    expect(p.queue()[0]).toMatchObject({ slot: "B100", message: "" });
  });
});

describe("review of round 3: the old page and the settings", () => {
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it("keeps filing for a store from before the switch, and for an old page that saves", async () => {
    const { normalizeScanSettings, parseScanSettings } = await import("../src/scan/settings.ts");
    const w = world((c) => created(c));
    Object.assign(w.settings, normalizeScanSettings({ layout, fillGaps: false }));
    expect(w.settings).toMatchObject({ enabled: true, fill: "last" });
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]?.slot).toBe("B100");
    // A new user with no layout stays off, and an explicit switch is kept.
    expect(normalizeScanSettings({ layout: "  " }).enabled).toBe(false);
    expect(normalizeScanSettings({ layout, enabled: false }).enabled).toBe(false);
    // An old page that saves its first layout turns filing on; a blank layout turns it off.
    const fresh = normalizeScanSettings(undefined);
    expect(parseScanSettings({ layout, fillGaps: true }, fresh)).toMatchObject({ enabled: true });
    expect(
      parseScanSettings({ layout: "", fillGaps: true }, { ...fresh, enabled: true }).enabled,
    ).toBe(false);
    // A new page that sends the switch decides.
    expect(parseScanSettings({ layout, enabled: false, fill: "last" }, fresh).enabled).toBe(false);
  });

  it("honours fileAway false and reservedBox of an old page for one scan", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), { mode: "add", fileAway: false });
    await q.scan(codeN(2), { mode: "add", fileAway: true, reservedBox: "C1" });
    await q.scan(codeN(3), add);
    await q.idle();
    const slots = q.queue().map((i) => i.slot);
    expect(slots[0]).toBeNull();
    expect(slots[1]).toMatch(/^C1/);
    expect(slots[2]).toBe("B100");
  });

  it("answers an old page save with its own fillGaps", async () => {
    const { desktopEngine } = await import("../src/engine/scan.ts");
    const w = world((c) => created(c));
    const e = desktopEngine(w.make(), {
      get: () => Promise.resolve({ ...w.settings }),
      set: (s) => {
        Object.assign(w.settings, s);
        return Promise.resolve();
      },
    });
    expect(await e.scanSettings({ layout, fillGaps: false })).toMatchObject({
      fill: "last",
      fillGaps: false,
    });
    expect(await e.scanSettings({ layout, fillGaps: true })).toMatchObject({
      fill: "lowest",
      fillGaps: true,
    });
  });

  it("does not prune a claimed deck that waits for Decks", async () => {
    const w = world((c) => (c === codeN(0) ? { kind: "claimed" } : created(c)));
    w.kfc.locate = each((id) => Promise.resolve(id === uuidOf(codeN(0)) ? "unknown" : "ok"));
    w.virtual.on = true;
    const q = w.make();
    await q.scan(codeN(0), add);
    await w.drive(() => q.queue()[0]?.stage === "importing");
    const first = q.queue()[0];
    expect(first).toMatchObject({ status: "claimed", stage: "importing" });
    // 102 finished items come after it: the prune keeps 100, and not the one that waits.
    const inner = q as unknown as { entries: { item: unknown }[]; prune: () => void };
    const done = await w.make().scan(codeN(1), add);
    const rows = Array.from({ length: 102 }, (_, i) => ({
      copyId: `x${i}`,
      item: { ...done, id: `d${i}`, status: "owned" },
      code: null,
      deckId: null,
      clone: false,
      opts: { mode: "add", fileAway: true },
      tries: 0,
    }));
    inner.entries.push(...(rows as never[]));
    inner.prune();
    expect(inner.entries).toHaveLength(101);
    expect(q.queue().some((i) => i.id === first?.id)).toBe(true);
  });

  it("gives a claimed deck that is not marked as mine a slot but no wait on assign", async () => {
    const w = world(() => ({ kind: "claimed" }));
    // MV does not say which deck it is: the deck of a stale hash is known, but not marked as mine.
    w.known.set(await codeHash(codeN(1)), "uuid-stale");
    w.mv.deckForCode = () => Promise.reject(new Error("net"));
    w.settings.enabled = false;
    const q = w.make();
    await q.scan(codeN(1), add);
    await q.idle();
    expect(q.queue()[0]).toMatchObject({ status: "claimed", slot: null });
    w.settings.enabled = true;
    expect(await q.assign()).toEqual({ ok: true, assigned: 1 });
    expect(q.queue()[0]).toMatchObject({ status: "claimed", slot: "B100" });
    expect(q.queue()[0]?.stage).not.toBe("importing");
    expect(q.status().waiting).toBe(0);
  });

  it("'last' starts after the highest slot in use, and does not hand out holes", async () => {
    const w = world((c) => created(c));
    w.settings.layout = "A1 10";
    w.settings.fill = "last";
    const q = w.make();
    const items = [];
    for (let i = 1; i <= 10; i++) {
      items.push(await q.scan(codeN(i), add));
    }
    await q.idle();
    expect(q.queue().map((i) => i.slot)).toEqual(
      Array.from({ length: 10 }, (_, i) => `A${100 + i}`),
    );
    await q.setLocation(items[2]?.id as string, "");
    await q.setLocation(items[5]?.id as string, "");
    await q.scan(codeN(11), add);
    await q.idle();
    expect(q.queue().at(-1)?.slot).toBe("A200");
    // 'lowest' would have taken the hole.
    w.settings.fill = "lowest";
    await q.scan(codeN(12), add);
    await q.idle();
    expect(q.queue().at(-1)?.slot).toBe("A102");
  });

  it("files nothing when the settings cannot be read, and SCAN_ASSIGN gives the slot later", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.load();
    w.settingsFail.n = 2;
    const item = await q.scan(codeN(1), add);
    await q.idle();
    expect(item.status === "error").toBe(false);
    expect(q.queue()[0]).toMatchObject({ status: "owned", slot: null });
    expect(await q.assign()).toEqual({ ok: true, assigned: 1 });
    expect(q.queue()[0]?.slot).toBe("B100");
  });

  it("reads the settings again when a stored scan is placed after a restart", async () => {
    const w = world((c) => created(c));
    w.takenGate.p = new Promise<void>(() => {});
    const q = w.make();
    void q.scan(codeN(1), add);
    await tick();
    w.takenGate.p = null;
    // The person turned the Archivist off meanwhile.
    w.settings.enabled = false;
    const q2 = w.make();
    await q2.load();
    await q2.idle();
    expect(q2.queue()[0]?.slot).toBeNull();
  });

  it("accepts a location with a joiner from SCAN_SET_LOCATION", async () => {
    const { locationProblem } = await import("../src/import/archivist.ts");
    const family = "👨\u200D👩\u200D👧 A1";
    expect(locationProblem(family)).toBeNull();
    expect(locationProblem("👩\u{1F3FD}\u200D🚀\uFE0F 2")).toBeNull();
    expect(locationProblem("A\u200B1")).not.toBeNull();
    expect(locationProblem("A\u20281")).not.toBeNull();
    const w = world((c) => created(c));
    const q = w.make();
    const item = await q.scan(codeN(1), add);
    await q.idle();
    expect(await q.setLocation(item.id, family)).toEqual({ ok: true, slot: family });
  });
});

describe("SCAN_SETTINGS patches are serialized (review)", () => {
  it("keeps both of two patches that arrive together, and a bad one does not stop the next", async () => {
    const { desktopEngine } = await import("../src/engine/scan.ts");
    const w = world((c) => created(c));
    let stored = { ...w.settings };
    const e = desktopEngine(w.make(), {
      // A slow store: a read-merge-write without a lock would read the old value twice.
      get: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return { ...stored };
      },
      set: async (s) => {
        await new Promise((r) => setTimeout(r, 5));
        stored = { ...s };
      },
    });
    const [a, b, bad, c] = await Promise.allSettled([
      e.scanSettings({ layout: "A1 10" }),
      e.scanSettings({ enabled: false }),
      e.scanSettings({ fill: "nope" }),
      e.scanSettings({ rescan: "assign" }),
    ]);
    expect([a.status, b.status, bad.status, c.status]).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
      "fulfilled",
    ]);
    expect(stored).toMatchObject({ layout: "A1 10", enabled: false, rescan: "assign" });
  });
});
