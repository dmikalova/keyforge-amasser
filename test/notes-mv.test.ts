import { describe, expect, it } from "vite-plus/test";

import { defaults } from "../src/settings.ts";
import { readMvSyncStatus, type NotesStatus } from "../src/record.ts";
import type { Account } from "../src/types.ts";
import { deckIds, mvDecks, rig } from "./fakes.ts";

const kf = "https://decks.keyforge.cards/api/amasser";
const putUrl = `${kf}/notes/mv`;

const account = (p: Partial<Account> & Pick<Account, "site" | "id">): Account => ({
  username: p.id,
  token: `tok-${p.id}`,
  signedOut: false,
  seen: 0,
  ...p,
});

type Note = { id: string; text: string; created_timestamp?: string };

const setup = async (
  opts: { ids?: string[]; notes?: Record<string, Note[]>; syncNotes?: boolean; dok?: boolean } = {},
) => {
  const r = rig();
  const s = defaults();
  s.targets.dok = false;
  s.targets.kfc = true;
  if (opts.dok === true) {
    s.notes.tags = true;
  }
  await r.store.setSettings(s);
  await r.store.putAccount(account({ site: "mv", id: "u1", token: "good" }));
  await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
  if (opts.dok === true) {
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.addSiteIds("dok", "amy", { a: "1" });
  }
  const ids = opts.ids ?? deckIds(3);
  const notes = opts.notes ?? {};
  mvDecks(r.net, "u1", () => ids);
  r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
  r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
    json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
  }));
  r.net.on("GET", `${kf}/settings`, () => ({ json: { settings: null } }));
  r.net.on("PUT", `${kf}/settings`, () => ({ json: {} }));
  r.net.on("POST", `${kf}/mine`, () => ({ status: 204 }));
  r.net.on("GET", `${kf}/sync`, () => ({
    json: { conflictMode: "keep", syncNotes: opts.syncNotes ?? true },
  }));
  r.net.on("GET", /\/api\/decks\/v2\/[^/]+\/\?links=/, (c) => {
    const id = decodeURIComponent(/\/v2\/([^/]+)\//.exec(c.url)![1]!);
    return { json: { data: { id }, _linked: { notes: notes[id] ?? [] } } };
  });
  if (opts.dok === true) {
    r.net.on("GET", "https://decksofkeyforge.com/api/users/secured/your-user", () => ({
      json: { id: "amy", username: "amy" },
    }));
    r.net.on("GET", "https://decksofkeyforge.com/api/tags/secured/my-tags", () => ({
      status: 401,
    }));
    r.net.on("GET", `${kf}/notes`, () => ({ json: { decks: [] } }));
  }
  return { r, ids };
};

const run = async (r: ReturnType<typeof rig>): Promise<void> => {
  expect(r.engine.start("button")).toBe(true);
  await r.engine.wait();
};

const status = async (r: ReturnType<typeof rig>) =>
  (await r.store.meta<NotesStatus>("record.notes"))!;
const reads = (r: ReturnType<typeof rig>) =>
  r.net.calls.filter((c) => c.method === "GET" && /\/api\/decks\/v2\/[^/]+\/\?links=/.test(c.url));
const noteWrites = (r: ReturnType<typeof rig>) =>
  r.net.calls.filter((c) => /\/api\/users\/v2\/[^/]+\/decks\/[^/]+\/notes\//.test(c.url));
const answer =
  (result: string, extra: Record<string, unknown> = {}) =>
  (c: { body: unknown }) => ({
    json: {
      mode: "keep",
      results: (c.body as { items: { deckId: string }[] }).items.map((i) => ({
        deckId: i.deckId,
        result,
        ...extra,
      })),
    },
  });

describe("MV notes", () => {
  it("makes no MV note call while the switch is off", async () => {
    const { r } = await setup({ syncNotes: false });
    await run(r);
    expect(reads(r)).toHaveLength(0);
    expect(r.net.count("PUT", putUrl)).toBe(0);
    // the status says so: it never keeps an old success
    expect(await status(r)).toMatchObject({ off: true, read: 0 });
  });

  it("reads each deck once, sends the note text, an empty text for no note", async () => {
    const { r } = await setup({
      ids: ["a", "b", "c"],
      notes: {
        a: [{ id: "n1", text: "  hello  " }],
        c: [
          { id: "old", text: "older", created_timestamp: "2026-01-01T00:00:00Z" },
          { id: "new", text: "newest", created_timestamp: "2026-06-01T00:00:00Z" },
        ],
      },
    });
    r.net.on("PUT", putUrl, answer("ok"));
    await run(r);
    expect(reads(r)).toHaveLength(3);
    expect(reads(r)[0]!.url).toContain("?links=cards,notes,accolades");
    const put = r.net.calls.find((c) => c.method === "PUT" && c.url === putUrl)!;
    expect(put.body).toEqual({
      items: [
        { deckId: "a", note: "hello" },
        { deckId: "b", note: "" },
        { deckId: "c", note: "newest" },
      ],
    });
    expect(await status(r)).toMatchObject({ read: 3, ok: 3, off: false });
    expect(noteWrites(r)).toHaveLength(0);
  });

  it("reads the switch again before the first note call and obeys a 403 notes_off", async () => {
    const { r } = await setup();
    r.net.on("PUT", putUrl, () => ({ status: 403, json: { error: "notes_off" } }));
    await run(r);
    // once for the record, once before the notes
    expect(r.net.count("GET", `${kf}/sync`)).toBe(2);
    expect(await status(r)).toMatchObject({ off: true });
    expect(noteWrites(r)).toHaveLength(0);
    // a 403 notes_off is not a sign-out of kf.c
    expect((await r.store.accounts("kfc"))[0]!.signedOut).toBe(false);
  });

  it("makes no MV call when the switch goes off between the two reads", async () => {
    const { r } = await setup();
    let n = 0;
    r.net.handlers.unshift((c) =>
      c.method === "GET" && c.url === `${kf}/sync`
        ? { json: { conflictMode: "keep", syncNotes: ++n === 1 } }
        : undefined,
    );
    await run(r);
    expect(reads(r)).toHaveLength(0);
    expect(await status(r)).toMatchObject({ off: true });
  });

  it("writes a pushed note: POST when MV has none, PUT to the note it has, never DELETE", async () => {
    const { r } = await setup({
      ids: ["a", "b"],
      notes: { b: [{ id: "nb", text: "mine" }] },
    });
    r.net.on("PUT", putUrl, answer("push", { note: "from kf" }));
    r.net.on("POST", /\/notes\/$/, () => ({
      status: 201,
      json: { data: { id: "new", text: "from kf", created_timestamp: "2027-01-02T00:00:00Z" } },
    }));
    r.net.on("PUT", /\/notes\/nb\/$/, () => ({ json: {} }));
    await run(r);
    const w = noteWrites(r);
    expect(w.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://www.keyforgegame.com/api/users/v2/u1/decks/a/notes/",
      "PUT https://www.keyforgegame.com/api/users/v2/u1/decks/b/notes/nb/",
    ]);
    expect(reads(r).every((c) => c.url.includes("/api/decks/v2/"))).toBe(true);
    expect(w.every((c) => (c.body as { text: string }).text === "from kf")).toBe(true);
    expect(w.every((c) => c.auth === "Token good" && c.xauth === "Token good")).toBe(true);
    expect(r.net.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(await status(r)).toMatchObject({ pushed: 2 });
  });

  it("counts kept and invalid and writes nothing", async () => {
    const { r } = await setup({ ids: ["a", "b"] });
    r.net.on("PUT", putUrl, (c) => ({
      json: {
        mode: "keep",
        results: (c.body as { items: { deckId: string }[] }).items.map((i, n) => ({
          deckId: i.deckId,
          result: n === 0 ? "kept" : "invalid",
          note: "x",
        })),
      },
    }));
    await run(r);
    expect(noteWrites(r)).toHaveLength(0);
    expect(await status(r)).toMatchObject({ kept: 1, invalid: 1 });
  });

  it("never sends a note longer than 5000 characters", async () => {
    const { r } = await setup({
      ids: ["a", "b"],
      notes: { a: [{ id: "n", text: "x".repeat(5001) }], b: [{ id: "m", text: "y".repeat(5000) }] },
    });
    r.net.on("PUT", putUrl, answer("ok"));
    await run(r);
    const put = r.net.calls.find((c) => c.method === "PUT" && c.url === putUrl)!;
    expect((put.body as { items: { deckId: string }[] }).items.map((i) => i.deckId)).toEqual(["b"]);
    expect(await status(r)).toMatchObject({ invalid: 1, ok: 1 });
  });

  it("marks an unknown deck as mine and asks once more", async () => {
    const { r } = await setup({ ids: ["a"], notes: { a: [{ id: "n", text: "t" }] } });
    r.net.on("PUT", putUrl, answer("unknown"));
    await run(r);
    const order = r.net.calls.map((c) => `${c.method} ${c.url}`);
    const first = order.indexOf(`PUT ${putUrl}`);
    expect(order.slice(first + 1)).toContain(`POST ${kf}/mine`);
    expect(order.filter((x) => x === `PUT ${putUrl}`)).toHaveLength(2);
    expect(await status(r)).toMatchObject({ unknown: 1 });
  });

  it("does nothing on a server without the notes route", async () => {
    const { r } = await setup();
    r.net.on("PUT", putUrl, () => ({ status: 404 }));
    await run(r);
    expect(await status(r)).toMatchObject({ unsupported: true });
    expect((await r.store.status()).error).toBe("");
  });

  it("stops reading after three 429 answers and goes on at the same deck next run", async () => {
    const { r } = await setup({ ids: ["a", "b", "c"] });
    r.net.on("PUT", putUrl, answer("ok"));
    let limited = true;
    r.net.handlers.unshift((c) =>
      limited && /\/decks\/v2\/b\/\?links=/.test(c.url)
        ? { status: 429, headers: { "retry-after": "1" } }
        : undefined,
    );
    await run(r);
    expect(reads(r).map((c) => /v2\/(\w)\//.exec(c.url)![1])).toEqual(["a", "b", "b", "b"]);
    expect(await status(r)).toMatchObject({ read: 1, error: expect.stringContaining("busy") });
    expect(await r.store.meta<number>("notes.cursor.u1")).toBe(1);
    limited = false;
    await run(r);
    expect(
      reads(r)
        .slice(4)
        .map((c) => /v2\/(\w)\//.exec(c.url)![1]),
    ).toEqual(["b", "c", "a"]);
  });

  it("reads at most 30 decks a run and moves a cursor, wrapping at the end", async () => {
    const ids = deckIds(40);
    const { r } = await setup({ ids });
    r.net.on("PUT", putUrl, answer("same"));
    await run(r);
    expect(reads(r)).toHaveLength(30);
    expect(await r.store.meta<number>("notes.cursor.u1")).toBe(30);
    await run(r);
    const second = reads(r)
      .slice(30)
      .map((c) => /v2\/(\w+)\//.exec(c.url)![1]);
    expect(second).toHaveLength(30);
    expect(second[0]).toBe(ids[30]);
    expect(second[10]).toBe(ids[0]);
    expect(await r.store.meta<number>("notes.cursor.u1")).toBe(20);
  });

  it("signs the MV account out on a 401 and stops", async () => {
    const { r } = await setup({ ids: ["a", "b"] });
    r.net.on("PUT", putUrl, answer("ok"));
    r.net.handlers.unshift((c) =>
      /\/decks\/v2\/a\/\?links=/.test(c.url) ? { status: 401 } : undefined,
    );
    await run(r);
    expect(reads(r)).toHaveLength(1);
    expect((await r.store.accounts("mv"))[0]!.signedOut).toBe(true);
  });

  it("runs before the DoK notes sync of the same run", async () => {
    const { r } = await setup({ ids: ["a"], notes: { a: [{ id: "n", text: "t" }] }, dok: true });
    r.net.on("PUT", putUrl, answer("ok"));
    await run(r);
    const at = (m: string, u: string) =>
      r.net.calls.findIndex((c) => c.method === m && c.url === u);
    expect(at("PUT", putUrl)).toBeGreaterThan(-1);
    expect(at("GET", `${kf}/notes`)).toBeGreaterThan(at("PUT", putUrl));
  });

  it("keeps note text and tokens out of the log and the stored status", async () => {
    const { r } = await setup({ ids: ["a"], notes: { a: [{ id: "n", text: "secret words" }] } });
    r.net.on("PUT", putUrl, answer("push", { note: "other secret" }));
    r.net.on("POST", /\/notes\/$/, () => ({ json: {} }));
    r.net.on("PUT", /\/notes\/n\/$/, () => ({ json: {} }));
    await run(r);
    const all = JSON.stringify([
      await r.store.log(),
      await status(r),
      await r.store.meta("record.status"),
    ]);
    expect(all).not.toContain("secret");
    expect(all).not.toContain("good");
    expect(all).not.toContain("refresh");
    expect(all).toMatch(/MV note sync/);
  });

  it("does nothing for a run of one account", async () => {
    const { r } = await setup();
    r.net.on("PUT", putUrl, answer("ok"));
    expect(r.engine.start("button", "mv:u1")).toBe(true);
    await r.engine.wait();
    expect(reads(r)).toHaveLength(0);
  });
});

describe("the status lines of the notes", () => {
  it("says the notes are off, then reads the counts", async () => {
    const { r } = await setup({
      ids: ["a"],
      syncNotes: true,
      notes: { a: [{ id: "n", text: "t" }] },
    });
    r.net.on("PUT", putUrl, answer("ok"));
    await run(r);
    const s = await readMvSyncStatus(r.store);
    expect(s.lines.at(-1)).toMatch(
      /^Notes: 1 deck read from Master Vault, 1 new on keyforge.cards, 0 already the same, 0 written to Master Vault\. Last run: \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/,
    );
    expect(JSON.stringify(s)).not.toContain('"t"');
  });
});

describe("a status never stays an old success", () => {
  const good = async () => {
    const { r } = await setup({ ids: ["a"], notes: { a: [{ id: "n", text: "t" }] } });
    r.net.on("PUT", putUrl, answer("ok"));
    r.net.on("PUT", `${kf}/scores`, () => ({ json: { mode: "keep", results: [] } }));
    await run(r);
    expect(await status(r)).toMatchObject({ read: 1, ok: 1, skipped: "" });
    return r;
  };
  const rec = async (r: ReturnType<typeof rig>) =>
    (await r.store.meta<{ at: number; skipped: string }>("record.status"))!;

  it("turns to off when the note switch is turned off", async () => {
    const r = await good();
    const at = (await status(r)).at;
    r.net.handlers.unshift((c) =>
      c.method === "GET" && c.url === `${kf}/sync`
        ? { json: { conflictMode: "keep", syncNotes: false } }
        : undefined,
    );
    await run(r);
    const st = await status(r);
    expect(st).toMatchObject({ off: true, read: 0 });
    expect(st.at).toBeGreaterThan(at);
  });

  it("turns to an error when the note step throws", async () => {
    const r = await good();
    r.net.handlers.unshift((c) =>
      c.method === "PUT" && c.url === putUrl ? { status: 500 } : undefined,
    );
    await run(r);
    const st = await status(r);
    expect(st.read).toBe(0);
    expect(st.error).toContain("failed");
    expect((await readMvSyncStatus(r.store)).lines.at(-1)).toContain("Notes: not synced");
  });

  it("says why when kf.c is signed out, off, MV access is gone or no MV account is in", async () => {
    const reasons: [string, (r: ReturnType<typeof rig>) => Promise<void>][] = [
      [
        "no keyforge.cards account is connected",
        async (r) => r.store.signOut("kfc", "k1", "refresh"),
      ],
      [
        "keyforge.cards is not a sync target",
        async (r) => {
          const s = defaults();
          s.targets.dok = false;
          s.targets.kfc = false;
          await r.store.setSettings(s);
        },
      ],
      ["Master Vault access is not allowed", async (r) => void r.noAccess.add("mv")],
      ["no Master Vault account is signed in", async (r) => r.store.signOut("mv", "u1", "good")],
    ];
    for (const [why, change] of reasons) {
      const r = await good();
      await change(r);
      await run(r);
      expect(await rec(r)).toMatchObject({ skipped: why });
      expect(await status(r)).toMatchObject({ skipped: why });
      const lines = (await readMvSyncStatus(r.store)).lines;
      expect(lines[0]).toContain(`Scores: not synced, ${why}`);
      expect(lines.at(-1)).toContain(`Notes: not synced, ${why}`);
    }
  });
});
