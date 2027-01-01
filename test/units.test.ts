import { describe, expect, it } from "vite-plus/test";

import { sleep } from "../src/http.ts";
import { mergeNote, mergeTags } from "../src/merge.ts";
import { defaults, fromV1, newer, normalize, sources } from "../src/settings.ts";
import { legacy, Store } from "../src/store.ts";
import { kfcTag } from "../src/sync.ts";
import { Kfc } from "../src/sites/kfc.ts";
import { FakeFetch, MemoryKV } from "./fakes.ts";
import { redact } from "../src/redact.ts";
import { errorFields, route, siteOf } from "../src/log.ts";
import { buildReport } from "../src/report.ts";
import { AuthError, HttpError } from "../src/http.ts";

describe("settings", () => {
  it("fills the gaps with defaults", () => {
    const s = normalize({
      targets: { tco: true },
      notes: { winner: "dok" },
      mapping: { "kfc:1": ["u1", 5] },
    });
    expect(s.targets).toEqual({ dok: false, tco: true, kfc: true });
    expect(s.notes).toEqual({ sync: false, tags: false, winner: "dok" });
    expect(normalize({}).notes.winner).toBe("none");
    expect(s.mapping).toEqual({ "kfc:1": ["u1"] });
    expect(s.remove).toEqual({ dok: false, tco: false, kfc: false });
  });

  it("copies the tags of older settings that copied the notes", () => {
    expect(normalize({ notes: { sync: true } }).notes.tags).toBe(true);
    expect(normalize({ notes: { sync: true, tags: false } }).notes.tags).toBe(false);
  });

  it("reads the settings of Amasser 1", () => {
    const s = fromV1({ linkDok: true, syncAuto: true, syncDok: false, syncTco: true });
    expect([s.links.dok, s.auto, s.targets.dok, s.targets.tco]).toEqual([true, true, false, true]);
  });

  it("gives an unchanged Amasser 1 setting the default of Amasser 1", () => {
    const s = fromV1({});
    expect([s.links.dok, s.auto, s.targets.dok, s.targets.tco]).toEqual([
      false,
      false,
      true,
      false,
    ]);
    expect(s.targets.kfc).toBe(true);
    expect(s.notes.winner).toBe("none");
  });

  it("keeps the later change", () => {
    const a = { ...defaults(), updatedAt: 5 };
    const b = { ...defaults(), updatedAt: 6 };
    expect(newer(a, b)).toBe(b);
    expect(newer(b, a)).toBe(b);
  });

  it("maps all Master Vault accounts to a target without an entry", () => {
    const s = defaults();
    expect(sources(s, "dok:1", ["u1", "u2"])).toEqual(["u1", "u2"]);
    s.mapping["dok:1"] = ["u2"];
    expect(sources(s, "dok:1", ["u1", "u2"])).toEqual(["u2"]);
  });
});

describe("merge", () => {
  it("takes the side that changed, and the winner if both did", () => {
    expect(mergeNote("a", "a", "b", "dok")).toBe("b");
    expect(mergeNote("a", "c", "a", "kfc")).toBe("c");
    expect(mergeNote("a", "c", "b", "kfc")).toBe("b");
    expect(mergeNote("a", "c", "b", "dok")).toBe("c");
    expect(mergeNote("", "x", "x", "dok")).toBe("x");
  });

  it("keeps both notes when both changed and there is no winner", () => {
    expect(mergeNote("a", "c", "b", "none")).toBeNull();
    expect(mergeNote("a", "a", "b", "none")).toBe("b");
  });

  it("merges tags as a union with removals", () => {
    expect(mergeTags(["a", "b"], ["a", "b", "c"], ["b", "d"])).toEqual(["b", "c", "d"]);
    expect(mergeTags([], ["a"], ["b"])).toEqual(["a", "b"]);
  });

  it("makes keyforge.cards tags from DoK tag names", () => {
    expect(kfcTag("Box 3 / Shelf!")).toBe("box-3-shelf");
    expect(kfcTag("???")).toBe("");
  });
});

describe("store", () => {
  it("moves the storage of Amasser 1", async () => {
    const kv = new MemoryKV();
    await kv.set({
      "zmv.a": true,
      "zdok.a": "import error",
      "ztco.b": true,
      authDok: "d",
      syncingMv: 1,
    });
    const s = new Store(kv);
    expect(await s.migrate({ syncTco: true })).toEqual({ dok: "d" });
    expect(await s.mvDecks(legacy)).toEqual(["a"]);
    expect(await s.done("dok", legacy)).toEqual({ a: "import error" });
    expect((await s.settings()).targets.tco).toBe(true);
    expect(kv.data["zmv.a"]).toBeUndefined();
    expect(kv.data["syncingMv"]).toBeUndefined();
    expect(await s.migrate({})).toEqual({});
  });

  it("keeps the Amasser 1 defaults for a user who changed no setting", async () => {
    const kv = new MemoryKV();
    await kv.set({ "zmv.a": true, "zdok.a": true });
    const s = new Store(kv);
    await s.migrate({});
    expect((await s.settings()).targets).toEqual({ dok: true, tco: false, kfc: true });
  });

  it("gives a new install the defaults", async () => {
    const s = new Store(new MemoryKV());
    await s.migrate({});
    const got = await s.settings();
    expect(got.targets).toEqual({ dok: false, tco: false, kfc: true });
    expect(got.notes.winner).toBe("none");
  });

  it("records gone decks", async () => {
    const s = new Store(new MemoryKV());
    await s.addMvDecks("u", ["a", "b", "c"]);
    expect(await s.setMvDecks("u", ["a", "d"])).toEqual(["b", "c"]);
    expect(await s.gone("u")).toEqual(["b", "c"]);
  });

  it("removes an account and its data", async () => {
    const s = new Store(new MemoryKV());
    await s.putAccount({
      site: "dok",
      id: "1",
      username: "a",
      token: "t",
      signedOut: false,
      seen: 0,
    });
    await s.markDone("dok", "1", { x: "ok" });
    await s.removeAccount("dok", "1");
    expect(await s.accounts()).toEqual([]);
    expect(await s.done("dok", "1")).toEqual({});
  });
});

describe("sleep", () => {
  it("stops on abort", async () => {
    const c = new AbortController();
    const p = sleep(10_000, c.signal);
    c.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
  });
});

describe("Kfc", () => {
  const access = (net: FakeFetch) =>
    net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "jwt", expiresIn: 900, user: { id: "u", name: "Ada", username: "ada" } },
    }));

  it("retries a 429 of decks.keyforge.cards", async () => {
    const net = access(new FakeFetch());
    let n = 0;
    net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () =>
      ++n < 3 ? { status: 429, json: { error: "too_many" } } : { status: 204 },
    );
    await new Kfc(net.fetch, Date.now, 1).mine("refresh", ["a"]);
    expect(n).toBe(3);
    expect(
      net.calls.filter((c) => c.url.endsWith("/mine")).every((c) => c.auth === "Bearer jwt"),
    ).toBe(true);
    // login refuses a token call that also carries its cookie.
    expect(net.calls.every((c) => c.credentials === "omit")).toBe(true);
  });

  it("gives up after 6 tries", async () => {
    const net = access(new FakeFetch());
    net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ status: 429 }));
    await expect(new Kfc(net.fetch, Date.now, 1).mine("refresh", ["a"])).rejects.toThrow("429");
    expect(net.calls.filter((c) => c.url.endsWith("/mine"))).toHaveLength(6);
  });

  it("retries a 503 of a read, and keeps the tries and the time in the error", async () => {
    const net = access(new FakeFetch());
    let n = 0;
    net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () =>
      ++n < 3 ? { status: 503 } : { json: { settings: null } },
    );
    expect(await new Kfc(net.fetch, Date.now, 1).settings("refresh")).toBeNull();
    expect(n).toBe(3);

    const bad = access(new FakeFetch());
    bad.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({ status: 503 }));
    const e = await new Kfc(bad.fetch, Date.now, 1).settings("refresh").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(bad.calls.filter((c) => c.url.endsWith("/settings"))).toHaveLength(3);
    expect(errorFields(e)).toMatchObject({ kind: "http", status: 503, tries: 3 });
  });

  it("does not retry a 503 of a change that is not a replace", async () => {
    const net = access(new FakeFetch());
    net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ status: 503 }));
    await expect(new Kfc(net.fetch, Date.now, 1).mine("refresh", ["a"])).rejects.toThrow("503");
    expect(net.calls.filter((c) => c.url.endsWith("/mine"))).toHaveLength(1);
  });

  it("retries a PUT on a 503 but not on a 504, and keeps the 429 budget", async () => {
    const net = access(new FakeFetch());
    let n = 0;
    net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => {
      n++;
      return { status: 504 };
    });
    await expect(new Kfc(net.fetch, Date.now, 1).setSettings("r", {} as never)).rejects.toThrow(
      "504",
    );
    expect(n).toBe(1);

    const mix = access(new FakeFetch());
    let m = 0;
    mix.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => {
      m++;
      return { status: m <= 2 ? 503 : 429 };
    });
    await expect(new Kfc(mix.fetch, Date.now, 1).settings("r")).rejects.toThrow("429");
    // 2 tries of 503, then 6 tries of 429.
    expect(m).toBe(8);
  });

  it("revokes with the refresh token", async () => {
    const net = new FakeFetch();
    net.on("POST", "https://login.keyforge.cards/api/extension/revoke", () => ({ status: 204 }));
    await new Kfc(net.fetch).revoke("refresh");
    expect(net.calls[0]?.auth).toBe("Bearer refresh");
  });
});

describe("redact", () => {
  it("takes the credentials out of a log line", () => {
    // The parts make a fake token at run time, so the file holds no token.
    const jwt = ["eyJ" + "hbGci", "eyJ" + "1c2Vy", "c2ln" + "bmF0"].join(".");
    const got = redact(
      `https://thecrucible.online/api/decks?token=abc: HTTP 401; Bearer ${jwt}; ` +
        `token: "${"s3" + "cr3t"}"; ${jwt}; ${"a".repeat(40)}; deck 0a1b2c3d-0000-4000-8000-000000000001`,
    );
    expect(got).not.toContain("abc");
    expect(got).not.toContain("s3cr3t");
    expect(got).not.toContain("eyJ");
    expect(got).not.toContain("a".repeat(40));
    expect(got).toContain("https://thecrucible.online/api/decks?[hidden]");
    expect(got).toContain("0a1b2c3d-0000-4000-8000-000000000001");
  });

  it("keeps the request path and status in a log line", () => {
    const id = "0a1b2c3d-0000-4000-8000-000000000001";
    const line = `GET www.keyforgegame.com/api/master-vault/decks/${id}/accolades status 200 in 9 ms`;
    expect(redact(line)).toBe(line);
    const post = "POST thecrucible.online/api/account/token status 200 in 605 ms";
    expect(redact(post)).toBe(post);
  });

  it("hides a long token that has slashes in it", () => {
    const token = ["Zx9" + "Qw2Lm", "Pk7" + "RtYv4Nb", "Hj8" + "UcXe3Ws", "Df6Ga1Bn"].join("/");
    expect(redact(`refresh ${token}`)).toBe("refresh [hidden]");
  });
});

describe("log", () => {
  it("makes a route without IDs or a query", () => {
    expect(
      route(
        "https://decksofkeyforge.com/api/decks/42f7a620-5ce3-404e-bb45-41fae9de78a1/import-and-add?x=tok",
      ),
    ).toBe("decksofkeyforge.com/api/decks/:id/import-and-add");
    expect(route("https://decksofkeyforge.com/api/tags/secured/tag/20577112/deck/25870581")).toBe(
      "decksofkeyforge.com/api/tags/secured/tag/:id/deck/:id",
    );
  });

  it("finds the site of a URL", () => {
    expect(siteOf("https://www.keyforgegame.com/api/users/self/")).toBe("mv");
    expect(siteOf("https://decks.keyforge.cards/api/amasser/notes")).toBe("kfc");
    expect(siteOf("https://example.com/")).toBeUndefined();
  });

  it("classes an error", () => {
    expect(errorFields(new AuthError(401, "https://thecrucible.online/api/decks", null))).toEqual({
      kind: "auth",
      status: 401,
      route: "thecrucible.online/api/decks",
    });
    expect(errorFields(new HttpError(429, "https://decksofkeyforge.com/a", null)).kind).toBe(
      "rate-limit",
    );
    expect(errorFields(new TypeError("Failed to fetch")).kind).toBe("network");
    expect(errorFields(new Error("x")).kind).toBe("other");
  });
});

describe("report", () => {
  it("sends no account name and only a deck ID in the deck field", () => {
    const r = buildReport(
      [
        {
          site: "tco",
          account: "amy",
          step: "import",
          kind: "import",
          deck: "42f7a620-5ce3-404e-bb45-41fae9de78a1",
        },
        {
          site: "dok",
          account: "bob",
          kind: "http",
          status: 500,
          route: "decksofkeyforge.com/x",
          deck: "not a deck",
        },
        { site: "tco", account: "amy", kind: "auth", status: 401 },
      ],
      "2.4.0",
      "chrome",
    );
    expect(r).toEqual({
      version: "2.4.0",
      browser: "chrome",
      errors: [
        {
          site: "tco",
          account: "account 1",
          step: "import",
          kind: "import",
          deck: "42f7a620-5ce3-404e-bb45-41fae9de78a1",
        },
        {
          site: "dok",
          account: "account 2",
          kind: "http",
          status: 500,
          route: "decksofkeyforge.com/x",
        },
        { site: "tco", account: "account 1", kind: "auth", status: 401 },
      ],
    });
    expect(JSON.stringify(r)).not.toMatch(/amy|bob/);
  });
});
