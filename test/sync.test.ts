import { describe, expect, it } from "vite-plus/test";

import { defaults } from "../src/settings.ts";
import { kfcOff } from "../src/sync.ts";
import { legacy } from "../src/store.ts";
import type { Account, Settings } from "../src/types.ts";
import { deckIds, mvDecks, rig } from "./fakes.ts";

const mvUser = (r: ReturnType<typeof rig>, id = "u1", username = "amy"): void => {
  r.mvToken.value = `tok-${id}`;
  r.net.on("GET", "https://www.keyforgegame.com/api/users/self/", () => ({
    json: { data: { id, username } },
  }));
  r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
};

const account = (p: Partial<Account> & Pick<Account, "site" | "id">): Account => ({
  username: p.id,
  token: `tok-${p.id}`,
  signedOut: false,
  seen: 0,
  ...p,
});

const withSettings = async (r: ReturnType<typeof rig>, f: (s: Settings) => void): Promise<void> => {
  const s = defaults();
  s.targets.dok = false;
  f(s);
  await r.store.setSettings(s);
};

const run = async (r: ReturnType<typeof rig>): Promise<void> => {
  expect(r.engine.start("button")).toBe(true);
  await r.engine.wait();
};

describe("Master Vault", () => {
  it("reads all pages for a new account", async () => {
    const r = rig();
    mvUser(r);
    const ids = deckIds(60);
    mvDecks(r.net, "u1", () => ids);
    await withSettings(r, () => {});
    await run(r);
    expect((await r.store.mvDecks("u1")).length).toBe(60);
    expect(r.net.count("GET", /\/decks\/\?page=/)).toBe(3);
    const s = await r.store.status();
    expect(s.state).toBe("idle");
    expect(s.error).toBe("");
    expect(s.decks).toBe(60);
  });

  it("stops at the first page with no new deck", async () => {
    const r = rig();
    mvUser(r);
    let ids = deckIds(100);
    mvDecks(r.net, "u1", () => ids);
    await withSettings(r, () => {});
    await run(r);
    ids = ["new1", "new2", ...ids];
    r.net.calls = [];
    await run(r);
    expect(r.net.count("GET", /\/decks\/\?page=/)).toBe(2);
    expect(await r.store.mvDecks("u1")).toContain("new2");
  });

  it("does not stop when the local count is high but new decks came", async () => {
    const r = rig();
    mvUser(r);
    let ids = deckIds(30);
    mvDecks(r.net, "u1", () => ids);
    await withSettings(r, () => {});
    await run(r);
    // Ten decks left and five came: the old code stopped on the count.
    ids = ["n1", "n2", "n3", "n4", "n5", ...ids.slice(10)];
    await run(r);
    expect(await r.store.mvDecks("u1")).toContain("n5");
  });

  it("throws on a page error instead of a count of 0", async () => {
    const r = rig();
    r.mvToken.value = "tok";
    r.net.on("GET", "https://www.keyforgegame.com/api/users/self/", () => ({
      json: { data: { id: "u1", username: "amy" } },
    }));
    r.net.on("GET", /\/decks\/\?page=/, () => ({ status: 500 }));
    await withSettings(r, () => {});
    await run(r);
    expect((await r.store.status()).error).toContain("HTTP 500");
  });

  it("adopts the decks of Amasser 1", async () => {
    const r = rig();
    await r.kv.set({ "zmv.a": true, "zmv.b": true, "zdok.a": true, authDok: "x" });
    await r.store.migrate({ syncDok: false });
    mvUser(r);
    mvDecks(r.net, "u1", () => ["c", "b", "a"]);
    await run(r);
    expect((await r.store.mvDecks("u1")).sort()).toEqual(["a", "b", "c"]);
    expect(await r.store.mvDecks(legacy)).toEqual([]);
  });

  it("records the decks of a finished transfer away as gone", async () => {
    const r = rig();
    r.mvToken.value = "tok";
    r.net.on("GET", "https://www.keyforgegame.com/api/users/self/", () => ({
      json: { data: { id: "u1", username: "amy" } },
    }));
    let ids = ["a", "b", "c"];
    mvDecks(r.net, "u1", () => ids);
    let transfers: unknown[] = [];
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: transfers } }));
    await withSettings(r, () => {});
    await run(r);
    transfers = [
      {
        id: 1,
        status: "accepted",
        date: "2026-12-12T10:00:00Z",
        deck: { id: "b" },
        from_user: { username: "amy" },
        to_user: { username: "bob" },
      },
      {
        id: 2,
        status: "pending",
        date: "2026-12-12T11:00:00Z",
        deck: { id: "c" },
        from_user: { username: "amy" },
        to_user: { username: "bob" },
      },
    ];
    ids = ["a", "c"];
    // The baseline of the first check is the empty list, so set one.
    await r.store.setMeta("transfer.u1", "2026-12-01T00:00:00Z");
    await run(r);
    expect(await r.store.gone("u1")).toEqual(["b"]);
    expect((await r.store.mvDecks("u1")).sort()).toEqual(["a", "c"]);
  });
});

describe("the sync", () => {
  it("runs one sync at a time", async () => {
    const r = rig();
    mvUser(r);
    mvDecks(r.net, "u1", () => deckIds(3));
    await withSettings(r, () => {});
    expect(r.engine.start("button")).toBe(true);
    expect(r.engine.start("alarm")).toBe(false);
    await r.engine.wait();
    expect(r.engine.start("alarm")).toBe(true);
    await r.engine.wait();
  });

  it("runs a sync again after a sign-in during a sync", async () => {
    const r = rig();
    mvUser(r);
    mvDecks(r.net, "u1", () => deckIds(3));
    await withSettings(r, () => {});
    r.engine.start("button");
    r.engine.again("signin");
    await r.engine.wait();
    expect(r.engine.busy()).toBe(true);
    await r.engine.wait();
    expect(r.engine.busy()).toBe(false);
  });

  it("drops a queued sync on cancel", async () => {
    const r = rig();
    mvUser(r);
    mvDecks(r.net, "u1", () => deckIds(3));
    await withSettings(r, () => {});
    r.engine.start("button");
    r.engine.again("signin");
    r.engine.cancel();
    await r.engine.wait();
    expect(r.engine.busy()).toBe(false);
  });

  it("keeps a new token that came during a failed sync", async () => {
    const r = rig();
    const a: Account = {
      site: "tco",
      id: "t1",
      username: "ada",
      token: "old",
      signedOut: false,
      seen: 0,
    };
    await r.store.putAccount(a);
    await Promise.all([
      r.store.putAccount({ ...a, token: "new" }),
      r.store.signOut("tco", "t1", "old"),
    ]);
    const [got] = await r.store.accounts("tco");
    expect(got?.token).toBe("new");
    expect(got?.signedOut).toBe(false);
  });

  it("cancels", async () => {
    const r = rig();
    mvUser(r);
    mvDecks(r.net, "u1", () => deckIds(100));
    await withSettings(r, () => {});
    r.engine.start("button");
    r.engine.cancel();
    await r.engine.wait();
    expect((await r.store.status()).error).toBe("Cancelled");
    expect((await r.store.status()).state).toBe("idle");
    const errors = (await r.store.log()).filter((l) => l.error === true);
    expect(errors).toEqual([]);
  });

  it("signs out an account that answers 401 and goes on with the others", async () => {
    const r = rig();
    await withSettings(r, (s) => {
      s.targets.dok = true;
      s.targets.kfc = true;
    });
    await r.store.putAccount(account({ site: "mv", id: "u1", token: "good" }));
    await r.store.addMvDecks("u1", ["a"]);
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    mvDecks(r.net, "u1", () => ["a"]);
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("GET", "https://decksofkeyforge.com/api/users/secured/your-user", () => ({
      status: 401,
    }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ json: {} }));
    await run(r);
    expect((await r.store.accounts("dok"))[0]?.signedOut).toBe(true);
    expect(await r.store.done("kfc", "k1")).toEqual({ a: "ok" });
    expect((await r.store.status()).error).toContain("sign in again");
    const mine = r.net.calls.find((c) => c.url.endsWith("/api/amasser/mine"));
    expect(mine?.auth).toBe("Bearer acc");
  });
});

describe("first sync to keyforge.cards", () => {
  const kfcRig = async () => {
    const r = rig();
    // A new profile: no settings are stored, so the engine uses the defaults.
    await r.store.putAccount(account({ site: "mv", id: "u1", token: "good" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    mvDecks(r.net, "u1", () => deckIds(30));
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    // keyforge.cards already has every deck: it answers 204 and changes nothing.
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ status: 204 }));
    // An old server without the record routes.
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/sync", () => ({ status: 404 }));
    return r;
  };

  it("sends the decks to a connected account without a settings change", async () => {
    const r = await kfcRig();
    await run(r);
    expect(r.net.count("POST", /\/api\/amasser\/mine$/)).toBe(1);
    expect(Object.keys(await r.store.done("kfc", "k1"))).toHaveLength(30);
    expect((await r.store.status()).error).toBe("");
  });

  it("says that everything is synced when nothing was needed", async () => {
    const r = await kfcRig();
    await run(r);
    await r.store.clearLog();
    r.net.calls = [];
    await run(r);
    expect(r.net.count("POST", /\/api\/amasser\/mine$/)).toBe(0);
    const end = (await r.store.log()).find((e) => e.step === "end");
    expect(end?.text).toMatch(/^sync end in \d+ s; everything is already synced$/);
  });
});

describe("connecting keyforge.cards", () => {
  const rigWith = (remote: Settings | null) => {
    const r = rig();
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: remote },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    return r;
  };
  const puts = (r: ReturnType<typeof rig>) =>
    r.net.calls
      .filter((c) => c.method === "PUT")
      .map((c) => (c.body as { settings: Settings }).settings);

  it("turns the copy on for a new account of a person who never saved settings", async () => {
    const r = rigWith(null);
    // Migration stored the old default.
    await r.store.setSettings({ ...defaults(), targets: { dok: false, tco: false, kfc: false } });
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    await r.engine.connectedKfc(false);
    const s = await r.store.settings();
    expect(s.targets.kfc).toBe(true);
    expect(s.updatedAt).toBeGreaterThan(0);
    expect(puts(r).at(-1)?.targets.kfc).toBe(true);
  });

  it("lets the settings kept on keyforge.cards win", async () => {
    const remote = { ...defaults(), updatedAt: 5 };
    remote.targets.kfc = false;
    const r = rigWith(remote);
    await r.store.setSettings({ ...defaults(), targets: { dok: false, tco: false, kfc: false } });
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    await r.engine.connectedKfc(false);
    expect((await r.store.settings()).targets.kfc).toBe(false);
    expect(puts(r).some((x) => x.targets.kfc)).toBe(false);
  });

  it("changes nothing when the read of the settings fails with a sign-out", async () => {
    const r = rig();
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({ status: 401 }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    await r.store.setSettings({ ...defaults(), targets: { dok: false, tco: false, kfc: false } });
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    await r.engine.connectedKfc(false);
    const s = await r.store.settings();
    expect(s.targets.kfc).toBe(false);
    expect(s.updatedAt).toBe(0);
    expect(puts(r)).toEqual([]);
    expect((await r.store.accounts("kfc"))[0]?.signedOut).toBe(true);
  });

  it("never overwrites settings that the account kept with a time", async () => {
    const remote = { ...defaults(), updatedAt: 99 };
    remote.targets.kfc = false;
    remote.targets.dok = true;
    const r = rigWith(remote);
    await r.store.setSettings({ ...defaults(), targets: { dok: false, tco: false, kfc: false } });
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    await r.engine.connectedKfc(false);
    expect(puts(r)).toEqual([]);
    expect((await r.store.settings()).targets.dok).toBe(true);
  });

  it("does not flip an account that was connected before or a saved choice", async () => {
    for (const [known, updatedAt] of [
      [true, 0],
      [false, 7],
    ] as const) {
      const r = rigWith(null);
      await r.store.setSettings({
        ...defaults(),
        targets: { dok: false, tco: false, kfc: false },
        updatedAt,
      });
      await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
      await r.engine.connectedKfc(known);
      expect((await r.store.settings()).targets.kfc).toBe(false);
    }
  });
});

describe("the keyforge.cards connect", () => {
  const tick = () => new Promise<void>((r) => setTimeout(r, 20));
  const off = { ...defaults(), targets: { dok: false, tco: false, kfc: false } };
  const marker = { known: false, account: "k1", id: "1" };
  const setup = async (remote: Settings | null = null, status = 200) => {
    const r = rig();
    await r.store.setSettings(off);
    await r.store.putAccount(account({ site: "mv", id: "u1", token: "good" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    mvDecks(r.net, "u1", () => deckIds(2));
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () =>
      status === 200 ? { json: { settings: remote } } : { status, json: {} },
    );
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ status: 204 }));
    return r;
  };
  /** Hold makes every call wait, so a test can act while a sync is inside it. */
  const hold = (r: ReturnType<typeof rig>) => {
    let release = () => {};
    r.net.hold = new Promise<void>((res) => (release = res));
    return () => {
      r.net.hold = null;
      release();
    };
  };
  const settle = async (r: ReturnType<typeof rig>) => {
    for (let n = 0; n < 5; n++) {
      await tick();
      await r.engine.wait();
    }
  };
  const flipTimes = (r: ReturnType<typeof rig>) =>
    new Set(
      r.net.calls
        .filter((c) => c.method === "PUT")
        .map((c) => (c.body as { settings: Settings }).settings)
        .filter((x) => x.targets.kfc)
        .map((x) => x.updatedAt),
    ).size;
  const syncs = (r: ReturnType<typeof rig>) =>
    r.net.calls.filter((c) => c.method === "GET" && /\/decks\/\?page=/.test(c.url)).length;

  it("turns the copy on once for a double connect, the second sync being a normal one", async () => {
    const r = await setup();
    const release = hold(r);
    await r.engine.connectKfc(false, "k1");
    await tick();
    expect(r.engine.busy()).toBe(true);
    await r.engine.connectKfc(true, "k1");
    release();
    await settle(r);
    expect((await r.store.settings()).targets.kfc).toBe(true);
    expect(await r.engine.connectPending()).toBe(false);
    expect(flipTimes(r)).toBe(1);
    expect(syncs(r)).toBe(2);
  });

  it("turns the copy on at the next sync when the connect comes during a sync", async () => {
    const r = await setup();
    const release = hold(r);
    expect(r.engine.start("button")).toBe(true);
    await tick();
    await r.engine.connectKfc(false, "k1");
    expect(await r.engine.connectPending()).toBe(true);
    release();
    await settle(r);
    expect((await r.store.settings()).targets.kfc).toBe(true);
    expect(await r.engine.connectPending()).toBe(false);
    expect(syncs(r)).toBe(2);
  });

  it("keeps the marker on a cancel in the connect, and the Sync button still works", async () => {
    const r = await setup();
    const release = hold(r);
    await r.engine.connectKfc(false, "k1");
    await tick();
    await r.engine.dropConnect(false);
    r.engine.cancel();
    await r.engine.wait();
    expect(r.engine.busy()).toBe(false);
    expect(await r.engine.connectPending()).toBe(true);
    expect((await r.store.settings()).targets.kfc).toBe(false);
    release();
    expect(r.engine.start("button")).toBe(true);
    await settle(r);
    expect((await r.store.settings()).targets.kfc).toBe(true);
    expect(await r.engine.connectPending()).toBe(false);
  });

  it("clears the marker when kf.c fails, and forces nothing afterwards", async () => {
    const r = await setup(null, 500);
    await r.store.setMeta("connect.pending", marker);
    await run(r);
    expect(await r.engine.connectPending()).toBe(false);
    expect((await r.engine.keepConnect(off)).targets.kfc).toBe(false);
    expect((await r.store.settings()).targets.kfc).toBe(false);
  });

  it("does nothing after a reset in the middle of the connect", async () => {
    const r = await setup();
    const release = hold(r);
    await r.engine.connectKfc(false, "k1");
    await tick();
    r.engine.cancel();
    await r.engine.dropConnect(true);
    await r.engine.wait();
    release();
    await r.store.clear();
    await settle(r);
    expect(flipTimes(r)).toBe(0);
    expect(await r.engine.connectPending()).toBe(false);
    expect(r.engine.busy()).toBe(false);
    expect((await r.store.settings()).updatedAt).toBe(0);
  });

  it("starts a sync from the marker after a restart, unless a cancel ended it", async () => {
    const r = await setup();
    await r.store.setMeta("connect.pending", { ...marker, noSync: true });
    await r.engine.afterRestart();
    expect(r.engine.busy()).toBe(false);
    await r.store.setMeta("connect.pending", marker);
    await r.engine.afterRestart();
    expect(r.engine.busy()).toBe(true);
    await settle(r);
    expect((await r.store.settings()).targets.kfc).toBe(true);
    expect(await r.engine.connectPending()).toBe(false);
  });

  it("gives the flip to the new account after a switch during a sync", async () => {
    const r = await setup();
    const release = hold(r);
    expect(r.engine.start("button")).toBe(true);
    await tick();
    await r.engine.connectKfc(true, "k1");
    await r.engine.dropConnect(true);
    await r.store.removeAccount("kfc", "k1");
    await r.store.putAccount(account({ site: "kfc", id: "k2", token: "refresh2" }));
    await r.engine.connectKfc(false, "k2");
    release();
    await settle(r);
    expect((await r.store.settings()).targets.kfc).toBe(true);
    expect(await r.engine.connectPending()).toBe(false);
  });

  it("runs a second click after the first connect failed", async () => {
    const r = await setup(null, 500);
    await r.engine.connectKfc(false, "k1");
    await settle(r);
    expect(await r.engine.connectPending()).toBe(false);
    // kf.c answers again, and the person clicks Connect once more.
    r.net.handlers.length = 0;
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ status: 204 }));
    mvDecks(r.net, "u1", () => deckIds(2));
    await r.engine.connectKfc(false, "k1");
    await settle(r);
    expect(await r.engine.connectPending()).toBe(false);
    expect((await r.store.settings()).targets.kfc).toBe(true);
  });

  it("keeps a second click that comes while the first sync fails on a revoked token", async () => {
    const r = await setup();
    r.net.handlers.unshift((c) =>
      c.method === "POST" && c.url.endsWith("/api/extension/access") && c.auth === "Bearer old"
        ? { status: 401 }
        : undefined,
    );
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "old" }));
    const release = hold(r);
    await r.engine.connectKfc(false, "k1");
    await tick();
    // The person connects again with a new token while the old one fails.
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    await r.engine.connectKfc(false, "k1");
    release();
    await settle(r);
    expect(await r.engine.connectPending()).toBe(false);
    expect((await r.store.settings()).targets.kfc).toBe(true);
  });

  it("queues a sync for a connect that comes while a cancelled sync ends", async () => {
    const r = await setup();
    const release = hold(r);
    expect(r.engine.start("button")).toBe(true);
    await tick();
    r.engine.cancel();
    // The sync is still busy until its finally ends.
    expect(r.engine.busy()).toBe(true);
    await r.engine.connectKfc(false, "k1");
    release();
    await settle(r);
    expect(await r.engine.connectPending()).toBe(false);
    expect((await r.store.settings()).targets.kfc).toBe(true);
  });

  it("does not force the copy on a save after a cancel", async () => {
    const r = await setup();
    await r.store.setMeta("connect.pending", { ...marker, noSync: true });
    expect((await r.engine.keepConnect(off)).targets.kfc).toBe(false);
  });

  it("keeps an unrelated sync and its queue when a kf.c account is removed", async () => {
    const r = await setup();
    const release = hold(r);
    expect(r.engine.start("button")).toBe(true);
    await tick();
    r.engine.again("settings");
    await r.engine.removeKfc();
    expect(r.engine.busy()).toBe(true);
    release();
    await settle(r);
    expect(syncs(r)).toBe(2);
    expect((await r.store.status()).error).toBe("");
  });

  it("aborts the sync that would run the connect of a removed account", async () => {
    const r = await setup();
    const release = hold(r);
    await r.engine.connectKfc(false, "k1");
    await tick();
    await r.engine.removeKfc();
    await r.engine.wait();
    expect(r.engine.busy()).toBe(false);
    expect(await r.engine.connectPending()).toBe(false);
    release();
  });

  it("forces the copy only for a new account with no saved settings", async () => {
    const r = await setup();
    const put = (known: boolean) =>
      r.store.setMeta("connect.pending", { known, account: "k1", id: "1" });
    await put(false);
    const forced = await r.engine.keepConnect({ ...off, updatedAt: 50 });
    expect(forced.targets.kfc).toBe(true);
    expect(forced.updatedAt).toBe(0);
    await put(true);
    expect((await r.engine.keepConnect(off)).targets.kfc).toBe(false);
    await put(false);
    await r.store.setSettings({ ...off, updatedAt: 9 });
    expect((await r.engine.keepConnect(off)).targets.kfc).toBe(false);
  });

  it("keeps the saved off of an account that holds settings", async () => {
    const r = await setup({ ...off, updatedAt: 99 });
    await r.store.setMeta("connect.pending", marker);
    await run(r);
    expect((await r.store.settings()).targets.kfc).toBe(false);
    expect(flipTimes(r)).toBe(0);
  });
});

describe("tags without the DoK tier", () => {
  it("warns once and does not claim that all is synced", async () => {
    const r = rig();
    await withSettings(r, (s) => {
      s.notes.tags = true;
      s.targets.kfc = true;
    });
    await r.store.putAccount(account({ site: "mv", id: "u1", token: "good" }));
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    await r.store.addSiteIds("dok", "amy", { a: "1" });
    mvDecks(r.net, "u1", () => ["a"]);
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ status: 204 }));
    r.net.on("GET", "https://decksofkeyforge.com/api/users/secured/your-user", () => ({
      json: { id: "amy", username: "amy" },
    }));
    r.net.on("GET", "https://decksofkeyforge.com/api/tags/secured/my-tags", () => ({
      status: 401,
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/notes", () => ({
      json: { decks: [] },
    }));
    await run(r);
    await r.store.clearLog();
    await run(r);
    const log = await r.store.log();
    expect(log.filter((e) => e.level === "warn" && e.step === "notes")).toHaveLength(1);
    expect(log.find((e) => e.step === "end")?.text).not.toContain("already synced");
  });
});

describe("the end of a sync", () => {
  const mine = "https://decks.keyforge.cards/api/amasser/mine";
  const rigKfc = async (f: (s: Settings) => void = () => {}) => {
    const r = rig();
    await withSettings(r, (s) => {
      s.targets.kfc = true;
      f(s);
    });
    await r.store.putAccount(account({ site: "mv", id: "u1", token: "good" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    mvDecks(r.net, "u1", () => deckIds(3));
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", mine, () => ({ status: 204 }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/unmine", () => ({ status: 204 }));
    // An old server without the record routes.
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/sync", () => ({ status: 404 }));
    return r;
  };
  const end = async (r: ReturnType<typeof rig>) =>
    (await r.store.log()).find((e) => e.step === "end")?.text ?? "";
  const again = async (r: ReturnType<typeof rig>) => {
    await run(r);
    await r.store.clearLog();
    await run(r);
  };

  it("names the first send and does not call it added", async () => {
    const r = await rigKfc();
    await run(r);
    expect(await end(r)).toMatch(/^sync end in \d+ s; first sync: sent 3 decks to keyforge.cards$/);
  });

  it("says sent, not synced, for a later run that sent decks", async () => {
    const r = await rigKfc();
    await run(r);
    await r.store.clearLog();
    const [first] = Object.keys(await r.store.done("kfc", "k1"));
    await r.store.unmarkDone("kfc", "k1", [first ?? ""]);
    await run(r);
    expect(await end(r)).toMatch(/; sent 1 to keyforge.cards$/);
  });

  it("says everything is synced when done already had every deck", async () => {
    const r = await rigKfc();
    await again(r);
    expect(await end(r)).toMatch(/; everything is already synced$/);
  });

  it("does not say it after a signed-out target account", async () => {
    const r = await rigKfc();
    await run(r);
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh", signedOut: true }));
    await r.store.clearLog();
    await run(r);
    expect(await end(r)).not.toContain("already synced");
  });

  it("does not say it after a signed-out MV account", async () => {
    const r = await rigKfc();
    await run(r);
    await r.store.putAccount(account({ site: "mv", id: "u1", token: "good", signedOut: true }));
    await r.store.clearLog();
    await run(r);
    expect(await end(r)).not.toContain("already synced");
  });

  it("does not say it when a site has no access", async () => {
    const r = await rigKfc((s) => (s.targets.dok = true));
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    r.noAccess.add("dok");
    await again(r);
    expect(await end(r)).not.toContain("already synced");
  });

  it("does not say it after a failed DoK import that is a warning", async () => {
    const r = await rigKfc((s) => (s.targets.dok = true));
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    r.net.on("GET", "https://decksofkeyforge.com/api/users/secured/your-user", () => ({
      json: { username: "amy" },
    }));
    r.net.on("POST", "https://decksofkeyforge.com/api/decks/filter", () => ({
      json: { decks: [] },
    }));
    r.net.on("POST", /\/api\/decks\/.*\/import-and-add/, () => ({
      status: 417,
      json: { message: "No deck found with Master Vault Deck Id: x" },
    }));
    await run(r);
    expect(await end(r)).not.toContain("already synced");
  });

  it("does not say it after a removal", async () => {
    const r = await rigKfc((s) => (s.remove.kfc = true));
    await run(r);
    await r.store.addGone("u1", ["z"]);
    await r.store.markDone("kfc", "k1", { z: "ok" });
    await r.store.clearLog();
    await run(r);
    expect(r.net.count("POST", /\/api\/amasser\/unmine$/)).toBe(1);
    expect(await end(r)).not.toContain("already synced");
  });

  it("does not warn about an account that signed in after the run started", async () => {
    const r = await rigKfc((s) => (s.targets.kfc = false));
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh", seen: 1e12 }));
    await run(r);
    expect((await r.store.log()).some((e) => e.text === kfcOff)).toBe(false);
  });

  it("does not warn when the settings turned the copy on during the run", async () => {
    const r = await rigKfc((s) => (s.targets.kfc = false));
    // The person turns the copy on after the run read its settings.
    r.net.handlers.length = 0;
    mvDecks(r.net, "u1", () => {
      void r.store.setSettings({ ...defaults(), targets: { dok: false, tco: false, kfc: true } });
      return deckIds(3);
    });
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", mine, () => ({ status: 204 }));
    await run(r);
    expect((await r.store.log()).some((e) => e.text === kfcOff)).toBe(false);
  });

  it("does not say it when MV has no access and only keyforge.cards is connected", async () => {
    const r = await rigKfc();
    await r.store.removeAccount("mv", "u1");
    r.noAccess.add("mv");
    await run(r);
    expect(await end(r)).not.toContain("already synced");
    expect((await r.store.log()).some((e) => e.level === "warn")).toBe(true);
  });

  it("warns when MV has access but no account and no sign-in", async () => {
    const r = await rigKfc();
    await r.store.removeAccount("mv", "u1");
    await run(r);
    expect(await end(r)).not.toContain("already synced");
    const text = (await r.store.log()).map((e) => e.text).join("\n");
    expect(text).toContain("No Master Vault account");
  });

  it("calls a keyforge.cards resync a resync, not a first sync", async () => {
    const r = await rigKfc();
    await run(r);
    await r.store.clearLog();
    expect(r.engine.start("button", "kfc:k1")).toBe(true);
    await r.engine.wait();
    expect(await end(r)).toMatch(/; resync: sent 3 decks to keyforge.cards$/);
  });

  it("warns once a run when a connected keyforge.cards account is off", async () => {
    const r = await rigKfc((s) => (s.targets.kfc = false));
    await run(r);
    const lines = (await r.store.log()).filter((e) => e.text === kfcOff);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe("warn");
    expect(r.net.count("POST", mine)).toBe(0);
    expect(await end(r)).not.toContain("already synced");
  });
});

describe("targets", () => {
  const base = async (
    r: ReturnType<typeof rig>,
    f: (s: Settings) => void,
    ids = ["a", "b", "c"],
  ) => {
    await withSettings(r, f);
    await r.store.putAccount(account({ site: "mv", id: "u1" }));
    mvDecks(r.net, "u1", () => ids);
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
  };

  it("imports the new decks to DoK, retries the rate limit and keeps known errors", async () => {
    const r = rig();
    await base(r, (s) => (s.targets.dok = true));
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    r.net.on("GET", "https://decksofkeyforge.com/api/users/secured/your-user", () => ({
      json: { username: "amy" },
    }));
    r.net.on("POST", "https://decksofkeyforge.com/api/decks/filter", () => ({
      json: { decks: [{ keyforgeId: "a", id: 11 }] },
    }));
    let limited = false;
    r.net.on("POST", /\/api\/decks\/b\/import-and-add/, () => {
      if (!limited) {
        limited = true;
        return {
          status: 417,
          json: {
            message: "DoK limits requests to Master Vault. Please be patient and try again.",
          },
        };
      }
      return { json: {} };
    });
    r.net.on("POST", /\/api\/decks\/c\/import-and-add/, () => ({
      status: 417,
      json: { message: "No deck found with Master Vault Deck Id: c" },
    }));
    await run(r);
    expect(await r.store.done("dok", "amy")).toEqual({ a: "ok", b: "ok", c: "not found" });
    expect(r.net.count("POST", /import-and-add/)).toBe(3);
  });

  it("removes a gone deck from DoK only with the remove setting", async () => {
    for (const remove of [false, true]) {
      const r = rig();
      await base(r, (s) => {
        s.targets.dok = true;
        s.remove.dok = remove;
      });
      await r.store.addGone("u1", ["z"]);
      await r.store.putAccount(account({ site: "dok", id: "amy" }));
      r.net.on("GET", "https://decksofkeyforge.com/api/users/secured/your-user", () => ({
        json: { username: "amy" },
      }));
      r.net.on("POST", "https://decksofkeyforge.com/api/decks/filter", () => ({
        json: { decks: ["a", "b", "c", "z"].map((k, i) => ({ keyforgeId: k, id: i + 1 })) },
      }));
      r.net.on("POST", "https://decksofkeyforge.com/api/userdeck/secured/4/unowned", () => ({
        json: {},
      }));
      await run(r);
      expect(r.net.count("POST", /unowned/)).toBe(remove ? 1 : 0);
      expect((await r.store.done("dok", "amy"))["z"]).toBe(remove ? undefined : "ok");
    }
  });

  it("imports to TCO with the pace and resets the backoff", async () => {
    const r = rig();
    const b = "0a1b2c3d-0000-4000-8000-000000000001";
    await base(r, (s) => (s.targets.tco = true), ["a", b, "c"]);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    r.net.on("POST", "https://thecrucible.online/api/account/token", (c) => {
      expect(c.body).toEqual({ token: "refresh" });
      return { json: { token: "acc", user: { id: "t1", username: "amy" } } };
    });
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, () => ({
      json: { decks: [{ uuid: "a", id: 5 }] },
    }));
    let first = true;
    r.net.on("POST", "https://thecrucible.online/api/decks/", (c) => {
      const id = (c.body as { uuid: string }).uuid;
      if (id === b && first) {
        first = false;
        return {
          json: { success: false, message: "Invalid response from Api. Please try again later." },
        };
      }
      return { json: { success: true, deck: { id: 9 } } };
    });
    await run(r);
    expect(await r.store.done("tco", "t1")).toEqual({ a: "ok", c: "ok" });
    expect(await r.store.meta("tco.backoff.t1")).toBe(1);
    await run(r);
    expect((await r.store.done("tco", "t1"))[b]).toBe("ok");
  });

  it("reads every page of the TCO library", async () => {
    const r = rig();
    const ids = deckIds(60);
    await base(r, (s) => (s.targets.tco = true), ids);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    r.net.on("POST", "https://thecrucible.online/api/account/token", () => ({
      json: { success: true, token: "acc", user: { id: "t1", username: "amy" } },
    }));
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, (c) => {
      const u = new URL(c.url);
      expect(u.searchParams.get("pageSize")).toBe("50");
      const page = Number(u.searchParams.get("page"));
      return {
        json: {
          numDecks: ids.length,
          decks: ids.slice((page - 1) * 50, page * 50).map((uuid, i) => ({ uuid, id: i })),
        },
      };
    });
    await run(r);
    expect(r.net.count("GET", /thecrucible.online\/api\/decks\?/)).toBe(2);
    expect(r.net.count("POST", "https://thecrucible.online/api/decks/")).toBe(0);
    expect(Object.keys(await r.store.done("tco", "t1"))).toHaveLength(60);
  });

  it("reads every page of the TCO library when TCO sends the count as a string", async () => {
    const r = rig();
    const ids = deckIds(120);
    await base(r, (s) => (s.targets.tco = true), ids);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    r.net.on("POST", "https://thecrucible.online/api/account/token", () => ({
      json: { success: true, token: "acc", user: { id: "t1", username: "amy" } },
    }));
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, (c) => {
      const page = Number(new URL(c.url).searchParams.get("page"));
      return {
        json: {
          success: true,
          numDecks: String(ids.length + 7),
          decks: ids.slice((page - 1) * 50, page * 50).map((uuid, i) => ({ uuid, id: i })),
        },
      };
    });
    await run(r);
    // The count is 7 more than the decks, so a second pass reads by name.
    expect(r.net.count("GET", /thecrucible.online\/api\/decks\?/)).toBe(6);
    expect(r.net.count("POST", "https://thecrucible.online/api/decks/")).toBe(0);
    expect(Object.keys(await r.store.done("tco", "t1"))).toHaveLength(120);
  });

  it("reads the TCO library by name when a deck moves between two pages", async () => {
    const r = rig();
    const ids = deckIds(100);
    await base(r, (s) => (s.targets.tco = true), ids);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    r.net.on("POST", "https://thecrucible.online/api/account/token", () => ({
      json: { success: true, token: "acc", user: { id: "t1", username: "amy" } },
    }));
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, (c) => {
      const q = new URL(c.url).searchParams;
      expect(q.get("sortDir")).toBe("asc");
      expect(q.get("filter")).toBe("[]");
      const page = Number(q.get("page"));
      // By last change, page 2 repeats the last deck of page 1, so one deck
      // is never on a page.
      const start = q.get("sort") === "name" ? (page - 1) * 50 : (page - 1) * 49;
      return {
        json: {
          numDecks: String(ids.length),
          decks: ids.slice(start, start + 50).map((uuid, i) => ({ uuid, id: i })),
        },
      };
    });
    await run(r);
    expect(r.net.count("GET", /sort=lastUpdated/)).toBe(2);
    expect(r.net.count("GET", /sort=name/)).toBe(2);
    expect(r.net.count("POST", "https://thecrucible.online/api/decks/")).toBe(0);
    expect(Object.keys(await r.store.done("tco", "t1"))).toHaveLength(100);
    const text = (await r.store.log()).map((e) => e.text).join("\n");
    expect(text).toContain("the library has 100 decks (TCO counts 100)");
  });

  it("gets a new TCO access token when TCO refuses the old one", async () => {
    const r = rig();
    await base(r, (s) => (s.targets.tco = true), ["a", "b"]);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    let n = 0;
    r.net.on("POST", "https://thecrucible.online/api/account/token", () => ({
      json: { success: true, token: `acc${++n}`, user: { id: "t1", username: "amy" } },
    }));
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, () => ({ json: { decks: [] } }));
    r.net.on("POST", "https://thecrucible.online/api/decks/", (c) =>
      c.auth === "Bearer acc1"
        ? { status: 401, json: { message: "Unauthorized" } }
        : { json: { success: true, deck: { id: 9 } } },
    );
    await run(r);
    expect(n).toBe(2);
    expect(await r.store.done("tco", "t1")).toEqual({ a: "ok", b: "ok" });
    const [got] = await r.store.accounts("tco");
    expect(got?.signedOut).toBe(false);
  });

  it("skips a target account that is turned off", async () => {
    const r = rig();
    await base(
      r,
      (s) => {
        s.targets.tco = true;
        s.off = ["tco:t2"];
      },
      ["a"],
    );
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"r1"' }));
    await r.store.putAccount(account({ site: "tco", id: "t2", token: '"r2"' }));
    const asked: unknown[] = [];
    r.net.on("POST", "https://thecrucible.online/api/account/token", (c) => {
      asked.push((c.body as { token: unknown }).token);
      return { json: { token: "acc", user: { id: "t1", username: "amy" } } };
    });
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, () => ({ json: { decks: [] } }));
    r.net.on("POST", "https://thecrucible.online/api/decks/", () => ({
      json: { success: true, deck: { id: 9 } },
    }));
    await run(r);
    expect(asked).toEqual(["r1"]);
    expect(await r.store.done("tco", "t2")).toEqual({});
  });

  it("reads the TCO library again after the older reads", async () => {
    const r = rig();
    await base(r, (s) => (s.targets.tco = true), ["a"]);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    await r.store.setMeta("library.tco.v3.t1", 999_999_999);
    r.net.on("POST", "https://thecrucible.online/api/account/token", () => ({
      json: { token: "acc", user: { id: "t1", username: "amy" } },
    }));
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, () => ({
      json: { numDecks: 1, decks: [{ uuid: "a", id: 5 }] },
    }));
    await run(r);
    expect(r.net.count("GET", /thecrucible.online\/api\/decks\?/)).toBe(1);
    expect(await r.store.done("tco", "t1")).toEqual({ a: "ok" });
  });

  it("resyncs one account: its library again, and no other account", async () => {
    const r = rig();
    const ids = ["a", "b", "c"];
    await base(r, (s) => (s.targets.tco = true), ids);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    r.net.on("POST", "https://thecrucible.online/api/account/token", () => ({
      json: { success: true, token: "acc", user: { id: "t1", username: "amy" } },
    }));
    let library = [{ uuid: "a", id: 1 }];
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, () => ({
      json: { numDecks: library.length, decks: library },
    }));
    r.net.on("POST", "https://thecrucible.online/api/decks/", () => ({ json: { success: true } }));
    await run(r);
    // TCO got a deck elsewhere, which a normal sync does not read for a week.
    library = [
      { uuid: "a", id: 1 },
      { uuid: "z", id: 2 },
    ];
    r.net.calls = [];
    await run(r);
    expect(r.net.count("GET", /thecrucible.online\/api\/decks\?/)).toBe(0);
    r.net.calls = [];
    expect(r.engine.start("button", "tco:t1")).toBe(true);
    await r.engine.wait();
    expect(r.net.count("GET", /thecrucible.online\/api\/decks\?/)).toBe(1);
    expect(r.net.count("GET", /\/decks\/\?page=/)).toBe(0);
    expect(await r.store.done("tco", "t1")).toHaveProperty("z", "ok");
    expect((await r.store.status()).account).toBe("");
  });

  it("resyncs a Master Vault account by reading all its pages", async () => {
    const r = rig();
    const ids = ["a", "b", "c"];
    await base(r, () => {}, ids);
    await run(r);
    // A deck left without a transfer, so a normal sync keeps it.
    ids.splice(2);
    await run(r);
    expect(await r.store.mvDecks("u1")).toContain("c");
    expect(r.engine.start("button", "mv:u1")).toBe(true);
    await r.engine.wait();
    expect((await r.store.mvDecks("u1")).sort()).toEqual(["a", "b"]);
  });

  it("names the account that the sync works on", async () => {
    const r = rig();
    await base(r, () => {});
    await run(r);
    expect(r.statuses.map((s) => s.account)).toContain("mv:u1");
  });

  it("keeps the errors of a sync in the log without credentials", async () => {
    const r = rig();
    await withSettings(r, () => {});
    await r.store.putAccount(account({ site: "mv", id: "u1" }));
    r.net.on("GET", /\/api\/users\/v2\/u1\/decks\//, () => ({ status: 500, json: {} }));
    await run(r);
    const log = (await r.store.log()).filter((e) => e.error === true);
    expect(log).toHaveLength(1);
    expect(log[0]?.text).toContain("HTTP 500");
    expect(log[0]?.text).not.toMatch(/page=|tok-u1/);
    expect(log[0]).toMatchObject({
      level: "error",
      site: "mv",
      kind: "http",
      status: 500,
      route: "www.keyforgegame.com/api/users/v2/u1/decks/",
    });
    expect(log[0]?.run).toBeGreaterThan(0);
    const end = (await r.store.log()).find((e) => e.step === "end");
    expect(end?.text).toMatch(/^sync end in \d+ s; 1 errors$/);
    expect(end?.level).toBe("error");
    expect(r.reports).toEqual([]);
    await r.store.clearLog();
    expect(await r.store.log()).toEqual([]);
  });

  it("logs what a TCO sync does, with the answer of an unknown import", async () => {
    const r = rig();
    await base(r, (s) => (s.targets.tco = true), ["a"]);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    r.net.on("POST", "https://thecrucible.online/api/account/token", () => ({
      json: { success: true, token: "acc", user: { id: "t1", username: "amy" } },
    }));
    r.net.on("GET", /thecrucible.online\/api\/decks\?/, () => ({
      json: { numDecks: 0, decks: [] },
    }));
    r.net.on("POST", "https://thecrucible.online/api/decks/", () => ({
      json: { success: false, message: "Something new" },
    }));
    await run(r);
    const text = (await r.store.log()).map((e) => e.text).join("\n");
    expect(text).toContain("The Crucible Online t1: the library has 0 decks");
    expect(text).toContain("The Crucible Online t1: 1 decks wanted, 1 to import");
    expect(text).toContain("The Crucible Online t1: 1/1 a: unknown (Something new)");
    const line = (await r.store.log()).find((e) => e.deck === "a");
    expect(line).toMatchObject({ site: "tco", step: "import", level: "warn", kind: "import" });
    expect(text).not.toContain("acc");
  });

  it("signs out a TCO account whose refresh token ended", async () => {
    const r = rig();
    await base(r, (s) => (s.targets.tco = true), ["a"]);
    await r.store.putAccount(account({ site: "tco", id: "t1", token: '"refresh"' }));
    r.net.on("POST", "https://thecrucible.online/api/account/token", () => ({
      json: { success: false, message: "Invalid refresh token" },
    }));
    await run(r);
    const [got] = await r.store.accounts("tco");
    expect(got?.signedOut).toBe(true);
    expect(r.net.count("POST", "https://thecrucible.online/api/decks/")).toBe(0);
  });

  it("follows the mapping of Master Vault accounts to a target account", async () => {
    const r = rig();
    await base(r, (s) => {
      s.targets.kfc = true;
      s.mapping["kfc:k1"] = ["u2"];
    });
    await r.store.putAccount(account({ site: "mv", id: "u2" }));
    mvDecks(r.net, "u2", () => ["x"]);
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ json: {} }));
    await run(r);
    expect(await r.store.done("kfc", "k1")).toEqual({ x: "ok" });
  });
});

describe("settings on keyforge.cards", () => {
  const kfc = async (r: ReturnType<typeof rig>, remote: Settings | null) => {
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: remote },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
  };

  it("takes the newer settings from the account", async () => {
    const r = rig();
    const local = defaults();
    local.updatedAt = 10;
    await r.store.setSettings(local);
    const remote = defaults();
    remote.auto = true;
    remote.updatedAt = 20;
    await kfc(r, remote);
    await r.engine.settingsSync();
    expect((await r.store.settings()).auto).toBe(true);
    expect(r.net.count("PUT", /settings/)).toBe(0);
  });

  it("sends the newer local settings", async () => {
    const r = rig();
    const local = defaults();
    local.updatedAt = 30;
    await r.store.setSettings(local);
    const remote = defaults();
    remote.updatedAt = 20;
    await kfc(r, remote);
    await r.engine.settingsSync();
    expect(r.net.count("PUT", /settings/)).toBe(1);
  });
});

describe("reports", () => {
  it("reports the errors of a sync when the person turned reports on", async () => {
    const r = rig();
    await withSettings(r, (s) => (s.reports = true));
    await r.store.putAccount(account({ site: "mv", id: "u1" }));
    r.net.on("GET", /\/api\/users\/v2\/u1\/decks\//, () => ({ status: 500, json: {} }));
    await run(r);
    expect(r.reports).toHaveLength(1);
    expect(r.reports[0]?.[0]).toMatchObject({ site: "mv", kind: "http", status: 500 });
  });
});

describe("notes", () => {
  it("merges DoK and keyforge.cards notes and tags", async () => {
    const r = rig();
    await withSettings(r, (s) => {
      s.notes.sync = true;
      s.notes.tags = true;
      s.notes.winner = "kfc";
    });
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    await r.store.addSiteIds("dok", "amy", { a: "1", b: "2", c: "3" });
    await r.store.setMeta("notes.amy.k1", { a: { note: "old", tags: ["x"] } });
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("GET", "https://decksofkeyforge.com/api/userdeck/secured/notes", () => ({
      json: [
        { deckId: 1, notes: "new on dok" },
        { deckId: 2, notes: "dok b" },
      ],
    }));
    r.net.on("GET", "https://decksofkeyforge.com/api/tags/secured/my-tags", () => ({
      json: [{ id: 7, name: "X", archived: false }],
    }));
    r.net.on("GET", "https://decksofkeyforge.com/api/tags/secured/my-deck-tags", () => ({
      json: [],
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/notes", () => ({
      json: {
        decks: [
          { id: "a", note: "old", tags: ["x", "y"] },
          { id: "c", note: "kfc c", tags: [] },
        ],
      },
    }));
    r.net.on("POST", /decksofkeyforge.com\/api\/userdeck\/secured\/\d+\/notes/, () => ({
      json: {},
    }));
    r.net.on("POST", "https://decksofkeyforge.com/api/tags/secured", () => ({ json: { id: 8 } }));
    r.net.on("POST", /\/api\/tags\/secured\/tag\//, () => ({ json: {} }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/notes", () => ({ json: {} }));
    await run(r);
    const pushed = r.net.calls.find(
      (c) => c.url.endsWith("/api/amasser/notes") && c.method === "POST",
    );
    // a: DoK changed the note, DoK removed tag x, kfc added y.
    // b: only DoK has it. c: only kfc has it.
    expect(pushed?.body).toEqual({
      decks: [
        { id: "a", note: "new on dok", tags: ["y"] },
        { id: "b", note: "dok b", tags: [] },
      ],
    });
    const dokNotes = r.net.calls.filter((c) => /userdeck\/secured\/\d+\/notes/.test(c.url));
    expect(dokNotes.map((c) => [c.url.split("/").at(-2), c.body])).toEqual([
      ["3", { notes: "kfc c" }],
    ]);
    expect(r.net.count("POST", "https://decksofkeyforge.com/api/tags/secured")).toBe(1);
  });

  it("records that DoK refused notes and tags and keeps the account signed in", async () => {
    const r = rig();
    await withSettings(r, (s) => {
      s.notes.sync = true;
      s.notes.tags = true;
    });
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    await r.store.addSiteIds("dok", "amy", { a: "1" });
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("GET", "https://decksofkeyforge.com/api/users/secured/your-user", () => ({
      json: { id: "amy", username: "amy" },
    }));
    r.net.on("GET", "https://decksofkeyforge.com/api/userdeck/secured/notes", () => ({
      status: 403,
      json: {},
    }));
    r.net.on("GET", "https://decksofkeyforge.com/api/tags/secured/my-tags", () => ({
      status: 403,
      json: {},
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/notes", () => ({
      json: { decks: [] },
    }));
    await run(r);
    expect(await r.store.meta("dok.features")).toMatchObject({ notes: false, tags: false });
    expect((await r.store.accounts("dok"))[0]?.signedOut).toBe(false);
    const lines = (await r.store.log()).map((l) => l.text);
    expect(lines.some((t) => t.startsWith("Notes: Decks of KeyForge refused"))).toBe(true);
    expect(lines.some((t) => t.startsWith("Tags: Decks of KeyForge refused"))).toBe(true);
  });

  it("signs the DoK account out when tags answer 401 and the token is dead", async () => {
    const r = rig();
    await withSettings(r, (s) => {
      s.notes.tags = true;
    });
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    await r.store.addSiteIds("dok", "amy", { a: "1" });
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("GET", "https://decksofkeyforge.com/api/users/secured/your-user", () => ({
      status: 401,
      json: {},
    }));
    r.net.on("GET", "https://decksofkeyforge.com/api/tags/secured/my-tags", () => ({
      status: 401,
      json: {},
    }));
    await run(r);
    expect((await r.store.accounts("dok"))[0]?.signedOut).toBe(true);
    expect(await r.store.meta("dok.features")).toBeUndefined();
  });

  it("reads the DoK notes once in each notes period for a scan", async () => {
    const r = rig();
    await withSettings(r, (s) => {
      s.notes.sync = true;
    });
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    await r.store.addSiteIds("dok", "amy", { a: "1" });
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("GET", "https://decksofkeyforge.com/api/userdeck/secured/notes", () => ({
      json: [],
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/notes", () => ({
      json: { decks: [] },
    }));
    const reads = () =>
      r.net.count("GET", "https://decksofkeyforge.com/api/userdeck/secured/notes");
    for (const reason of ["scan", "scan", "alarm"] as const) {
      expect(r.engine.start(reason)).toBe(true);
      await r.engine.wait();
    }
    expect(reads()).toBe(1);
    await run(r);
    expect(reads()).toBe(2);
  });

  it("skips DoK without its access and warns once", async () => {
    const r = rig();
    r.noAccess.add("dok");
    await withSettings(r, (s) => {
      s.notes.sync = true;
      s.targets.dok = true;
    });
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    await run(r);
    expect(r.net.calls.filter((c) => c.url.includes("decksofkeyforge.com"))).toEqual([]);
    const warns = (await r.store.log()).filter((e) => e.text.startsWith("No access to"));
    expect(warns.map((e) => e.text)).toEqual([
      "No access to Decks of KeyForge: allow it on the Amasser page.",
    ]);
  });

  it("keeps both notes when both sites changed one and there is no winner", async () => {
    const r = rig();
    await withSettings(r, (s) => {
      s.notes.sync = true;
      s.notes.winner = "none";
    });
    await r.store.putAccount(account({ site: "dok", id: "amy" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1" }));
    await r.store.addSiteIds("dok", "amy", { a: "1" });
    await r.store.setMeta("notes.amy.k1", { a: { note: "old", tags: [] } });
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", user: { id: "k1" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("GET", "https://decksofkeyforge.com/api/userdeck/secured/notes", () => ({
      json: [{ deckId: 1, notes: "dok edit" }],
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/notes", () => ({
      json: { decks: [{ id: "a", note: "kfc edit", tags: [] }] },
    }));
    await run(r);
    expect(r.net.count("POST", /userdeck\/secured\/\d+\/notes/)).toBe(0);
    expect(r.net.count("POST", "https://decks.keyforge.cards/api/amasser/notes")).toBe(0);
    expect(
      (await r.store.meta<Record<string, { note: string }>>("notes.amy.k1"))?.["a"]?.note,
    ).toBe("old");
  });
});

describe("accolade hints", () => {
  it("sends the accolade counts that rose to keyforge.cards", async () => {
    const r = rig();
    await withSettings(r, (s) => (s.targets.kfc = true));
    await r.store.putAccount(account({ site: "mv", id: "u1" }));
    await r.store.putAccount(account({ site: "kfc", id: "k1", token: "refresh" }));
    let counts: Record<string, number> = { a: 1 };
    mvDecks(
      r.net,
      "u1",
      () => ["a", "b", "c"],
      () => counts,
    );
    r.net.on("GET", /\/api\/decks\/transfers/, () => ({ json: { data: [] } }));
    r.net.on("POST", "https://login.keyforge.cards/api/extension/access", () => ({
      json: { token: "acc", expiresIn: 900, user: { id: "k1", name: "Amy" } },
    }));
    r.net.on("GET", "https://decks.keyforge.cards/api/amasser/settings", () => ({
      json: { settings: null },
    }));
    r.net.on("PUT", "https://decks.keyforge.cards/api/amasser/settings", () => ({ json: {} }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/mine", () => ({ json: {} }));
    r.net.on("POST", "https://decks.keyforge.cards/api/amasser/accolades", () => ({
      json: { queued: 1 },
    }));
    const hints = () =>
      r.net.calls.filter((c) => c.url.endsWith("/api/amasser/accolades")).map((c) => c.body);

    await run(r);
    expect(hints()).toEqual([{ decks: [{ id: "a", accolades: 1 }] }]);

    // The same count is not sent again.
    r.net.calls = [];
    await run(r);
    expect(hints()).toEqual([]);

    // A sync reads the first page even without new decks, so it sees the rise.
    counts = { a: 2, c: 1 };
    r.net.calls = [];
    await run(r);
    expect(hints()).toEqual([
      {
        decks: [
          { id: "a", accolades: 2 },
          { id: "c", accolades: 1 },
        ],
      },
    ]);
    const line = (await r.store.log()).find((l) => l.step === "accolades");
    expect(line?.text).toContain("refreshes queued");
  });
});
