/**
 * Access holds the optional site access of Amasser. Master Vault, Decks of
 * KeyForge and The Crucible Online are optional, so a person grants only the
 * sites that they sync. Chrome turns an extension off after an update that
 * asks for more required access; optional access never does that.
 *
 * The content scripts of an optional site run only with its access, so the
 * service worker registers them when the access is granted.
 */

import type { Site } from "./types.ts";

export { siteNames } from "./types.ts";

/** OptionalSite is a site that needs a grant before Amasser uses it. */
export type OptionalSite = Extract<Site, "mv" | "dok" | "tco">;

export const optionalSites: readonly OptionalSite[] = ["mv", "dok", "tco"];

/** Origins are the host patterns of each site, as in optional_host_permissions. */
export const origins: Record<OptionalSite, string[]> = {
  mv: ["https://*.keyforgegame.com/*"],
  dok: ["https://decksofkeyforge.com/*", "https://*.decksofkeyforge.com/*"],
  tco: ["https://thecrucible.online/*", "https://*.thecrucible.online/*"],
};

/** Scripts are the content scripts of each site. */
export const scripts: Record<OptionalSite, chrome.scripting.RegisteredContentScript> = {
  mv: {
    id: "amasser-mv",
    js: ["dist/content-mv.js"],
    matches: ["https://*.keyforgegame.com/*"],
    runAt: "document_idle",
  },
  dok: {
    id: "amasser-dok",
    allFrames: true,
    js: ["dist/content-dok.js"],
    matches: ["https://decksofkeyforge.com/*", "https://www.decksofkeyforge.com/*"],
    runAt: "document_idle",
  },
  tco: {
    id: "amasser-tco",
    allFrames: true,
    js: ["dist/content-tco.js"],
    matches: ["https://thecrucible.online/*", "https://*.thecrucible.online/*"],
    runAt: "document_idle",
  },
};

export const isOptionalSite = (v: unknown): v is OptionalSite =>
  typeof v === "string" && (optionalSites as readonly string[]).includes(v);

/** HasAccess tells whether the person granted the access of a site. */
export const hasAccess = (site: OptionalSite): Promise<boolean> =>
  chrome.permissions.contains({ origins: origins[site] }).catch(() => false);

/** AccessAll returns the access of each optional site. */
export const accessAll = async (): Promise<Record<OptionalSite, boolean>> => {
  const out = { mv: false, dok: false, tco: false };
  for (const s of optionalSites) {
    out[s] = await hasAccess(s);
  }
  return out;
};

/**
 * SyncScripts registers the content scripts of each site with access, and
 * removes those of each site without it.
 */
export const syncScripts = async (): Promise<void> => {
  const have = new Set(
    (await chrome.scripting.getRegisteredContentScripts().catch(() => [])).map((s) => s.id),
  );
  for (const site of optionalSites) {
    const s = scripts[site];
    const ok = await hasAccess(site);
    if (ok && !have.has(s.id)) {
      await chrome.scripting.registerContentScripts([s]).catch(() => {});
    } else if (!ok && have.has(s.id)) {
      await chrome.scripting.unregisterContentScripts({ ids: [s.id] }).catch(() => {});
    }
  }
};
