import { describe, expect, it } from "vite-plus/test";

import { defaults } from "../src/settings.ts";
import { readMvSyncStatus, type RecordStatus } from "../src/record.ts";
import type { Account } from "../src/types.ts";
import { deckIds, mvDecks, rig } from "./fakes.ts";

const kf = "https://decks.keyforge.cards/api/amasser";
const scores = `${kf}/scores`;
const mv = "https://www.keyforgegame.com";

const account = (p: Partial<Account> & Pick<Account, "site" | "id">): Account => ({
  username: p.id,
  token: `tok-${p.id}`,
  signedOut: false,
  seen: 0,
  ...p,
});

type Casual = Record<string, Record<string, unknown>>;

const setup = async (
  opts: {
    ids?: string[];
    casual?: Casual;
    mode?: string;
    settings404?: boolean;
    limits?: { base: number; max: number };
    pacerSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
) => {
  const r = rig(opts.limits, opts.pacerSleep);
  const s = defaults();
  s.targets.dok = false;
  s.targets.kfc = true;
  await r.store.setSettings(s);
  await r.store.putAccount(account({ site: "mv", id: "u1", token: "good" }));
  await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
  const ids = opts.ids ?? deckIds(3);
  const casual: Casual = opts.casual ?? Object.fromEntries(ids.map((i) => [i, rec(1, 2)]));
  mvDecks(
    r.net,
    "u1",
    () => ids,
    undefined,
    () => casual,
  );
  r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
  r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
    json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
  }));
  r.net.on("GET", `${kf}/settings`, () => ({ json: { settings: null } }));
  r.net.on("PUT", `${kf}/settings`, () => ({ json: {} }));
  r.net.on("POST", `${kf}/mine`, () => ({ status: 204 }));
  r.net.on("POST", `${kf}/unmine`, () => ({ status: 204 }));
  r.net.on("GET", `${kf}/sync`, () =>
    opts.settings404
      ? { status: 404 }
      : { json: { conflictMode: opts.mode ?? "keep", syncNotes: false } },
  );
  return { r, ids };
};

const rec = (wins: number, losses: number) => ({
  casual_wins: wins,
  casual_losses: losses,
  wins: 99,
  losses: 98,
});

const run = async (r: ReturnType<typeof rig>): Promise<void> => {
  expect(r.engine.start("button")).toBe(true);
  await r.engine.wait();
};

const status = async (r: ReturnType<typeof rig>) =>
  (await r.store.meta<RecordStatus>("record.status"))!;

const puts = (r: ReturnType<typeof rig>) =>
  r.net.calls.filter((c) => c.method === "PUT" && c.url === scores);
const writes = (r: ReturnType<typeof rig>) =>
  r.net.calls.filter((c) => c.method === "POST" && c.url.endsWith("casual_scores/"));

describe("the casual record", () => {
  it("sends the casual numbers only, with source mv, never the organized play ones", async () => {
    const { r } = await setup({ ids: ["a", "b"], casual: { a: rec(3, 4), b: rec(0, 0) } });
    r.net.on("PUT", scores, (c) => ({
      json: {
        mode: "keep",
        results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
          deckId: i.deckId,
          result: "ok",
        })),
      },
    }));
    await run(r);
    expect(puts(r)).toHaveLength(1);
    expect(puts(r)[0]!.body).toEqual({
      items: [
        { deckId: "a", source: "mv", wins: 3, losses: 4 },
        { deckId: "b", source: "mv", wins: 0, losses: 0 },
      ],
    });
    expect(await status(r)).toMatchObject({ ok: 2, decks: 2, mode: "keep", unavailable: false });
    expect(writes(r)).toHaveLength(0);
  });

  it("skips a deck with a missing, partial or bad casual field", async () => {
    const { r } = await setup({
      ids: ["a", "b", "c", "d"],
      casual: {
        a: rec(1, 1),
        b: { casual_wins: 5 },
        c: { casual_wins: -1, casual_losses: 2 },
        d: { casual_wins: "7", casual_losses: 2 },
      },
    });
    r.net.on("PUT", scores, () => ({ json: { mode: "keep", results: [] } }));
    await run(r);
    expect((puts(r)[0]!.body as { items: unknown[] }).items).toHaveLength(1);
  });

  it("records unavailable and calls nothing when the list has no casual field", async () => {
    const { r } = await setup({ casual: {} });
    await run(r);
    expect(puts(r)).toHaveLength(0);
    // the record step and the note step each read the switch
    expect(r.net.count("GET", `${kf}/sync`)).toBe(2);
    expect(r.net.calls.filter((c) => /\/api\/decks\/v2\//.test(c.url))).toHaveLength(0);
    expect(await status(r)).toMatchObject({ unavailable: true, pushed: 0 });
    expect((await r.store.status()).error).toBe("");
  });

  it("sends in batches of 200", async () => {
    const ids = deckIds(450);
    const { r } = await setup({ ids, casual: Object.fromEntries(ids.map((i) => [i, rec(1, 1)])) });
    r.net.on("PUT", scores, (c) => ({
      json: {
        mode: "keep",
        results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
          deckId: i.deckId,
          result: "same",
        })),
      },
    }));
    await run(r);
    expect(puts(r).map((c) => (c.body as { items: unknown[] }).items.length)).toEqual([
      200, 200, 50,
    ]);
    expect(await status(r)).toMatchObject({ same: 450, decks: 450 });
  });

  it("writes the pushed numbers to MV, absolute, with both tokens", async () => {
    const { r } = await setup({
      ids: ["a", "b"],
      casual: { a: rec(1, 1), b: rec(2, 2) },
      mode: "kfc",
    });
    r.net.on("PUT", scores, () => ({
      json: {
        mode: "kfc",
        results: [
          { deckId: "a", result: "push", wins: 9, losses: 8 },
          { deckId: "b", result: "same" },
        ],
      },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ json: {} }));
    await run(r);
    const w = writes(r);
    expect(w).toHaveLength(1);
    expect(w[0]!.url).toBe(`${mv}/api/users/v2/u1/decks/a/casual_scores/`);
    expect(w[0]!.body).toEqual({ wins: 9, losses: 8 });
    expect(w[0]!.auth).toBe("Token good");
    expect(w[0]!.xauth).toBe("Token good");
    expect(await status(r)).toMatchObject({ pushed: 1, same: 1, mode: "kfc" });
  });

  it("never writes a number from the server that MV cannot hold", async () => {
    const { r } = await setup({
      ids: ["a", "b", "c", "d"],
      casual: { a: rec(1, 1), b: rec(1, 1), c: rec(1, 1), d: rec(1, 1) },
      mode: "kfc",
    });
    r.net.on("PUT", scores, () => ({
      json: {
        mode: "kfc",
        results: [
          { deckId: "a", result: "push", wins: -1, losses: 2 },
          { deckId: "b", result: "push", wins: 2.5, losses: 2 },
          { deckId: "c", result: "push", wins: 1e9, losses: 2 },
          { deckId: "d", result: "push", wins: 3, losses: "4" },
        ],
      },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ json: {} }));
    await run(r);
    expect(writes(r)).toHaveLength(0);
    expect(await status(r)).toMatchObject({ invalid: 4, pushed: 0 });
  });

  it("counts a kept conflict and writes nothing", async () => {
    const { r } = await setup({ ids: ["a"], casual: { a: rec(1, 1) } });
    r.net.on("PUT", scores, () => ({
      json: { mode: "keep", results: [{ deckId: "a", result: "kept", wins: 5, losses: 5 }] },
    }));
    await run(r);
    expect(writes(r)).toHaveLength(0);
    expect(await status(r)).toMatchObject({ kept: 1, pushed: 0 });
  });

  it("marks an unknown deck as mine and asks once more", async () => {
    const { r } = await setup({ ids: ["a", "b"], casual: { a: rec(1, 1), b: rec(1, 1) } });
    let n = 0;
    r.net.on("PUT", scores, (c) => {
      n++;
      const items = (c.body as { items: { deckId: string }[] }).items;
      return {
        json: {
          mode: "keep",
          results: items.map((i) => ({
            deckId: i.deckId,
            result: i.deckId === "a" && n === 1 ? "unknown" : n === 1 ? "ok" : "still",
          })),
        },
      };
    });
    const mine = r.net.calls.length;
    await run(r);
    expect(puts(r)).toHaveLength(2);
    expect(
      (puts(r)[1]!.body as { items: { deckId: string }[] }).items.map((i) => i.deckId),
    ).toEqual(["a"]);
    expect(r.net.calls.slice(mine).some((c) => c.url === `${kf}/mine`)).toBe(true);
    const st = await status(r);
    expect(st.ok).toBe(1);
    expect(st.invalid).toBe(1);
  });

  it("counts an unknown deck that stays unknown and does not loop", async () => {
    const { r } = await setup({ ids: ["a"], casual: { a: rec(1, 1) } });
    r.net.on("PUT", scores, () => ({
      json: { mode: "keep", results: [{ deckId: "a", result: "unknown" }] },
    }));
    await run(r);
    expect(puts(r)).toHaveLength(2);
    expect(await status(r)).toMatchObject({ unknown: 1 });
  });

  it("skips an invalid answer", async () => {
    const { r } = await setup({ ids: ["a"], casual: { a: rec(1, 1) } });
    r.net.on("PUT", scores, () => ({
      json: { mode: "keep", results: [{ deckId: "a", result: "invalid" }] },
    }));
    await run(r);
    expect(await status(r)).toMatchObject({ invalid: 1 });
    expect(writes(r)).toHaveLength(0);
  });

  it("does nothing on a server without the route", async () => {
    const { r } = await setup({ settings404: true });
    await run(r);
    expect(puts(r)).toHaveLength(0);
    expect(await status(r)).toMatchObject({ unsupported: true });
    expect((await r.store.status()).error).toBe("");
  });

  it("reads the settings at each run", async () => {
    const { r } = await setup();
    r.net.on("PUT", scores, () => ({ json: { mode: "keep", results: [] } }));
    await run(r);
    await run(r);
    expect(r.net.count("GET", `${kf}/sync`)).toBe(4);
  });

  it("doubles the wait on a 429, gives up after three tries and leaves the rest", async () => {
    const { r } = await setup({ ids: ["a", "b"], casual: { a: rec(1, 1), b: rec(1, 1) } });
    r.net.on("PUT", scores, () => ({
      json: {
        mode: "kfc",
        results: [
          { deckId: "a", result: "push", wins: 2, losses: 2 },
          { deckId: "b", result: "push", wins: 2, losses: 2 },
        ],
      },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ status: 429, headers: { "retry-after": "1" } }));
    await run(r);
    expect(writes(r)).toHaveLength(3);
    expect(await status(r)).toMatchObject({ pushed: 0, deferred: 2 });
  });

  it("writes at most 50 decks in a run", async () => {
    const ids = deckIds(60);
    const { r } = await setup({
      ids,
      casual: Object.fromEntries(ids.map((i) => [i, rec(1, 1)])),
      mode: "kfc",
    });
    r.net.on("PUT", scores, (c) => ({
      json: {
        mode: "kfc",
        results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
          deckId: i.deckId,
          result: "push",
          wins: 5,
          losses: 5,
        })),
      },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ json: {} }));
    await run(r);
    expect(writes(r)).toHaveLength(50);
    expect(await status(r)).toMatchObject({ pushed: 50, deferred: 10 });
  });

  it("signs the MV account out when MV refuses a write", async () => {
    const { r } = await setup({ ids: ["a", "b"], casual: { a: rec(1, 1), b: rec(1, 1) } });
    r.net.on("PUT", scores, () => ({
      json: {
        mode: "kfc",
        results: [
          { deckId: "a", result: "push", wins: 2, losses: 2 },
          { deckId: "b", result: "push", wins: 2, losses: 2 },
        ],
      },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ status: 401 }));
    await run(r);
    expect(writes(r)).toHaveLength(1);
    const a = (await r.store.accounts("mv")).find((x) => x.id === "u1");
    expect(a?.signedOut).toBe(true);
  });

  it("does not run without a kf.c account, with kf.c off, or for one account", async () => {
    const a = await setup();
    await a.r.store.signOut("kfc", "k1", "refresh");
    await run(a.r);
    expect(puts(a.r)).toHaveLength(0);
    const b = await setup();
    const s = defaults();
    s.targets.dok = false;
    s.targets.kfc = false;
    await b.r.store.setSettings(s);
    await run(b.r);
    expect(puts(b.r)).toHaveLength(0);
    expect(b.r.net.count("GET", `${kf}/sync`)).toBe(0);
  });

  it("keeps note text, names and tokens out of the log", async () => {
    const { r } = await setup({ ids: ["a"], casual: { a: rec(1, 1) } });
    r.net.on("PUT", scores, () => ({
      json: { mode: "kfc", results: [{ deckId: "a", result: "push", wins: 2, losses: 2 }] },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ json: {} }));
    await run(r);
    const text = JSON.stringify(await r.store.log());
    expect(text).not.toContain("good");
    expect(text).not.toContain("refresh");
    expect(text).toMatch(/Record sync/);
  });
});

describe("the list cursor for the record", () => {
  const big = async (total: number) => {
    const ids = deckIds(total);
    const s = await setup({ ids, casual: Object.fromEntries(ids.map((i) => [i, rec(1, 1)])) });
    s.r.net.on("PUT", scores, (c) => ({
      json: {
        mode: "keep",
        results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
          deckId: i.deckId,
          result: "same",
        })),
      },
    }));
    return s;
  };
  const pages = (r: ReturnType<typeof rig>) =>
    r.net.calls
      .filter((c) => c.method === "GET" && /\/decks\/\?page=/.test(c.url))
      .map((c) => Number(new URL(c.url).searchParams.get("page")));

  it("reads at most 8 more pages in a run and goes on in the next", async () => {
    const { r } = await big(1500);
    await run(r);
    // 60 pages exist; the first sync of a new account reads them all, so count the second run
    const before = pages(r).length;
    await run(r);
    const second = pages(r).slice(before);
    expect(second).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await r.store.meta<number>("record.cursor.u1")).toBe(10);
    const st = await status(r);
    expect(st.decks).toBeGreaterThan(0);
    expect(st.decks).toBeLessThanOrEqual(1500);
  });

  it("wraps to the first page after the last one", async () => {
    const { r } = await big(60);
    await run(r);
    await run(r);
    expect(await r.store.meta<number>("record.cursor.u1")).toBe(1);
  });
});

describe("the status of the MV sync", () => {
  it("says in plain words that the scores were unavailable", async () => {
    const { r } = await setup({ casual: {} });
    await run(r);
    const s = await readMvSyncStatus(r.store);
    expect(s.record).toMatchObject({ unavailable: true });
    expect(s.lines[0]).toMatch(
      /^Scores unavailable: Master Vault did not give the casual wins and losses/,
    );
    expect(s.lines[0]).toContain("no scores were sent or changed");
  });

  it("gives counts, the conflict line and the off note line", async () => {
    const { r } = await setup({
      ids: ["a", "b", "c"],
      casual: { a: rec(1, 1), b: rec(1, 1), c: rec(1, 1) },
      mode: "kfc",
    });
    r.net.on("PUT", scores, () => ({
      json: {
        mode: "kfc",
        results: [
          { deckId: "a", result: "push", wins: 5, losses: 5 },
          { deckId: "b", result: "kept" },
          { deckId: "c", result: "ok" },
        ],
      },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ json: {} }));
    await run(r);
    const s = await readMvSyncStatus(r.store);
    expect(s.lines[0]).toMatch(
      /^Scores: 3 decks read from Master Vault, 1 new on keyforge.cards, 0 already the same, 1 written to Master Vault\. Last run: \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/,
    );
    expect(s.lines[1]).toContain("1 deck has different scores on the two sites");
    expect(s.lines.at(-1)).toContain("Notes: not synced");
    expect(s.notes).toMatchObject({ off: true });
  });

  it("has nothing before a first run", async () => {
    const { r } = await setup();
    const s = await readMvSyncStatus(r.store);
    expect(s.record).toBeNull();
    expect(s.lines[0]).toContain("has not run yet");
  });

  it("does not keep an old good status when the record sync fails", async () => {
    const { r } = await setup({ ids: ["a"], casual: { a: rec(1, 1) } });
    r.net.on("PUT", scores, () => ({
      json: { mode: "keep", results: [{ deckId: "a", result: "ok" }] },
    }));
    await run(r);
    expect((await status(r)).ok).toBe(1);
    r.net.handlers.unshift((c) =>
      c.method === "PUT" && c.url === scores ? { status: 500 } : undefined,
    );
    await run(r);
    const st = await status(r);
    expect(st.ok).toBe(0);
    expect(st.error).toContain("failed");
    expect(JSON.stringify(st)).not.toContain("refresh");
  });
});

describe("the record walk at the end of the list", () => {
  const list = async (total: number) => {
    const ids = deckIds(total);
    const s = await setup({ ids, casual: Object.fromEntries(ids.map((i) => [i, rec(1, 1)])) });
    s.r.net.on("PUT", scores, (c) => ({
      json: {
        mode: "keep",
        results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
          deckId: i.deckId,
          result: "same",
        })),
      },
    }));
    return s;
  };
  const pageOf = (c: { url: string }) => Number(new URL(c.url).searchParams.get("page"));
  const listCalls = (r: ReturnType<typeof rig>) =>
    r.net.calls.filter((c) => c.method === "GET" && /\/users\/v2\/u1\/decks\/\?page=/.test(c.url));

  it("never asks for a page beyond 12 of 300 decks and keeps the cursor inside the list", async () => {
    const { r } = await list(300);
    await run(r);
    const first = listCalls(r).length;
    for (let i = 0; i < 6; i++) {
      await run(r);
      const cursor = (await r.store.meta<number>("record.cursor.u1"))!;
      expect(cursor).toBeGreaterThanOrEqual(1);
      expect(cursor).toBeLessThanOrEqual(12);
    }
    // the first run walks to the empty page 13 (new account); after that nothing asks for it
    expect(
      listCalls(r)
        .slice(first)
        .every((c) => pageOf(c) <= 12),
    ).toBe(true);
    expect((await status(r)).error).toBe("");
  });

  it("starts again at page 1 when the list got shorter than the cursor", async () => {
    const { r } = await list(300);
    await run(r);
    await r.store.setMeta("record.cursor.u1", 40);
    const before = listCalls(r).length;
    await run(r);
    expect(listCalls(r).slice(before).map(pageOf)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await r.store.meta<number>("record.cursor.u1")).toBe(10);
  });

  it("takes a 404 on a page beyond page 1 as the end and resets the cursor", async () => {
    const { r, ids } = await list(300);
    await run(r);
    // the count claims 400 decks, but page 13 is gone
    r.net.handlers.unshift((c) => {
      if (c.method !== "GET" || !/\/users\/v2\/u1\/decks\/\?page=/.test(c.url)) {
        return undefined;
      }
      const page = pageOf(c);
      return page >= 13
        ? { status: 404 }
        : {
            json: {
              count: 400,
              data: ids.slice((page - 1) * 25, page * 25).map((id) => ({ id, ...rec(1, 1) })),
            },
          };
    });
    await r.store.setMeta("record.cursor.u1", 11);
    await run(r);
    expect(await r.store.meta<number>("record.cursor.u1")).toBe(1);
    expect((await r.store.status()).error).toBe("");
    expect((await status(r)).error).toBe("");
  });

  it("keeps the cursor on a page that fails, and passes it after three runs", async () => {
    const { r, ids } = await list(300);
    await run(r);
    r.net.handlers.unshift((c) =>
      c.method === "GET" && /\/users\/v2\/u1\/decks\/\?page=5&/.test(c.url)
        ? { status: 500 }
        : undefined,
    );
    void ids;
    await r.store.setMeta("record.cursor.u1", 5);
    await run(r);
    expect(await r.store.meta<number>("record.cursor.u1")).toBe(5);
    await run(r);
    expect(await r.store.meta<number>("record.cursor.u1")).toBe(5);
    await run(r);
    expect(await r.store.meta<number>("record.cursor.u1")).toBe(6);
  });
});

describe("how often the MV record and note steps run", () => {
  const sync = async (r: ReturnType<typeof rig>, reason: "button" | "alarm" | "scan") => {
    expect(r.engine.start(reason)).toBe(true);
    await r.engine.wait();
  };
  const listReads = (r: ReturnType<typeof rig>) =>
    r.net.calls.filter((c) => c.method === "GET" && /\/users\/v2\/u1\/decks\/\?page=/.test(c.url));

  it("never runs after a scan", async () => {
    const { r } = await setup({ ids: deckIds(60) });
    await sync(r, "scan");
    expect(r.net.count("GET", `${kf}/sync`)).toBe(0);
    expect(puts(r)).toHaveLength(0);
    expect(await r.store.meta("record.status")).toBeUndefined();
    // the MV list itself is still read, and the walk reads no extra page
    expect(listReads(r).map((c) => Number(new URL(c.url).searchParams.get("page")))).toEqual([
      1, 2, 3,
    ]);
  });

  it("runs at most once an hour for a background sync, but always for the button", async () => {
    const { r } = await setup({ ids: deckIds(60), casual: {} });
    await sync(r, "alarm");
    expect(r.net.count("GET", `${kf}/sync`)).toBe(2);
    await sync(r, "alarm");
    await sync(r, "alarm");
    expect(r.net.count("GET", `${kf}/sync`)).toBe(2);
    await sync(r, "button");
    expect(r.net.count("GET", `${kf}/sync`)).toBe(4);
    // the period has passed
    await r.store.setMeta("record.last", -2_000_000);
    await r.store.setMeta("record.notes.last", -2_000_000);
    await sync(r, "alarm");
    expect(r.net.count("GET", `${kf}/sync`)).toBe(6);
  });

  it("keeps each period on its own", async () => {
    const { r } = await setup({ ids: deckIds(3), casual: {} });
    await sync(r, "alarm");
    await r.store.setMeta("record.last", -2_000_000);
    await sync(r, "alarm");
    // only the record step was due: one more read of the switch
    expect(r.net.count("GET", `${kf}/sync`)).toBe(3);
  });
});

describe("the shared MV pace in the record sync", () => {
  it("waits the gap between MV writes and slows the whole pace on a 429", async () => {
    const { r } = await setup({
      ids: ["a", "b"],
      casual: { a: rec(1, 1), b: rec(1, 1) },
      mode: "kfc",
      limits: { base: 5_000, max: 120_000 },
    });
    r.net.on("PUT", scores, () => ({
      json: {
        mode: "kfc",
        results: [
          { deckId: "a", result: "push", wins: 2, losses: 2 },
          { deckId: "b", result: "push", wins: 2, losses: 2 },
        ],
      },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ status: 429 }));
    await run(r);
    // three tries on the first write: 5 s, then 10 s, then 20 s
    expect(r.pacer.wait).toBe(40_000);
    expect(await status(r)).toMatchObject({ pushed: 0, deferred: 2 });
  });

  it("goes back to the normal wait after a write that MV took", async () => {
    const { r } = await setup({
      ids: ["a"],
      casual: { a: rec(1, 1) },
      mode: "kfc",
      limits: { base: 5_000, max: 120_000 },
    });
    r.pacer.slow(null);
    r.net.on("PUT", scores, () => ({
      json: { mode: "kfc", results: [{ deckId: "a", result: "push", wins: 2, losses: 2 }] },
    }));
    r.net.on("POST", /casual_scores\/$/, () => ({ json: {} }));
    await run(r);
    expect(r.pacer.wait).toBe(5_000);
    expect(await status(r)).toMatchObject({ pushed: 1 });
  });
});

describe("a skipped step keeps no period", () => {
  it("runs at the next background sync after kf.c is connected", async () => {
    const { r } = await setup({ ids: deckIds(3), casual: {} });
    await r.store.signOut("kfc", "k1", "refresh");
    expect(r.engine.start("alarm")).toBe(true);
    await r.engine.wait();
    expect(await status(r)).toMatchObject({ skipped: "no keyforge.cards account is connected" });
    expect(r.net.count("GET", `${kf}/sync`)).toBe(0);
    // five minutes later the person connects kf.c; the next background sync runs the steps
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    expect(r.engine.start("alarm")).toBe(true);
    await r.engine.wait();
    expect(r.net.count("GET", `${kf}/sync`)).toBe(2);
    expect(await status(r)).toMatchObject({ skipped: "", unavailable: true });
    // now the period holds
    expect(r.engine.start("alarm")).toBe(true);
    await r.engine.wait();
    expect(r.net.count("GET", `${kf}/sync`)).toBe(2);
  });

  it("runs at the next background sync after MV access is granted", async () => {
    const { r } = await setup({ ids: deckIds(3), casual: {} });
    r.noAccess.add("mv");
    expect(r.engine.start("alarm")).toBe(true);
    await r.engine.wait();
    r.noAccess.delete("mv");
    expect(r.engine.start("alarm")).toBe(true);
    await r.engine.wait();
    expect(await status(r)).toMatchObject({ skipped: "" });
    expect(r.net.count("GET", `${kf}/sync`)).toBe(2);
  });

  it("always runs after a sign-in, and a step that ran and failed keeps its period", async () => {
    const { r } = await setup({ ids: deckIds(3), casual: {} });
    r.net.handlers.unshift((c) => (c.url === `${kf}/sync` ? { status: 500 } : undefined));
    expect(r.engine.start("alarm")).toBe(true);
    await r.engine.wait();
    const calls = r.net.count("GET", `${kf}/sync`);
    expect(calls).toBeGreaterThan(0);
    expect(r.engine.start("alarm")).toBe(true);
    await r.engine.wait();
    expect(r.net.count("GET", `${kf}/sync`)).toBe(calls);
    expect(r.engine.start("signin")).toBe(true);
    await r.engine.wait();
    expect(r.net.count("GET", `${kf}/sync`)).toBeGreaterThan(calls);
  });
});

describe("a 429 on a list page of the record walk", () => {
  it("slows the shared pace and takes a turn before the retry", async () => {
    const ids = deckIds(75);
    const { r } = await setup({
      ids,
      casual: Object.fromEntries(ids.map((i) => [i, rec(1, 1)])),
      limits: { base: 5_000, max: 120_000 },
    });
    r.net.on("PUT", scores, () => ({ json: { mode: "keep", results: [] } }));
    await run(r);
    const waits: number[] = [];
    const turn = r.pacer.turn.bind(r.pacer);
    r.pacer.turn = (signal) => {
      waits.push(r.pacer.wait);
      return turn(signal);
    };
    const slowed: (number | null)[] = [];
    const slow = r.pacer.slow.bind(r.pacer);
    r.pacer.slow = (ms) => {
      slowed.push(ms);
      slow(ms);
    };
    let limited = 1;
    r.net.handlers.unshift((c) =>
      c.method === "GET" && /\/users\/v2\/u1\/decks\/\?page=2&/.test(c.url) && limited-- > 0
        ? { status: 429, headers: { "retry-after": "7" } }
        : undefined,
    );
    await r.store.setMeta("record.cursor.u1", 2);
    await run(r);
    expect(slowed).toContain(7_000);
    // the turn of the retry comes after the slow-down: the wait of that turn is the doubled one
    expect(waits.some((w) => w >= 10_000)).toBe(true);
  });
});

describe("the failure count of a list page", () => {
  it("starts again from one after the page read fine", async () => {
    const { r } = await setup({
      ids: deckIds(300),
      casual: Object.fromEntries(deckIds(300).map((i) => [i, rec(1, 1)])),
    });
    r.net.on("PUT", scores, () => ({ json: { mode: "keep", results: [] } }));
    await run(r);
    let broken = true;
    r.net.handlers.unshift((c) =>
      broken && c.method === "GET" && /\/users\/v2\/u1\/decks\/\?page=5&/.test(c.url)
        ? { status: 500 }
        : undefined,
    );
    await r.store.setMeta("record.cursor.u1", 5);
    await run(r); // fails once: n = 1
    broken = false;
    await run(r); // reads fine: the count is cleared
    expect(await r.store.meta("record.fail.u1")).toEqual({ page: 0, n: 0 });
    broken = true;
    await r.store.setMeta("record.cursor.u1", 5);
    await run(r); // fails: n = 1 again (was 2 without the clear)
    await r.store.setMeta("record.cursor.u1", 5);
    await run(r); // fails: n = 2, so page 5 is not passed (it would be, with the old count)
    expect(await r.store.meta<number>("record.cursor.u1")).toBe(5);
  });
});
