import { describe, expect, it } from "vite-plus/test";

import { scanAccountReader } from "../src/scan/account.ts";

const acc = (id: string, token: string, signedOut = false) => ({
  id,
  username: `user-${id}`,
  token,
  signedOut,
});

const make = (o: {
  token: string | null;
  accounts?: ReturnType<typeof acc>[];
  who?: () => Promise<{ id: string; username: string }>;
}) => {
  let calls = 0;
  const read = scanAccountReader({
    token: () => Promise.resolve(o.token),
    accounts: () => Promise.resolve(o.accounts ?? []),
    whoami: () => {
      calls++;
      return (o.who ?? (() => Promise.reject(new Error("no"))))();
    },
  });
  return { read, calls: () => calls };
};

describe("the account that a scan registers to", () => {
  it("is null without a token", async () => {
    expect(await make({ token: null, accounts: [acc("1", "t")] }).read()).toBeNull();
  });

  it("is the stored account of the token among several, with no MV call", async () => {
    const m = make({ token: "t2", accounts: [acc("1", "t1"), acc("2", "t2"), acc("3", "t3")] });
    expect(await m.read()).toEqual({ id: "2", name: "user-2" });
    expect(m.calls()).toBe(0);
  });

  it("asks MV once for a token that no account has, and caches it", async () => {
    const m = make({
      token: "new",
      accounts: [acc("1", "t1")],
      who: () => Promise.resolve({ id: "9", username: "Nine" }),
    });
    expect(await m.read()).toEqual({ id: "9", name: "Nine" });
    await m.read();
    expect(m.calls()).toBe(1);
  });

  it("is null when MV fails, and asks again next time; a signed-out account does not count", async () => {
    const m = make({ token: "t1", accounts: [acc("1", "t1", true)] });
    expect(await m.read()).toBeNull();
    await m.read();
    expect(m.calls()).toBe(2);
  });

  it("holds no token and drops an odd id or name", async () => {
    const good = await make({ token: "secret", accounts: [acc("1", "secret")] }).read();
    expect(JSON.stringify(good)).not.toContain("secret");
    const bad = make({
      token: "t",
      who: () => Promise.resolve({ id: "x".repeat(65), username: "n" }),
    });
    expect(await bad.read()).toBeNull();
    const longName = make({
      token: "t",
      who: () => Promise.resolve({ id: "1", username: "n".repeat(121) }),
    });
    expect(await longName.read()).toBeNull();
  });
});
