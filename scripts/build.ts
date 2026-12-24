/**
 * Build bundles each entry of the extension to one classic script in dist/,
 * because content scripts cannot load modules. With --pack it also writes
 * keyforge-amasser-<version>.zip for the browser stores.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { build } from "vite-plus";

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
  const { version } = JSON.parse(readFileSync("manifest.json", "utf8")) as { version: string };
  const zip = `keyforge-amasser-${version}.zip`;
  rmSync(zip, { force: true });
  execFileSync("zip", ["-qr", zip, "manifest.json", "dist", "icons", "LICENSE"], {
    stdio: "inherit",
  });
  console.log(zip);
}
