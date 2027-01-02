import { accessAll, hasAccess, isOptionalSite, syncScripts } from "./access.ts";
import { build } from "./build.ts";
import { chunkedSleep } from "./keepalive.ts";
import { MvPacer } from "./mvpace.ts";
import { readMvSyncStatus } from "./record.ts";
import { desktopEngine } from "./engine/scan.ts";
import { AuthError, type Fetch, HttpError, sleep } from "./http.ts";
import { scanAccountReader } from "./scan/account.ts";
import { importEngine } from "./engine/import.ts";
import { ImportQueue } from "./import/queue.ts";
import { type ScanOpts, ScanQueue } from "./scan/queue.ts";
import { normalizeScanSettings, type ScanSettings } from "./scan/settings.ts";
import { codePart, errorFields, type LogFields, route, siteOf } from "./log.ts";
import { buildReport, type ErrorReport } from "./report.ts";
import { dokBase } from "./sites/dok.ts";
import { normalize } from "./settings.ts";
import { Dok } from "./sites/dok.ts";
import { amasserBase, Kfc } from "./sites/kfc.ts";
import { Mv, mvBase } from "./sites/mv.ts";
import { Tco, tcoBase } from "./sites/tco.ts";
import { type KV, Store } from "./store.ts";
import { decksFor, dokFeaturesDefault, dokFeaturesKey, Engine, pace } from "./sync.ts";
import {
  type Account,
  type DokFeatures,
  accountKey,
  type Request,
  type Settings,
  type Site,
  siteNames,
  type State,
  type SyncReason,
  type Target,
  targets,
  view,
} from "./types.ts";

// The paths start at the extension root: the worker is dist/bg.js, and a
// relative path would resolve under dist/.
const icons = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330].map(
  (d) => `/icons/amasser-128-${d}.png`,
);
let spin: ReturnType<typeof setInterval> | null = null;

/** SpinIcon turns the toolbar icon while a sync runs. */
const spinIcon = (on: boolean): void => {
  if (on && spin === null) {
    let i = 0;
    spin = setInterval(() => {
      i = (i + 1) % icons.length;
      chrome.action.setIcon({ path: icons[i] ?? "/icons/amasser-128.png" }).catch(() => {});
    }, 500);
  } else if (!on && spin !== null) {
    clearInterval(spin);
    spin = null;
    chrome.action.setIcon({ path: "/icons/amasser-128-0.png" }).catch(() => {});
  }
};

const store = new Store(chrome.storage.local as unknown as KV);
const note = (text: string, fields: LogFields = {}): void => {
  console.debug(`KFA: ${text}`);
  void store.note(Date.now(), text, fields).catch(() => {});
};

/** RunOf returns the start time of the running sync, which tags a request line. */
let runOf = (): number => 0;

// path is the host and path of a URL, for the log: the query can hold a token.
const path = (url: string): string => {
  try {
    const u = new URL(url);
    return (
      u.host +
      u.pathname
        .split("/")
        .map((p) => (codePart.test(p) ? ":code" : p))
        .join("/")
    );
  } catch {
    return "?";
  }
};

/** F is fetch with a log line for each request: its status and its time. */
const f: Fetch = async (url, init) => {
  const method = init?.method ?? "GET";
  const t = Date.now();
  const site = siteOf(url);
  const fields: LogFields = {
    step: "http",
    method,
    route: route(url),
    run: runOf(),
    ...(site === undefined ? {} : { site }),
  };
  try {
    const r = await fetch(url, init);
    const ms = Date.now() - t;
    note(`${method} ${path(url)} status ${r.status} in ${ms} ms`, {
      ...fields,
      status: r.status,
      ms,
      level: r.ok ? "info" : "warn",
    });
    return r;
  } catch (e) {
    if (init?.signal?.aborted === true) {
      note(`${method} ${path(url)} cancelled`, { ...fields, status: 0 });
      throw e;
    }
    note(`${method} ${path(url)} failed: ${e instanceof Error ? e.message : String(e)}`, {
      ...fields,
      status: 0,
      level: "warn",
      kind: "network",
    });
    throw e;
  }
};
const kfc = new Kfc(f);
const dok = new Dok(f);
const tco = new Tco(f);

const engineMvToken = async (): Promise<string | null> => {
  try {
    return (await chrome.cookies.get({ url: mvBase, name: "auth" }))?.value ?? null;
  } catch {
    return null;
  }
};

// A wait of the queue can be long (a 429 doubles it up to 2 min). A timer does
// not keep the service worker alive, so the wait is in steps of 20 s with an
// extension API call after each step. A signal ends the wait (Cancel).
const keepAlive = chunkedSleep(() => chrome.runtime.getPlatformInfo());

// The one MV pace: the sync engine and the scan queue take their turns at it.
const mvPacer = new MvPacer(Date.now, keepAlive);

const engine = new Engine({
  store,
  mv: new Mv(f),
  dok,
  tco,
  kfc,
  mvToken: () => engineMvToken(),
  access: hasAccess,
  now: Date.now,
  sleep,
  log: note,
  report: (errors) => sendReport(errors),
  notify: (status) => {
    chrome.runtime.sendMessage({ type: "STATUS", status }).catch(() => {});
    spinIcon(status.state === "running");
  },
  pacer: mvPacer,
});
runOf = () => engine.currentRun();

// The scan queue (ADR 0001). It runs in the service worker, so that it goes on
// when the scan page is closed. The page drives it by the bridge messages.
const scanSettings = async (): Promise<ScanSettings> =>
  normalizeScanSettings(await store.meta<unknown>("scanSettings"));

const kfcToken = async (): Promise<string> => {
  const a = (await store.accounts("kfc")).find((x) => !x.signedOut);
  if (a === undefined) {
    throw new AuthError(401, `${amasserBase}/`, null);
  }
  return a.token;
};

const scanAccount = scanAccountReader({
  access: () => hasAccess("mv"),
  token: () => engineMvToken(),
  whoami: (token) => new Mv(f).whoami(token),
  now: Date.now,
});

const scanQueue = new ScanQueue({
  kv: chrome.storage.local as unknown as KV,
  mv: new Mv(f),
  kfc: {
    lookup: async (h) => kfc.deckOfHash(await kfcToken(), h),
    mine: async (ids) => kfc.mine(await kfcToken(), ids),
    copies: async (signal) => kfc.copies(await kfcToken(), signal),
    saveCopy: async (c, signal) => kfc.saveCopy(await kfcToken(), c, signal),
    deleteCopy: async (id, signal) => kfc.deleteCopy(await kfcToken(), id, signal),
    taken: async () => kfc.takenRanges(await kfcToken()),
    locationTexts: async () => kfc.locationTexts(await kfcToken()),
    locate: async (items) => kfc.locate(await kfcToken(), items),
  },
  // Without site access for Master Vault, the queue waits and says so.
  token: async () => ((await hasAccess("mv")) ? engineMvToken() : null),
  settings: scanSettings,
  mvAuthFailed: () => scanAccount.clear(),
  now: Date.now,
  sleep: keepAlive,
  pacer: mvPacer,
});
const importQueue = new ImportQueue({
  kv: chrome.storage.local as unknown as KV,
  paced: (fn) => scanQueue.paced(fn),
  deckForCode: (code) => new Mv(f).deckForCode(code),
  locate: async (items) => kfc.locate(await kfcToken(), items),
  saveCopy: async (c) => kfc.saveCopy(await kfcToken(), c),
  copies: async () => kfc.copies(await kfcToken()),
  mine: async (ids) => kfc.mine(await kfcToken(), ids),
  now: Date.now,
  sleep: keepAlive,
});
const importEngineApi = importEngine(importQueue);
void importQueue.load();
const scanEngine = desktopEngine(
  scanQueue,
  {
    get: scanSettings,
    set: (s) => store.setMeta("scanSettings", s),
  },
  scanAccount,
);
// The pages of amasser.keyforge.cards get each change of the queue.
scanEngine.onChange((status) => {
  void chrome.tabs.query({ url: `${amasserBase}/*` }).then((tabs) => {
    for (const t of tabs) {
      if (t.id !== undefined) {
        chrome.tabs.sendMessage(t.id, { type: "SCAN_CHANGED", status }).catch(() => {});
      }
    }
  });
});
void scanQueue.load();

const firefox = chrome.runtime.getURL("").startsWith("moz-extension:");

// Firefox asks the person for technical data before an add-on sends it.
const reportData = {
  data_collection: ["technicalAndInteraction"],
} as chrome.permissions.Permissions;

const reportsAllowed = async (): Promise<boolean> =>
  !firefox || (await chrome.permissions.contains(reportData).catch(() => false));

/** SendReport sends the errors of a sync to keyforge.cards, without their text. */
async function sendReport(errors: LogFields[]): Promise<void> {
  if (!(await reportsAllowed())) {
    return;
  }
  const r = buildReport(
    errors,
    chrome.runtime.getManifest().version,
    firefox ? "firefox" : "chrome",
  );
  const res = await f(`${amasserBase}/api/report`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(r),
    credentials: "omit",
  });
  if (res.ok) {
    await store.setMeta("lastReport", r);
  }
}

/** The Master Vault page load starts at most one sync in this time. */
const autoEveryMs = 30 * 60_000;

const updateAlarm = async (): Promise<void> => {
  if ((await store.settings()).auto) {
    await chrome.alarms.create("DAILY_SYNC", { periodInMinutes: 24 * 60 });
  } else {
    await chrome.alarms.clear("DAILY_SYNC");
  }
};

/**
 * SignedIn keeps the account of a sign-in. A new or renewed account during
 * a sync gets a sync after it, because the sync read the accounts at its
 * start.
 */
const signedIn = async (a: Account): Promise<void> => {
  const old = (await store.accounts(a.site)).find((x) => x.id === a.id);
  if (old === undefined || old.signedOut) {
    note(`${siteNames[a.site]} ${a.username}: signed in`, {
      site: a.site,
      account: a.username,
      step: "signin",
    });
  }
  await store.putAccount(a);
  await store.adoptLegacy(a.site, a.id);
  waiters.get(a.site)?.();
  if ((old === undefined || old.signedOut) && engine.busy()) {
    engine.again("signin");
  }
};

/**
 * SignInFailed logs a sign-in token that the site refused or that gave no
 * user, so a person who is signed in on the site but gets no account has a
 * line to read. The log never holds the token.
 */
const signInFailed = (site: "dok" | "tco", e: unknown): void => {
  note(
    `${siteNames[site]}: the sign-in of the browser did not give an account (${
      e instanceof HttpError ? `HTTP ${e.status}` : "no answer"
    }). Sign in on the site again.`,
    { ...errorFields(e), site, step: "signin", level: "warn" },
  );
};

const authDok = async (token: string): Promise<void> => {
  const u = await dok.whoami(token).catch((e: unknown) => {
    signInFailed("dok", e);
    throw e;
  });
  if (u.username === "") {
    signInFailed("dok", new Error("no user name"));
    throw new Error("DoK gave no user name");
  }
  await signedIn({
    site: "dok",
    id: u.id,
    username: u.username,
    token,
    signedOut: false,
    seen: Date.now(),
  });
};

const authTco = async (token: string): Promise<void> => {
  const u = await tco.access(token).catch((e: unknown) => {
    signInFailed("tco", e);
    throw e;
  });
  await signedIn({
    site: "tco",
    id: u.id,
    username: u.username,
    token,
    signedOut: false,
    seen: Date.now(),
  });
};

/**
 * Init moves the storage of Amasser 1, and ends a running status that a
 * stopped service worker left.
 */
const init = async (): Promise<void> => {
  const tokens = await store.migrate(await chrome.storage.sync.get(null));
  if (tokens.dok !== undefined) {
    await authDok(tokens.dok).catch(() => {});
  }
  if (tokens.tco !== undefined) {
    await authTco(tokens.tco).catch(() => {});
  }
  const s = await store.status();
  if (s.state === "running" && !engine.busy() && Date.now() - s.heartbeat > pace.stale) {
    await store.setStatus({ state: "idle", stage: "", error: "The sync stopped. Start it again." });
  }
  await engine.afterRestart().catch(() => {});
  await updateAlarm();
};

const ready = init();

/** Waiters resolve when a sign-in of their site arrives. */
const waiters = new Map<Site, () => void>();

/** A background sign-in tab of a site opens at most once in this time. */
const tabEveryMs = 10 * 60_000;

/** A background sign-in tab closes after this time without a sign-in. */
const tabWaitMs = 20_000;

/**
 * SignInTab opens the site in a background tab, so its content script can
 * read the sign-in of the browser, and closes the tab after the sign-in.
 * DoK and TCO keep the sign-in in the page storage, which the worker
 * cannot read.
 */
const signInTab = async (site: "dok" | "tco", url: string): Promise<void> => {
  const key = `signInTab.${site}`;
  const last = (await store.meta<number>(key)) ?? 0;
  if (Date.now() - last < tabEveryMs) {
    return;
  }
  await store.setMeta(key, Date.now());
  const signed = new Promise<void>((resolve) => waiters.set(site, resolve));
  const tab = await chrome.tabs.create({ url, active: false });
  let got = false;
  await Promise.race([
    signed.then(() => {
      got = true;
    }),
    sleep(tabWaitMs),
  ]);
  waiters.delete(site);
  if (!got) {
    note(
      `${siteNames[site]}: no sign-in found in the background tab. Sign in on the site, ` +
        "and check that the site is turned on in the settings and that its access is allowed.",
      { site, step: "signin", level: "warn" },
    );
  }
  if (tab.id !== undefined) {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
};

/** Needs tells if a sync uses the site but has no live account for it. */
const needs = async (site: "dok" | "tco", s: Settings): Promise<boolean> =>
  (await hasAccess(site)) && (await missing(site, s));

/** Used tells if a sync uses a site: a target, or DoK for notes and tags. */
const used = (site: "dok" | "tco", s: Settings): boolean =>
  site === "dok" ? s.targets.dok || s.notes.sync || s.notes.tags : s.targets.tco;

/** Missing tells if a sync uses the site but has no live account for it. */
const missing = async (site: "dok" | "tco", s: Settings): Promise<boolean> =>
  used(site, s) && !(await store.accounts(site)).some((a) => !a.signedOut);

/** SignInTabs gets the missing DoK and TCO sign-ins before a sync. */
const signInTabs = async (s: Settings): Promise<void> => {
  const urls = { dok: `${dokBase}/my-decks`, tco: `${tcoBase}/decks` } as const;
  await Promise.all(
    (["dok", "tco"] as const).map(async (site) => {
      if (await needs(site, s)) {
        await signInTab(site, urls[site]).catch(() => {});
      }
    }),
  );
};

const isTarget = (s: Site): s is Target => (targets as readonly Site[]).includes(s);

/**
 * Counts returns the deck counts of an account for the Amasser page: the
 * decks read from a Master Vault account, or the decks that a target account
 * has of the decks that it gets.
 */
const counts = async (
  a: Account,
  settings: Settings,
): Promise<{ synced?: number; expected?: number }> => {
  if (a.site === "mv") {
    return { synced: (await store.mvDecks(a.id)).length };
  }
  if (!isTarget(a.site)) {
    return {};
  }
  const { want } = await decksFor(store, settings, a);
  const done = await store.done(a.site, a.id);
  return { synced: want.filter((id) => done[id] !== undefined).length, expected: want.length };
};

/** A refusal of DoK is forgotten after this time, so a new Patreon tier gets noticed. */
const featuresForgetMs = 7 * 24 * 3_600_000;

/** DokFeatures returns what DoK let the account do at the last notes sync. */
const dokFeatures = async (): Promise<DokFeatures> => {
  const f = await store.meta<DokFeatures>(dokFeaturesKey);
  if (f?.at === undefined || Date.now() - f.at > featuresForgetMs) {
    return dokFeaturesDefault;
  }
  return { notes: f.notes, tags: f.tags };
};

const state = async (): Promise<State> => {
  const settings = await store.settings();
  return {
    version: chrome.runtime.getManifest().version,
    build,
    settings,
    // A DoK or TCO account that no sync uses stays out of the list.
    accounts: await Promise.all(
      (await store.accounts())
        .filter((a) => (a.site !== "dok" && a.site !== "tco") || used(a.site, settings))
        .map(async (a) => ({ ...view(a), ...(await counts(a, settings)) })),
    ),
    dokFeatures: await dokFeatures(),
    needsSignIn: (
      await Promise.all(
        (["dok", "tco"] as const).map(async (site) =>
          (await missing(site, settings)) ? site : "",
        ),
      )
    ).filter((site) => site !== "") as ("dok" | "tco")[],
    status: await store.status(),
    log: await store.log(),
    reportsAllowed: await reportsAllowed(),
    lastReport: (await store.meta<ErrorReport>("lastReport")) ?? null,
    access: await accessAll(),
    connecting: await engine.connectPending(),
    ...(await scanAccount.get()),
    ...(await scanEngine.archivist()),
  };
};

const start = async (reason: SyncReason, only = ""): Promise<boolean> => {
  const settings = await store.settings();
  if ((reason === "scan" || reason === "mv-page") && !settings.auto) {
    return false;
  }
  if (reason === "mv-page") {
    const last = (await store.meta<number>("auto")) ?? 0;
    if (Date.now() - last < autoEveryMs) {
      return false;
    }
    await store.setMeta("auto", Date.now());
  }
  if (engine.busy()) {
    return false;
  }
  await signInTabs(settings);
  return engine.start(reason, only);
};

const host = (url: string | undefined): string => {
  try {
    return url === undefined ? "" : new URL(url).hostname;
  } catch {
    return "";
  }
};

/**
 * Allowed checks a request against its sender. An extension page can send
 * all of them. A content script can send only the requests of its site: the
 * settings page on amasser.keyforge.cards, the sign-in of DoK and TCO, and
 * the sync start of a Master Vault page.
 */
const allowed = (r: Request, sender: chrome.runtime.MessageSender): boolean => {
  if (sender.id !== chrome.runtime.id) {
    return false;
  }
  // An extension page, such as the site access page, can be in a tab too.
  if (sender.tab === undefined || sender.url?.startsWith(chrome.runtime.getURL(""))) {
    return true;
  }
  const h = host(sender.url);
  switch (r.type) {
    case "AUTH_DOK":
      return h === "decksofkeyforge.com" || h === "www.decksofkeyforge.com";
    case "AUTH_TCO":
      return h === "thecrucible.online" || h.endsWith(".thecrucible.online");
    case "SYNC_START":
      return (
        h === new URL(amasserBase).hostname ||
        (h.endsWith("keyforgegame.com") && (r.reason === "scan" || r.reason === "mv-page"))
      );
    default:
      return h === new URL(amasserBase).hostname;
  }
};

const handle = async (r: Request): Promise<unknown> => {
  await ready;
  switch (r.type) {
    case "GET_STATE":
      return state();
    case "SET_SETTINGS": {
      await store.setSettings(
        await engine.keepConnect({ ...normalize(r.settings), updatedAt: Date.now() }),
      );
      await updateAlarm();
      if (!engine.busy()) {
        await engine.settingsSync().catch(() => {});
      }
      return state();
    }
    case "SYNC_START":
      return { started: await start(r.reason) };
    case "SYNC_ACCOUNT":
      return { started: await start("button", accountKey(r)) };
    case "CLEAR_LOG":
      await store.clearLog();
      return state();
    case "RESET": {
      engine.cancel();
      await engine.dropConnect(true);
      await engine.wait().catch(() => {});
      for (const a of await store.accounts("kfc")) {
        await kfc.revoke(a.token).catch(() => {});
      }
      await scanQueue.reset();
      await importQueue.reset();
      await store.clear();
      // The sync area holds the settings of Amasser 1, which init would move back.
      await chrome.storage.sync.clear();
      await init();
      spinIcon(false);
      return state();
    }
    case "SYNC_CANCEL": {
      await engine.dropConnect(false);
      if (engine.busy()) {
        engine.cancel();
        return { cancelled: true };
      }
      // A stopped service worker can leave a running status with no sync.
      const s = await store.setStatus({ state: "idle", stage: "", error: "Cancelled" });
      chrome.runtime.sendMessage({ type: "STATUS", status: s }).catch(() => {});
      spinIcon(false);
      return { cancelled: true };
    }
    case "REMOVE_ACCOUNT": {
      if (r.site === "kfc") {
        await engine.removeKfc();
        const a = (await store.accounts("kfc")).find((x) => x.id === r.id);
        if (a !== undefined) {
          // A failed revoke still forgets the token. The account page can end the session.
          await kfc.revoke(a.token).catch(() => {});
        }
        await scanQueue.forgetCopies();
        await importQueue.reset();
      }
      await store.removeAccount(r.site, r.id);
      return state();
    }
    case "CONNECT_KFC": {
      const u = await kfc.connect(r.token);
      const known = (await store.accounts("kfc")).some((a) => a.id === u.id);
      for (const a of await store.accounts("kfc")) {
        if (a.id !== u.id || a.token !== r.token) {
          await kfc.revoke(a.token).catch(() => {});
        }
        if (a.id !== u.id) {
          await engine.dropConnect(true);
          await scanQueue.forgetCopies();
          await importQueue.reset();
          await store.removeAccount("kfc", a.id);
        }
      }
      await store.putAccount({
        site: "kfc",
        id: u.id,
        username: u.username || u.name,
        token: r.token,
        signedOut: false,
        seen: Date.now(),
      });
      await engine.connectKfc(known, u.id);
      return state();
    }
    case "AUTH_DOK":
      await authDok(r.token);
      return { ok: true };
    case "AUTH_TCO":
      await authTco(r.token);
      return { ok: true };
    case "ALLOW_SITE": {
      if (!isOptionalSite(r.site)) {
        throw new Error("unknown site");
      }
      await chrome.tabs.create({ url: chrome.runtime.getURL(`dist/grant.html?site=${r.site}`) });
      return { ok: true };
    }
    case "ACCESS_CHANGED":
      await syncScripts();
      return { ok: true };
    case "SCAN":
      return scanEngine.scan(r.text, r.opts as ScanOpts);
    case "SCAN_QUEUE":
      return scanEngine.queue();
    case "SCAN_RETRY":
      await scanEngine.retry(r.id);
      return { ok: true };
    case "SCAN_RETRY_ALL":
      await scanEngine.retryAll();
      return { ok: true };
    case "SCAN_DISMISS_ALL":
      await scanEngine.dismissAll();
      return { ok: true };
    case "SCAN_DISMISS":
      await scanEngine.dismiss(r.id);
      return { ok: true };
    case "SCAN_SET_LOCATION":
      return scanEngine.setLocation(r.id as string, r.text as string);
    case "SCAN_REFRESH_ACCOUNT":
      return scanEngine.refreshAccount();
    case "SCAN_STATUS":
      return scanEngine.status();
    case "MV_SYNC_STATUS":
      return readMvSyncStatus(store);
    case "IMPORT_ARCHIVIST_PARSE":
      return importEngineApi.parse(r.text, r.separator);
    case "IMPORT_ARCHIVIST_START":
      return importEngineApi.start(r.text, r.separator);
    case "IMPORT_ARCHIVIST_STATUS":
      return importEngineApi.status();
    case "IMPORT_ARCHIVIST_CANCEL":
      return importEngineApi.cancel();
    case "SCAN_SETTINGS":
      return scanEngine.scanSettings(r.settings);
    case "SCAN_ASSIGN":
      return scanEngine.assign();
    case "CLONE_LINK":
      await scanEngine.linkClone(r.copyId, r.to as { code: string });
      return { ok: true };
    case "CLONES_UNLINKED":
      return scanEngine.unlinkedClones();
  }
};

chrome.runtime.onMessage.addListener((r: Request, sender, respond) => {
  if (!allowed(r, sender)) {
    respond({ error: "not allowed" });
    return false;
  }
  handle(r).then(respond, (e: unknown) =>
    respond({ error: e instanceof Error ? e.message : String(e) }),
  );
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "DAILY_SYNC") {
    void ready.then(() => engine.start("alarm"));
  }
});

/**
 * OpenSync shows the Sync page of amasser.keyforge.cards: the tab that has it
 * open, or a new tab.
 */
const openSync = async (): Promise<void> => {
  const url = `${amasserBase}/sync`;
  const [tab] = await chrome.tabs.query({ url: `${amasserBase}/*` });
  if (tab?.id === undefined) {
    await chrome.tabs.create({ url });
    return;
  }
  await chrome.tabs.update(tab.id, { active: true, ...(tab.url?.startsWith(url) ? {} : { url }) });
  await chrome.windows.update(tab.windowId, { focused: true });
};

chrome.action.onClicked.addListener(() => {
  void openSync().catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  void ready;
});

// The person can grant or take away the access of a site in the browser too.
chrome.permissions.onAdded.addListener(() => void syncScripts());
chrome.permissions.onRemoved.addListener(() => void syncScripts());
void syncScripts();
