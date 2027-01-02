import { describe, expect, it } from "vite-plus/test";

import { defaults } from "../src/settings.ts";
import type { NotesStatus, RecordStatus } from "../src/record.ts";
import type { Account } from "../src/types.ts";
import { mvDecks, rig } from "./fakes.ts";

const kf = "https://decks.keyforge.cards/api/amasser";
const mv = "https://www.keyforgegame.com";

const account = (p: Partial<Account> & Pick<Account, "site" | "id">): Account => ({
  username: p.id,
  token: `tok-${p.id}`,
  signedOut: false,
  seen: 0,
  ...p,
});

type Casual = Record<string, Record<string, unknown>>;
const rec = (wins: number, losses: number) => ({ casual_wins: wins, casual_losses: losses });
type Note = { id: string; text: string };

/** Two MV accounts: u1 lists a1, a2 and the shared deck s; u2 lists b1, b2 and s. */
const setup = async (
  opts: {
    u1?: string[];
    u2?: string[];
    casual1?: Casual;
    casual2?: Casual;
    notes?: Record<string, Note[]>;
    syncNotes?: boolean;
    mode?: string;
  } = {},
) => {
  const r = rig();
  const s = defaults();
  s.targets.dok = false;
  s.targets.kfc = true;
  await r.store.setSettings(s);
  await r.store.putAccount(account({ site: "mv", id: "u1" }));
  await r.store.putAccount(account({ site: "mv", id: "u2" }));
  await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
  const u1 = opts.u1 ?? ["a1", "a2", "s"];
  const u2 = opts.u2 ?? ["b1", "b2", "s"];
  mvDecks(
    r.net,
    "u1",
    () => u1,
    undefined,
    () => opts.casual1 ?? {},
  );
  mvDecks(
    r.net,
    "u2",
    () => u2,
    undefined,
    () => opts.casual2 ?? {},
  );
  r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
  r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
    json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
  }));
  r.net.on("GET", `${kf}/settings`, () => ({ json: { settings: null } }));
  r.net.on("PUT", `${kf}/settings`, () => ({ json: {} }));
  r.net.on("POST", `${kf}/mine`, () => ({ status: 204 }));
  r.net.on("GET", `${kf}/sync`, () => ({
    json: { conflictMode: opts.mode ?? "kfc", syncNotes: opts.syncNotes ?? false },
  }));
  r.net.on("GET", /\/api\/decks\/v2\/[^/]+\/\?links=/, (c) => {
    const id = decodeURIComponent(/\/v2\/([^/]+)\//.exec(c.url)![1]!);
    return { json: { _linked: { notes: opts.notes?.[id] ?? [] } } };
  });
  return r;
};

const run = async (r: ReturnType<typeof rig>): Promise<void> => {
  expect(r.engine.start("button")).toBe(true);
  await r.engine.wait();
};

const pushAll = (r: ReturnType<typeof rig>, route: string, extra: Record<string, unknown>) =>
  r.net.on("PUT", `${kf}/${route}`, (c) => ({
    json: {
      mode: "kfc",
      results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
        deckId: i.deckId,
        result: "push",
        ...extra,
      })),
    },
  }));

const scoreWrites = (r: ReturnType<typeof rig>) =>
  r.net.calls.filter((c) => c.method === "POST" && c.url.endsWith("casual_scores/"));

describe("two MV accounts: scores", () => {
  it("skips a deck that both list and writes each deck with its own user and token", async () => {
    const r = await setup({
      casual1: { a1: rec(1, 1), a2: rec(2, 2), s: rec(0, 0) },
      casual2: { b1: rec(3, 3), b2: rec(4, 4), s: rec(9, 9) },
    });
    pushAll(r, "scores", { wins: 7, losses: 8 });
    r.net.on("POST", /casual_scores\/$/, () => ({ json: {} }));
    await run(r);
    const put = r.net.calls.find((c) => c.method === "PUT" && c.url === `${kf}/scores`)!;
    const ids = (put.body as { items: { deckId: string }[] }).items.map((i) => i.deckId).sort();
    expect(ids).toEqual(["a1", "a2", "b1", "b2"]);
    const w = scoreWrites(r)
      .map((c) => `${c.url.replace(mv, "")} ${c.auth}`)
      .sort();
    expect(w).toEqual([
      "/api/users/v2/u1/decks/a1/casual_scores/ Token tok-u1",
      "/api/users/v2/u1/decks/a2/casual_scores/ Token tok-u1",
      "/api/users/v2/u2/decks/b1/casual_scores/ Token tok-u2",
      "/api/users/v2/u2/decks/b2/casual_scores/ Token tok-u2",
    ]);
    const st = (await r.store.meta<RecordStatus>("record.status"))!;
    expect(st).toMatchObject({ shared: 1, pushed: 4 });
  });

  it("never sends the 0/0 of one account for the shared deck (mv mode would clear kf.c)", async () => {
    const r = await setup({
      casual1: { s: rec(0, 0), a1: rec(1, 1) },
      casual2: { s: rec(5, 5), b1: rec(1, 1) },
      mode: "mv",
    });
    r.net.on("PUT", `${kf}/scores`, (c) => ({
      json: {
        mode: "mv",
        results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
          deckId: i.deckId,
          result: "ok",
        })),
      },
    }));
    await run(r);
    const put = r.net.calls.find((c) => c.method === "PUT" && c.url === `${kf}/scores`)!;
    expect(JSON.stringify(put.body)).not.toContain('"s"');
  });

  it("keeps skipping it in a later run, from the stored decks", async () => {
    const r = await setup({
      casual1: { s: rec(0, 0), a1: rec(1, 1) },
      casual2: { s: rec(5, 5), b1: rec(1, 1) },
    });
    r.net.on("PUT", `${kf}/scores`, (c) => ({
      json: {
        mode: "kfc",
        results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
          deckId: i.deckId,
          result: "same",
        })),
      },
    }));
    await run(r);
    await run(r);
    const puts = r.net.calls.filter((c) => c.method === "PUT" && c.url === `${kf}/scores`);
    expect(puts).toHaveLength(2);
    expect(puts.every((c) => !JSON.stringify(c.body).includes('"s"'))).toBe(true);
  });

  it("defers only the writes of the account that signed out, and B still writes", async () => {
    const r = await setup({
      u1: ["a1", "a2"],
      u2: ["b1", "b2"],
      casual1: { a1: rec(1, 1), a2: rec(1, 1) },
      casual2: { b1: rec(1, 1), b2: rec(1, 1) },
    });
    pushAll(r, "scores", { wins: 7, losses: 8 });
    r.net.on("POST", /\/users\/v2\/u1\/decks\/[^/]+\/casual_scores\/$/, () => ({ status: 401 }));
    r.net.on("POST", /\/users\/v2\/u2\/decks\/[^/]+\/casual_scores\/$/, () => ({ json: {} }));
    await run(r);
    const w = scoreWrites(r);
    expect(w.filter((c) => c.url.includes("/u1/"))).toHaveLength(1);
    expect(w.filter((c) => c.url.includes("/u2/"))).toHaveLength(2);
    const accounts = await r.store.accounts("mv");
    expect(accounts.find((x) => x.id === "u1")!.signedOut).toBe(true);
    expect(accounts.find((x) => x.id === "u2")!.signedOut).toBe(false);
    expect(await r.store.meta<RecordStatus>("record.status")).toMatchObject({
      pushed: 2,
      deferred: 2,
    });
  });

  it("does not send the decks of an account that signed out during the walk", async () => {
    const r = await setup({
      u1: ["a1"],
      u2: ["b1"],
      casual1: { a1: rec(1, 1) },
      casual2: { b1: rec(1, 1) },
    });
    r.net.on("PUT", `${kf}/scores`, () => ({ json: { mode: "kfc", results: [] } }));
    // u2's list answers on the first run, then 401 in the record walk: it signs out.
    let calls = 0;
    r.net.handlers.unshift((c) =>
      /\/users\/v2\/u2\/decks\/\?/.test(c.url) && ++calls > 1 ? { status: 401 } : undefined,
    );
    await run(r);
    await run(r);
    const puts = r.net.calls.filter((c) => c.method === "PUT" && c.url === `${kf}/scores`);
    const last = puts.at(-1);
    expect(last === undefined || !JSON.stringify(last.body).includes("b1")).toBe(true);
  });
});

describe("two MV accounts: notes", () => {
  it("does not read or write the note of a shared deck, in this run or the next", async () => {
    const r = await setup({
      syncNotes: true,
      notes: { a1: [{ id: "n1", text: "one" }], s: [{ id: "ns", text: "shared" }] },
    });
    pushAll(r, "notes/mv", { note: "from kf" });
    r.net.on("POST", /\/notes\/$/, () => ({ status: 201, json: {} }));
    r.net.on("PUT", /\/notes\/n1\/$/, () => ({ json: {} }));
    await run(r);
    await run(r);
    const reads = r.net.calls.filter((c) => /\/api\/decks\/v2\/[^/]+\/\?links=/.test(c.url));
    expect(reads.some((c) => c.url.includes("/v2/s/"))).toBe(false);
    expect(reads.filter((c) => c.url.includes("/v2/a1/"))).toHaveLength(2);
    const puts = r.net.calls.filter((c) => c.method === "PUT" && c.url === `${kf}/notes/mv`);
    expect(puts.every((c) => !JSON.stringify(c.body).includes('"s"'))).toBe(true);
    const w = r.net.calls.filter((c) => /\/users\/v2\/[^/]+\/decks\/[^/]+\/notes\//.test(c.url));
    expect(w.every((c) => !c.url.includes("/decks/s/"))).toBe(true);
    // each write carries the token of the account of the deck
    const a1 = w.find((c) => c.url.includes("/u1/decks/a1/"))!;
    expect(a1.auth).toBe("Token tok-u1");
    const b1 = w.find((c) => c.url.includes("/u2/decks/b1/"))!;
    expect(b1.auth).toBe("Token tok-u2");
    expect(w.some((c) => c.url.includes("/u2/decks/a1/"))).toBe(false);
    expect(await r.store.meta<NotesStatus>("record.notes")).toMatchObject({ shared: 1 });
  });

  it("goes on with the next account when one signs out", async () => {
    const r = await setup({ u1: ["a1"], u2: ["b1"], syncNotes: true });
    r.net.on("PUT", `${kf}/notes/mv`, (c) => ({
      json: {
        mode: "keep",
        results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
          deckId: i.deckId,
          result: "ok",
        })),
      },
    }));
    r.net.handlers.unshift((c) =>
      /\/decks\/v2\/a1\/\?links=/.test(c.url) ? { status: 401 } : undefined,
    );
    await run(r);
    const reads = r.net.calls.filter((c) => /\/api\/decks\/v2\/[^/]+\/\?links=/.test(c.url));
    expect(reads.map((c) => /v2\/(\w+)\//.exec(c.url)![1])).toEqual(["a1", "b1"]);
    expect((await r.store.accounts("mv")).find((x) => x.id === "u1")!.signedOut).toBe(true);
    expect(await r.store.meta<NotesStatus>("record.notes")).toMatchObject({ read: 1, ok: 1 });
  });
});
