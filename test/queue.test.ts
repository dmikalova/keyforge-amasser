import { describe, expect, it } from "vite-plus/test";

import { AuthError } from "../src/http.ts";
import { codeHash } from "../src/scan/code.ts";
import {
  type Copy,
  type KfcScan,
  type MvScan,
  type ScanOpts,
  ScanQueue,
  type ScanSettings,
} from "../src/scan/queue.ts";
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
  const mv: MvScan = {
    register: (_t, code) => {
      mvCalls.push({ at: t, kind: "register", code });
      const a = answers(code, ++n);
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    },
    deckIdForCode: (_t, code) => {
      mvCalls.push({ at: t, kind: "codes", code });
      return Promise.resolve(uuidOf(code));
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
    rememberHash: spy((h: string, id: string) => {
      known.set(h, id);
      return Promise.resolve();
    }),
    mine: spy((ids: string[]) => {
      mined.push(...ids);
      return Promise.resolve();
    }),
    copies: spy(() => Promise.resolve([...saved.values()])),
    saveCopy: spy((c: Copy) => {
      saved.set(c.copyId, structuredClone(c));
      return Promise.resolve();
    }),
  };
  const settings: ScanSettings = { layout, fillGaps: false };
  const kv = new MemoryKV();
  const make = () =>
    new ScanQueue({
      kv,
      mv,
      kfc,
      token: () => Promise.resolve(tokenOk.on ? "tok" : null),
      settings: () => Promise.resolve(settings),
      now: () => t,
      sleep: (ms) => {
        t += ms;
        return Promise.resolve();
      },
    });
  return { make, kv, tokenOk, mvCalls, kfcSeen, known, saved, mined, settings, clock: () => t };
};

const created = (code: string): RegisterResult => ({ kind: "owned", deckId: uuidOf(code) });
const owned409: RegisterResult = { kind: "owned", deckId: null };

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
    await q.scan(codeN(1), add);
    await q.idle();
    expect(w.mvCalls).toHaveLength(1);
    const again = await q.scan(codeN(1), add);
    await q.idle();
    expect(w.mvCalls).toHaveLength(1);
    expect(q.queue().find((i) => i.id === again.id)?.message).toBe("Already filed at B100");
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
    expect(w.mvCalls.map((c) => c.kind)).toEqual(["register", "register", "codes"]);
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
    expect(w.mined).toEqual([]);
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
    w.settings.fillGaps = true;
    await q.scan(codeN(3), add);
    await q.idle();
    expect(q.queue().at(-1)?.slot).toBe("B100");
  });

  it("files nothing and saves no copy when File away is off", async () => {
    const w = world((c) => created(c));
    const q = w.make();
    await q.scan(codeN(1), { mode: "add", fileAway: false });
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
    expect(w.mvCalls).toHaveLength(2);
  });

  it("pauses on a sign-out and goes on after a retry", async () => {
    let out = true;
    const w = world((c) => (out ? new AuthError(401, "x", null) : created(c)));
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
    expect(w.mvCalls.filter((c) => c.code === codeN(1))).toHaveLength(1);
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
      .on("GET", /\/api\/amasser\/hashes\/none$/, () => ({ status: 404, json: { error: "nf" } }))
      .on("PUT", /\/api\/amasser\/hashes\/abc$/, () => ({ status: 204 }));
    const k = new Kfc(net.fetch, Date.now, 1);
    expect(await k.deckOfHash("r", "abc")).toBe("d1");
    expect(await k.deckOfHash("r", "none")).toBeNull();
    await k.rememberHash("r", "abc", "d1");
    const put = net.calls.find((c) => c.method === "PUT");
    expect(put?.body).toEqual({ deckId: "d1" });
    expect(put?.auth).toBe("Bearer jwt");
  });
});
