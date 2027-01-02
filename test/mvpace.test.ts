import { describe, expect, it } from "vite-plus/test";

import { MvPacer } from "../src/mvpace.ts";

const clock = () => {
  let t = 1_000;
  return {
    now: () => t,
    sleep: (ms: number) => {
      t += ms;
      return Promise.resolve();
    },
    get t() {
      return t;
    },
  };
};

describe("the MV pace", () => {
  it("lets the first call go and then waits the gap before each next call", async () => {
    const c = clock();
    const p = new MvPacer(c.now, c.sleep);
    await p.turn();
    const first = c.t;
    await p.turn();
    expect(c.t - first).toBe(5_000);
    await p.turn();
    expect(c.t - first).toBe(10_000);
  });

  it("doubles the wait on a 429 up to two minutes, honours Retry-After, and resets on a good call", () => {
    const p = new MvPacer(
      () => 0,
      () => Promise.resolve(),
    );
    p.slow(null);
    expect(p.wait).toBe(10_000);
    p.slow(30_000);
    expect(p.wait).toBe(30_000);
    for (let i = 0; i < 10; i++) {
      p.slow(null);
    }
    expect(p.wait).toBe(120_000);
    p.fast();
    expect(p.wait).toBe(5_000);
  });

  it("gives each of two callers at the same time its own gap", async () => {
    const c = clock();
    const p = new MvPacer(c.now, c.sleep);
    await p.turn();
    const start = c.t;
    const stamps: number[] = [];
    await Promise.all([
      p.turn().then(() => stamps.push(c.t)),
      p.turn().then(() => stamps.push(c.t)),
    ]);
    expect(stamps).toEqual([start + 5_000, start + 10_000]);
  });

  it("stops a turn that waits when the signal aborts", async () => {
    const c = clock();
    const p = new MvPacer(c.now, c.sleep);
    await p.turn();
    const ctl = new AbortController();
    ctl.abort(new Error("stop"));
    await expect(p.turn(ctl.signal)).rejects.toThrow("stop");
  });
});
