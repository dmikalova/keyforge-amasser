/**
 * Build bundles each entry of the extension to one classic script in dist/,
 * because content scripts cannot load modules. With --pack it also writes
 * keyforge-amasser-<version>.zip for the Chrome Web Store and
 * keyforge-amasser-<version>-firefox.zip for Firefox Add-ons. The Firefox
 * folder (firefox/) has its own manifest: see scripts/manifest.ts.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "vite-plus";

import { firefoxManifest } from "./manifest.ts";

const entries = ["bg", "content-amasser", "content-dok", "content-mv", "content-tco", "grant"];

const pack = process.argv.includes("--pack");

// A local build carries its commit, so the Amasser page can tell when the
// checkout is behind main. A store build carries none.
const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" }).trim();
const commit = pack
  ? ""
  : `${git("rev-parse", "--short=12", "HEAD")}${git("status", "--porcelain") === "" ? "" : "-dirty"}`;

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist");

for (const name of entries) {
  await build({
    configFile: false,
    logLevel: "warn",
    define: { __AMASSER_BUILD__: JSON.stringify(commit) },
    build: {
      outDir: "dist",
      emptyOutDir: false,
      minify: false,
      sourcemap: true,
      target: "es2022",
      lib: {
        entry: `src/${name}.ts`,
        formats: ["iife"],
        name: name.replaceAll("-", "_"),
        fileName: () => `${name}.js`,
      },
    },
  });
}

for (const f of ["options.html", "grant.html"]) {
  copyFileSync(`src/${f}`, `dist/${f}`);
}

if (pack) {
  const text = readFileSync("manifest.json", "utf8");
  const manifest = JSON.parse(text) as { version: string };
  const { version } = manifest;
  const zip = `keyforge-amasser-${version}.zip`;
  rmSync(zip, { force: true });
  execFileSync("zip", ["-qr", zip, "manifest.json", "dist", "icons", "LICENSE"], {
    stdio: "inherit",
  });
  console.log(zip);

  rmSync("firefox", { recursive: true, force: true });
  mkdirSync("firefox");
  for (const f of ["dist", "icons", "LICENSE"]) {
    cpSync(f, `firefox/${f}`, { recursive: true });
  }
  writeFileSync("firefox/manifest.json", `${JSON.stringify(firefoxManifest(manifest), null, 2)}\n`);
  const fz = `keyforge-amasser-${version}-firefox.zip`;
  rmSync(fz, { force: true });
  execFileSync("zip", ["-qr", join("..", fz), "."], { cwd: "firefox", stdio: "inherit" });
  console.log(fz);
}
