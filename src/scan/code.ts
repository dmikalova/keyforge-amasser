/** The scan code parser and the code hash (ADR 0001). A code never leaves the device. */

const codeRe = /(?<![A-Z0-9-])((?:C-)?)([A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5})(?![A-Z0-9-])/;
const deckRe =
  /\/(?:deck-details|decks)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export type Scan =
  | { kind: "code"; code: string }
  | { kind: "clone"; code: string }
  | { kind: "deck"; deckId: string }
  | { kind: "unknown" };

/**
 * ParseScan reads the text of a QR code or a typed code: a bare code, a code
 * URL, a clone code (C-XXXXX-XXXXX-XXXXX) or a deck URL.
 */
export const parseScan = (text: string): Scan => {
  const t = text.trim();
  const deck = deckRe.exec(t);
  if (deck !== null) {
    return { kind: "deck", deckId: (deck[1] ?? "").toLowerCase() };
  }
  const u = t.toUpperCase();
  const m = codeRe.exec(u);
  if (m === null) {
    return { kind: "unknown" };
  }
  const code = m[2] ?? "";
  // A clone code has "C-" directly before the code.
  return m[1] === "" ? { kind: "code", code } : { kind: "clone", code };
};

/** CodeHash is hex(sha256("amasser-code-v1:" + code)). The code is uppercase. */
export const codeHash = async (code: string): Promise<string> => {
  const bytes = new TextEncoder().encode(`amasser-code-v1:${code.toUpperCase()}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

/** RepeatFilter drops a scan of the same text in the window after the last one. */
export class RepeatFilter {
  private readonly last = new Map<string, number>();
  private readonly now: () => number;
  private readonly windowMs: number;

  constructor(now: () => number, windowMs = 3000) {
    this.now = now;
    this.windowMs = windowMs;
  }

  /** Seen returns true for a repeat. The window restarts on each scan. */
  seen(key: string): boolean {
    const t = this.now();
    const prev = this.last.get(key);
    this.last.set(key, t);
    return prev !== undefined && t - prev < this.windowMs;
  }
}
