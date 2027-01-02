import type { LogFields } from "./log.ts";
import type { ErrorReport } from "./report.ts";
/** A site that Amasser signs in to. */
export type Site = "mv" | "dok" | "tco" | "kfc";

/** A site that Amasser copies the Master Vault decks to. */
export type Target = "dok" | "tco" | "kfc";

export const targets: readonly Target[] = ["dok", "tco", "kfc"];

export const siteNames: Record<Site, string> = {
  mv: "Master Vault",
  dok: "Decks of KeyForge",
  tco: "The Crucible Online",
  kfc: "keyforge.cards",
};

/**
 * An account on a site. The token stays in the extension storage: never
 * send it to another site (see AGENTS.md).
 */
export interface Account {
  site: Site;
  id: string;
  username: string;
  token: string;
  signedOut: boolean;
  seen: number;
}

/** An account without its token, for the Amasser page. */
export interface AccountView {
  site: Site;
  id: string;
  username: string;
  signedOut: boolean;
  /**
   * The count of decks of the account: the decks that the sync read from a
   * Master Vault account, or the decks that a target account has from it.
   */
  synced?: number | undefined;
  /** The count of decks that a target account gets from the sync. */
  expected?: number | undefined;
}

/**
 * What DoK lets the account do. DoK keeps notes and tags for Patreon tiers;
 * false means that DoK refused it at the last sync.
 */
export interface DokFeatures {
  notes: boolean;
  tags: boolean;
  /** The time of the check that found the refusal. The page forgets it after a week. */
  at?: number;
}

/** The note precedence when a site keeps no edit time. */
export type NotesWinner = "dok" | "kfc" | "none";

export interface Settings {
  /** Sync to each target. */
  targets: Record<Target, boolean>;
  /** Sync on a deck scan, each day, and on a Master Vault page load. */
  auto: boolean;
  /** Send anonymous error reports to keyforge.cards (src/report.ts). Off by default. */
  reports: boolean;
  /**
   * Add links to the other sites: dok and kfc on the Master Vault deck
   * pages, and dokKfc (a keyforge.cards link) on the DoK deck pages.
   */
  links: { dok: boolean; kfc: boolean; dokKfc: boolean };
  /** Remove a deck from the target when it leaves Master Vault. */
  remove: Record<Target, boolean>;
  /**
   * Copy the notes (sync) and the tags (tags) between Decks of KeyForge and
   * keyforge.cards. winner picks the note when both changed; "none" keeps both.
   */
  notes: { sync: boolean; tags: boolean; winner: NotesWinner };
  /**
   * The Master Vault accounts that each target account gets, by account
   * key ("dok:123"). A target account with no entry gets all of them.
   */
  mapping: Record<string, string[]>;
  /** The target accounts that do not sync, by account key ("tco:123"). */
  off: string[];
  /** The time of the last change, in ms since the epoch. */
  updatedAt: number;
}

export type SyncState = "idle" | "running";

export interface Status {
  state: SyncState;
  /** What the sync does now, for the Amasser page. */
  stage: string;
  started: number;
  /** The time of the last progress; a stale running status is a dead sync. */
  heartbeat: number;
  finished: number;
  error: string;
  /** The Master Vault deck count of all the accounts. */
  decks: number;
  /** The key of the account that the sync works on ("tco:123"), or "". */
  account: string;
}

/** A request to the service worker from the Amasser page or a content script. */
export type Request =
  | { type: "GET_STATE" }
  | { type: "SET_SETTINGS"; settings: Settings }
  | { type: "SYNC_START"; reason: SyncReason }
  | { type: "SYNC_ACCOUNT"; site: Site; id: string }
  | { type: "RESET" }
  | { type: "SYNC_CANCEL" }
  | { type: "CLEAR_LOG" }
  | { type: "REMOVE_ACCOUNT"; site: Site; id: string }
  | { type: "CONNECT_KFC"; token: string }
  | { type: "AUTH_DOK"; token: string }
  | { type: "AUTH_TCO"; token: string }
  | { type: "ALLOW_SITE"; site: "mv" | "dok" | "tco" }
  | { type: "ACCESS_CHANGED" }
  | { type: "SCAN"; text: string; opts: unknown }
  | { type: "SCAN_QUEUE" }
  | { type: "SCAN_RETRY"; id: string }
  | { type: "SCAN_RETRY_ALL" }
  | { type: "SCAN_DISMISS"; id: string }
  | { type: "SCAN_DISMISS_ALL" }
  | { type: "SCAN_SET_LOCATION"; id: unknown; text: unknown }
  | { type: "SCAN_STATUS" }
  | { type: "MV_SYNC_STATUS" }
  | { type: "SCAN_ASSIGN" }
  | { type: "SCAN_REFRESH_ACCOUNT" }
  | { type: "SCAN_SETTINGS"; settings?: unknown }
  | { type: "IMPORT_ARCHIVIST_PARSE"; text: unknown; separator?: unknown }
  | { type: "IMPORT_ARCHIVIST_START"; text: unknown; separator?: unknown }
  | { type: "IMPORT_ARCHIVIST_STATUS" }
  | { type: "IMPORT_ARCHIVIST_CANCEL" }
  | { type: "CLONE_LINK"; copyId: string; to: unknown }
  | { type: "CLONES_UNLINKED" };

export type SyncReason = "button" | "alarm" | "scan" | "mv-page" | "settings" | "signin";

/**
 * LogEntry is one line of the sync log, with the credentials taken out. The
 * fields let the page filter the log and let a report send the error
 * without its text.
 */
export interface LogEntry extends LogFields {
  at: number;
  text: string;
  /** Whether the line is an error of the sync. Lines before the levels have only this. */
  error?: boolean;
}

/** The state that the Amasser page shows. */
export interface State {
  version: string;
  /** The commit of a local build, or "" for a store build. */
  build: string;
  settings: Settings;
  accounts: AccountView[];
  status: Status;
  /** The sync log, the newest line first. */
  log: LogEntry[];
  /** Whether the browser lets Amasser send error reports: Firefox asks for it. */
  reportsAllowed: boolean;
  /** The last error report that Amasser sent, or null. */
  lastReport: ErrorReport | null;
  /** Whether the person granted Amasser the access of each optional site. */
  access: Record<"mv" | "dok" | "tco", boolean>;
  /** What DoK lets the account do: the page grays out the options that it refused. */
  dokFeatures: DokFeatures;
  /**
   * The sites that a sync uses but that have no signed-in account yet. The
   * page shows a row with a sign-in or allow button for each.
   */
  needsSignIn: ("dok" | "tco")[];
  /** Whether a keyforge.cards connect waits for the running sync: poll the state until it is false. */
  connecting: boolean;
  /** The Master Vault account behind the cookie that a scan registers with now (no token), or null. */
  scanAccount: { id: string; name: string } | null;
  /** The slot that each Archivist fill policy would give next, or null when none. */
  scanFillExamples: { lowest: string | null; last: string | null };
  /** The Archivist is on and the layout has no free slot, or there is no layout. */
  scanNoSlots: boolean;
  /** The items in the scan queue that lack a slot (the Archivist is on). */
  scanBacklog: number;
  /** Why scanAccount is null: no-access, signed-out or unknown; "ok" when it is set. */
  scanAccountState: "ok" | "no-access" | "signed-out" | "unknown";
  /** When the answer was made (ms, only grows): the page drops an older answer. */
  scanAccountAt: number;
}

export const accountKey = (a: { site: Site; id: string }): string => `${a.site}:${a.id}`;

export const view = (a: Account): AccountView => ({
  site: a.site,
  id: a.id,
  username: a.username,
  signedOut: a.signedOut,
});
