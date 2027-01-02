import { describe, expect, it } from "vite-plus/test";

import { chunkedSleep } from "../src/keepalive.ts";
import { MvPacer } from "../src/mvpace.ts";
import { deckIds, mvDecks, rig } from "./fakes.ts";
import { defaults } from "../src/settings.ts";

// These tests use real timers and a real AbortController: no fake honours the signal for them.

const within = async <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("too slow")), ms)),
  ]);

describe("the keep-alive sleep", () => {
  it("pings after each chunk", async () => {
    let pings = 0;
    await chunkedSleep(() => {
      pings++;
      return Promise.resolve();
    }, 10)(35);
    expect(pings).toBe(4);
  });

  it("ends at once when the signal aborts, not after the chunks", async () => {
    let pings = 0;
    const sleep = chunkedSleep(() => {
      pings++;
      return Promise.resolve();
    }, 20_000);
    const ctl = new AbortController();
    const waiting = sleep(120_000, ctl.signal);
    setTimeout(() => ctl.abort(new Error("cancelled")), 20);
    await expect(within(waiting, 1_000)).rejects.toThrow("cancelled");
    expect(pings).toBe(0);
  });

  it("ends a pacer turn that waits for the gap when the signal aborts", async () => {
    const pacer = new MvPacer(
      Date.now,
      chunkedSleep(() => Promise.resolve(), 20_000),
    );
    await pacer.turn();
    pacer.slow(120_000);
    const ctl = new AbortController();
    const waiting = pacer.turn(ctl.signal);
    setTimeout(() => ctl.abort(new Error("cancelled")), 20);
    await expect(within(waiting, 1_000)).rejects.toThrow("cancelled");
  });
});

describe("Cancel during a wait of the MV pace", () => {
  it("ends the sync at once, so a new sync can start", async () => {
    const r = rig(
      { base: 120_000, max: 120_000 },
      chunkedSleep(() => Promise.resolve(), 20_000),
    );
    const s = defaults();
    s.targets.dok = false;
    s.targets.kfc = true;
    await r.store.setSettings(s);
    await r.store.putAccount({
      site: "mv",
      id: "u1",
      username: "u1",
      token: "good",
      signedOut: false,
      seen: 0,
    });
    await r.store.putAccount({
      site: "kfc",
      id: "k1",
      username: "k1",
      token: "refresh",
      signedOut: false,
      seen: 0,
    });
    const ids = deckIds(3);
    mvDecks(
      r.net,
      "u1",
      () => ids,
      undefined,
      () => Object.fromEntries(ids.map((i) => [i, { casual_wins: 1, casual_losses: 1 }])),
    );
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/sync", () => ({
      json: { conflictMode: "kfc", syncNotes: false },
    }));
    // kf.c has other numbers, so the run writes to MV and must take a turn at the pace.
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/scores", () => ({
      json: {
        mode: "kfc",
        results: ids.map((deckId) => ({ deckId, result: "push", wins: 2, losses: 2 })),
      },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ json: {} }));
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ status: 204 }));
    // An MV call of the queue just ran: the next turn of the engine waits about two minutes.
    r.pacer.lastMv = 5_000;
    expect(r.engine.start("button")).toBe(true);
    await new Promise((go) => setTimeout(go, 100));
    expect(r.engine.busy()).toBe(true);
    r.engine.cancel();
    await within(r.engine.wait(), 1_000);
    expect(r.engine.busy()).toBe(false);
    expect(r.engine.start("button")).toBe(true);
    r.engine.cancel();
    await within(r.engine.wait(), 1_000);
  });
});
