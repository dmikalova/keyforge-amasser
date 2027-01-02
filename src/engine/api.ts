/**
 * The engine contract (ADR 0003). The scan page and the sync page call one
 * `ScanEngine`. On desktop the extension runs it and the page reaches it by
 * the bridge messages (`src/content-amasser.ts`). A page never gets a token
 * or a deck code back: an answer holds the status, the hash prefix, the slot
 * and the deck ID only.
 */
import type { ScanAccountInfo } from "../scan/account.ts";
import type { ArchivistInfo, Copy, QueueStatus, ScanItem, ScanOpts } from "../scan/queue.ts";
import type { ScanSettings } from "../scan/settings.ts";

/** The status of the queue and the account that a scan registers to. */
export type ScanStatus = QueueStatus & ScanAccountInfo;

export type { ArchivistInfo, QueueStatus, ScanItem, ScanOpts, ScanSettings };

/** A clone that is not linked to a deck yet: the sync page lists these. */
export type UnlinkedClone = Pick<Copy, "copyId" | "slot" | "status">;

export interface ScanEngine {
  /** The options of an old page are ignored (only "refile" is kept): the settings decide. */
  scan(text: string, opts?: ScanOpts): Promise<ScanItem>;
  queue(): Promise<ScanItem[]>;
  retry(id: string): Promise<void>;
  retryAll(): Promise<void>;
  /** Dismiss every item that is not waiting or running. */
  dismissAll(): Promise<void>;
  dismiss(id: string): Promise<void>;
  /** Edit the location of an item. An empty text clears it. */
  setLocation(
    id: string,
    text: string,
  ): Promise<{ ok: true; slot: string | null } | { ok: false; error: string }>;
  /** The queue length, the time left, and the banner text. */
  status(): Promise<ScanStatus>;
  /** Ask MV again which account the cookie has (the page got the focus). */
  refreshAccount(): Promise<ScanAccountInfo>;
  linkClone(copyId: string, to: { code: string } | { deckId: string }): Promise<void>;
  unlinkedClones(): Promise<UnlinkedClone[]>;
  /** The Archivist settings. A call without an argument reads them; a new value is checked. */
  scanSettings(next?: unknown): Promise<ScanSettings>;
  /** Give a slot now to the items that lack one (oldest first). Off: {ok:false}. */
  assign(): Promise<{ ok: true; assigned: number } | { ok: false; error: string }>;
  /** The fill examples, the no-slots flag and the backlog (state of the page). */
  archivist(): Promise<ArchivistInfo>;
  /** OnChange calls cb when the queue changes. It returns the function that stops it. */
  onChange(cb: (s: ScanStatus) => void): () => void;
}
