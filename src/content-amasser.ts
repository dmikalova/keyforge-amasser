/**
 * The bridge between the settings page on amasser.keyforge.cards and the
 * extension. It marks the page so that the page knows the extension is
 * there, and passes the requests of the page to the service worker. The
 * service worker accepts from this origin only the settings requests, and
 * its answers have no tokens.
 *
 * To connect a keyforge.cards account, the bridge itself gets a new
 * extension token from login.keyforge.cards with the session cookie, and
 * gives it to the service worker. The page never sees the token.
 */

import { capabilities } from "./capabilities.ts";
import { loginBase } from "./sites/kfc.ts";

const version = chrome.runtime.getManifest().version;
document.documentElement.dataset["amasser"] = version;
document.documentElement.dataset["amasserCapabilities"] = capabilities.join(" ");

interface PageMessage {
  source: "amasser-page";
  id: string;
  request: unknown;
}

const isPageMessage = (v: unknown): v is PageMessage => {
  const o = v as Partial<PageMessage> | null;
  return (
    o !== null && typeof o === "object" && o.source === "amasser-page" && typeof o.id === "string"
  );
};

const isConnect = (r: unknown): boolean =>
  r !== null && typeof r === "object" && (r as { type?: unknown }).type === "CONNECT_KFC";

const newToken = (): Promise<Response> =>
  fetch(`${loginBase}/api/extension/token`, { method: "POST", credentials: "include" });

/** Connect gets a new extension token and connects its account. */
const connect = async (): Promise<unknown> => {
  let r = await newToken();
  if (r.status === 401) {
    // The session cookie lives 15 minutes: renew it once with the refresh cookie.
    const body = (await r.json().catch(() => ({}))) as { error?: unknown };
    if (body.error !== "expired") {
      return { error: "signed_out" };
    }
    const renew = await fetch(`${loginBase}/refresh`, { method: "POST", credentials: "include" });
    if (!renew.ok) {
      return { error: "signed_out" };
    }
    r = await newToken();
  }
  if (r.status === 401) {
    return { error: "signed_out" };
  }
  if (!r.ok) {
    return { error: `keyforge.cards: HTTP ${r.status}` };
  }
  const { token } = (await r.json()) as { token?: unknown };
  if (typeof token !== "string" || token === "") {
    return { error: "keyforge.cards: no token" };
  }
  return chrome.runtime.sendMessage({ type: "CONNECT_KFC", token });
};

window.addEventListener("message", (e: MessageEvent<unknown>) => {
  if (e.source !== window || e.origin !== location.origin || !isPageMessage(e.data)) {
    return;
  }
  const { id, request } = e.data;
  // After an update of the extension, this old script has no extension: the
  // call throws "Extension context invalidated".
  const answer = (async () =>
    isConnect(request) ? connect() : chrome.runtime.sendMessage(request))();
  answer.then(
    (result: unknown) => window.postMessage({ source: "amasser-ext", id, result }, location.origin),
    (err: unknown) => {
      const text = String(err);
      const error = text.includes("context invalidated")
        ? "Amasser was updated. Reload this page."
        : text;
      window.postMessage({ source: "amasser-ext", id, result: { error } }, location.origin);
    },
  );
});

// The queue pushes each change to the page.
chrome.runtime.onMessage.addListener((m: unknown, sender) => {
  const o = m as { type?: unknown; status?: unknown } | null;
  if (sender.id === chrome.runtime.id && o?.type === "SCAN_CHANGED") {
    window.postMessage(
      { source: "amasser-ext", type: "SCAN_CHANGED", status: o.status },
      location.origin,
    );
  }
});

window.postMessage(
  { source: "amasser-ext", type: "HELLO", version, capabilities },
  location.origin,
);
