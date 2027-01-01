import { describe, expect, it } from "vite-plus/test";

import { AuthError } from "../src/http.ts";
import { freshMs, scanAccountReader } from "../src/scan/account.ts";

const make = () => {
  const w = {
    access: true,
    token: "t-ada" as string | null,
    who: (t: string): Promise<{ id: string; username: string }> =>
      Promise.resolve(t === "t-bob" ? { id: "2", username: "bob" } : { id: "1", username: "ada" }),
    calls: 0,
    t: 1000,
  };
  const read = scanAccountReader({
    access: () => Promise.resolve(w.access),
    token: () => Promise.resolve(w.token),
    whoami: (token) => {
      w.calls++;
      return w.who(token);
    },
    now: () => w.t,
  });
  return { w, read };
};

const authErr = () => new AuthError(401, "https://www.keyforgegame.com/api/users/self/", null);

describe("the account behind the cookie", () => {
  it("is ok with the id and the name, and asks MV once while it is fresh", async () => {
    const { w, read } = make();
    expect(await read.get()).toMatchObject({
      scanAccount: { id: "1", name: "ada" },
      scanAccountState: "ok",
    });
    await read.get();
    w.t += freshMs - 1;
    await read.get();
    expect(w.calls).toBe(1);
    w.t += 2;
    await read.get();
    expect(w.calls).toBe(2);
  });

  it("is no-access without the host access, and asks nothing", async () => {
    const { w, read } = make();
    w.access = false;
    expect(await read.get()).toMatchObject({ scanAccount: null, scanAccountState: "no-access" });
    expect(w.calls).toBe(0);
  });

  it("is signed-out without a cookie, and when MV says 401", async () => {
    const { w, read } = make();
    w.token = null;
    expect(await read.get()).toMatchObject({ scanAccount: null, scanAccountState: "signed-out" });
    w.token = "t-old";
    w.who = () => Promise.reject(authErr());
    expect(await read.get()).toMatchObject({ scanAccount: null, scanAccountState: "signed-out" });
  });

  it("is unknown on a network error or an odd answer, and tries again after 5 s", async () => {
    const { w, read } = make();
    w.who = () => Promise.reject(new Error("offline"));
    expect(await read.get()).toMatchObject({ scanAccount: null, scanAccountState: "unknown" });
    await read.get();
    expect(w.calls).toBe(1);
    w.t += 5_001;
    w.who = () => Promise.resolve({ id: "1", username: "ada" });
    expect((await read.get()).scanAccountState).toBe("ok");
    const odd = make();
    odd.w.who = () => Promise.resolve({ id: "", username: "x" });
    expect((await odd.read.get()).scanAccountState).toBe("unknown");
  });

  it("follows the cookie when the person switches to another account", async () => {
    const { w, read } = make();
    expect((await read.get()).scanAccount?.name).toBe("ada");
    // Within the fresh time: the new token is seen at once.
    w.token = "t-bob";
    expect(await read.get()).toMatchObject({
      scanAccount: { id: "2", name: "bob" },
      scanAccountState: "ok",
    });
    expect(w.calls).toBe(2);
    // Signed out again.
    w.token = null;
    expect((await read.get()).scanAccountState).toBe("signed-out");
  });

  it("refresh asks MV again, and clear after a 401 forgets the answer", async () => {
    const { w, read } = make();
    await read.get();
    await read.refresh();
    expect(w.calls).toBe(2);
    read.clear();
    w.who = () => Promise.reject(authErr());
    expect((await read.get()).scanAccountState).toBe("signed-out");
    expect(w.calls).toBe(3);
  });

  it("shares one call between polls that come together", async () => {
    const { w, read } = make();
    await Promise.all([read.get(), read.get(), read.get()]);
    expect(w.calls).toBe(1);
  });

  it("peeks with no call, and holds no token", async () => {
    const { w, read } = make();
    expect(read.peek().scanAccountState).toBe("unknown");
    await read.get();
    expect(read.peek().scanAccount?.name).toBe("ada");
    expect(w.calls).toBe(1);
    expect(JSON.stringify(read.peek())).not.toContain("t-ada");
  });

  it("cleans the name to 64 characters with no control characters, and drops an odd id", async () => {
    const { w, read } = make();
    w.who = () => Promise.resolve({ id: "7", username: `a\u202eb\n${"n".repeat(100)}` });
    const n = (await read.get()).scanAccount?.name ?? "";
    expect(n.length).toBeLessThanOrEqual(64);
    expect(n).toMatch(/^a b n+$/);
    const bad = make();
    bad.w.who = () => Promise.resolve({ id: "x y", username: "n" });
    expect((await bad.read.get()).scanAccountState).toBe("unknown");
  });
});

describe("refresh and the age of an answer", () => {
  it("joins a refresh that is on its way: two refreshes make one MV call", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const read = scanAccountReader({
      access: () => Promise.resolve(true),
      token: () => Promise.resolve("t"),
      whoami: async () => {
        calls++;
        await gate;
        return { id: "1", username: "ada" };
      },
      now: () => 1000,
    });
    const a = read.refresh();
    const b = read.refresh();
    await new Promise((r) => setTimeout(r, 5));
    release();
    const [x, y] = await Promise.all([a, b]);
    expect(calls).toBe(1);
    expect(x).toBe(y);
    // Once it ended, the next refresh asks again.
    await read.refresh();
    expect(calls).toBe(2);
  });

  it("stamps each answer with a time that only grows, also when the clock stands still", async () => {
    let now = 5000;
    const read = scanAccountReader({
      access: () => Promise.resolve(true),
      token: () => Promise.resolve("t"),
      whoami: () => Promise.resolve({ id: "1", username: "ada" }),
      now: () => now,
    });
    expect(read.peek().scanAccountAt).toBe(0);
    const a = await read.refresh();
    const b = await read.refresh();
    expect(a.scanAccountAt).toBe(5000);
    expect(b.scanAccountAt).toBeGreaterThan(a.scanAccountAt);
    // A clock that goes back does not make an answer older.
    now = 100;
    const c = await read.refresh();
    expect(c.scanAccountAt).toBeGreaterThan(b.scanAccountAt);
    // A cached answer keeps its time: it is not newer than it was.
    now = 100_000;
    const d1 = await read.get();
    const d2 = await read.get();
    expect(d2.scanAccountAt).toBe(d1.scanAccountAt);
    expect(read.peek().scanAccountAt).toBe(d2.scanAccountAt);
  });
});
