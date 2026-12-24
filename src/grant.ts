/**
 * The site access page. The Amasser page opens it with ?site=dok, because
 * only a click in an extension page can grant optional access.
 */

import { isOptionalSite, origins, siteNames } from "./access.ts";

const site = new URLSearchParams(location.search).get("site");
const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

if (isOptionalSite(site)) {
  const name = siteNames[site];
  $("text").textContent =
    `Amasser needs access to ${name} to sync your decks with it. ` +
    `The browser asks you to confirm.`;
  $("allow").textContent = `Allow ${name}`;
  $("allow").addEventListener("click", () => {
    void chrome.permissions.request({ origins: origins[site] }).then((ok) => {
      $("done").hidden = false;
      $("done").textContent = ok
        ? `Amasser can now sync with ${name}. You can close this tab.`
        : `Amasser did not get access to ${name}.`;
      if (ok) {
        $("allow").hidden = true;
        void chrome.runtime.sendMessage({ type: "ACCESS_CHANGED" }).catch(() => {});
      }
    });
  });
} else {
  $("allow").hidden = true;
  $("text").textContent = "This page needs a site.";
}
