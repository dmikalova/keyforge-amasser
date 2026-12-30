import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { chromeManifest, firefoxManifest } from "../scripts/manifest.ts";

const manifest = JSON.parse(readFileSync("manifest.json", "utf8")) as Parameters<
  typeof firefoxManifest
>[0];

describe("the manifests of the browsers", () => {
  it("gives Chrome a service worker and no background.scripts", () => {
    expect(manifest.background?.service_worker).toBe("dist/bg.js");
    expect(manifest.background).not.toHaveProperty("scripts");
    expect(chromeManifest(manifest).background).toEqual({ service_worker: "dist/bg.js" });
  });

  it("gives Firefox background.scripts and no service worker", () => {
    const ff = firefoxManifest(manifest);
    expect(ff.background).toEqual({ scripts: ["dist/bg.js"] });
    expect(ff.background).not.toHaveProperty("service_worker");
  });

  it("changes nothing else", () => {
    const { background: _a, ...rest } = firefoxManifest(manifest);
    const { background: _b, ...base } = manifest;
    expect(rest).toEqual(base);
  });
});
