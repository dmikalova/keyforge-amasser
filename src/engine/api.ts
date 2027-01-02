/**
 * The engine contract (ADR 0003). The scan page and the sync page call one
 * `ScanEngine`. On desktop the extension runs it and the page reaches it by
 * the bridge messages (`src/content-amasser.ts`). A page never gets a token
 * or a deck code back: an answer holds the status, the hash prefix, the slot
 * and the deck ID only.
 */
import type { ScanAccountInfo } from "../scan/account.ts";
import type { Copy, QueueStatus, ScanItem, ScanOpts, ScanSettings } from "../scan/queue.ts";

/** The status of the queue and the account that a scan registers to. */
export type ScanStatus = QueueStatus & ScanAccountInfo;

export type { QueueStatus, ScanItem, ScanOpts, ScanSettings };

/** A clone that is not linked to a deck yet: the sync page lists these. */
export type UnlinkedClone = Pick<Copy, "copyId" | "slot" | "status">;

export interface ScanEngine {
  scan(text: string, opts: ScanOpts): Promise<ScanItem>;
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
  /** The layout and the fill option. A call without an argument reads them. */
  scanSettings(next?: ScanSettings): Promise<ScanSettings>;
  /** OnChange calls cb when the queue changes. It returns the function that stops it. */
  onChange(cb: (s: ScanStatus) => void): () => void;
}
