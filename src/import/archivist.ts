/**
 * The parser of the Archivist CSV export (https://jtrussell.me/the-archivist/,
 * by jtrussell). It is our own code: the Archivist repository has no licence
 * file, so nothing of it is copied. The format is the columns
 * scanned_at,label,position,deck_name,deck_id,deck_code,deck_uuid,mv_id,
 * set_id,is_clone,name_source: UTF-8, RFC 4180 quoting, a header row, and one
 * row per scan, oldest first.
 *
 * The Location text of a row is its label and its position joined with a
 * separator. There is no slot arithmetic here: the text is taken as given.
 * Nothing here logs or returns a deck code in an error.
 */

export const limits = {
  bytes: 5 * 1024 * 1024,
  rows: 50_000,
  cell: 200,
  /** The longest Location text, in characters (keyforge.cards takes 32). */
  location: 32,
} as const;

export type Separator = "none" | "space" | "dash";

const joiners: Record<Separator, string> = { none: "", space: " ", dash: "-" };

export const isSeparator = (v: unknown): v is Separator =>
  v === "none" || v === "space" || v === "dash";

/** A row of the file, as far as the import needs it. */
export interface ArchivistRow {
  /** The line of the file, for a message. */
  line: number;
  label: string;
  position: string;
  deckName: string;
  code: string;
  /** The MV deck ID as a lowercase UUID: mv_id, else deck_uuid. Empty when the row has neither. */
  deckId: string;
  /** True when the row has an ID column with text that is not a UUID. */
  badId: boolean;
  clone: boolean;
}

export interface ParseError {
  line: number;
  message: string;
}

const columns = [
  "scanned_at",
  "label",
  "position",
  "deck_name",
  "deck_id",
  "deck_code",
  "deck_uuid",
  "mv_id",
  "set_id",
  "is_clone",
  "name_source",
] as const;

/** Records reads RFC 4180: quoted fields with doubled quotes, and CR LF or LF line ends. */
function records(text: string): { lines: { line: number; cells: string[] }[] } | ParseError {
  const lines: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let closed = false; // just after the closing quote of a field
  let fresh = true; // at the start of a field
  let line = 1;
  let start = 1;
  let quoteLine = 1;
  const tooLong = limits.cell * 4;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else {
        if (ch === "\n") {
          line++;
        }
        cell += ch;
      }
      if (cell.length > tooLong) {
        return { line: quoteLine, message: "a cell is too long" };
      }
      continue;
    }
    if (ch === "," || ch === "\r" || ch === "\n") {
      cells.push(cell);
      cell = "";
      closed = false;
      fresh = true;
      if (ch !== ",") {
        if (ch === "\r" && text[i + 1] === "\n") {
          i++;
        }
        // A blank line is no row.
        if (!(cells.length === 1 && cells[0] === "")) {
          lines.push({ line: start, cells });
        }
        cells = [];
        line++;
        start = line;
      }
      continue;
    }
    if (closed) {
      return { line, message: "text after a closing quote" };
    }
    if (ch === '"') {
      if (!fresh) {
        return { line, message: "a quote inside a field that does not start with a quote" };
      }
      quoted = true;
      quoteLine = line;
    } else {
      cell += ch;
      if (cell.length > tooLong) {
        return { line, message: "a cell is too long" };
      }
    }
    fresh = false;
  }
  if (quoted) {
    return { line: quoteLine, message: "a quote is not closed" };
  }
  if (cell !== "" || cells.length > 0) {
    cells.push(cell);
    lines.push({ line: start, cells });
  }
  return { lines };
}

const bytes = (t: string): number =>
  t.length * 3 <= limits.bytes ? 0 : new TextEncoder().encode(t).length;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const yes = (v: string): boolean => ["1", "true", "yes", "y", "t"].includes(v.trim().toLowerCase());

/** Parse reads the file. A bad file gives an error with the line, never a throw. */
export function parseArchivist(input: string): { rows: ArchivistRow[] } | { error: ParseError } {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  if (text.length > limits.bytes || bytes(text) > limits.bytes) {
    return { error: { line: 0, message: "the file is larger than 5 MB" } };
  }
  const r = records(text);
  if ("message" in r) {
    return { error: r };
  }
  const head = r.lines[0];
  if (head === undefined) {
    return { error: { line: 1, message: "the file is empty" } };
  }
  const names = head.cells.map((c) => c.trim().toLowerCase());
  const at = (n: (typeof columns)[number]): number => names.indexOf(n);
  for (const need of ["label", "position"] as const) {
    if (at(need) < 0) {
      return { error: { line: head.line, message: `the header has no "${need}" column` } };
    }
  }
  if (at("deck_code") < 0 && at("deck_uuid") < 0 && at("mv_id") < 0) {
    return {
      error: { line: head.line, message: "the header has no deck_code, deck_uuid or mv_id column" },
    };
  }
  if (r.lines.length - 1 > limits.rows) {
    return { error: { line: 0, message: `the file has more than ${limits.rows} rows` } };
  }
  const rows: ArchivistRow[] = [];
  for (const { line, cells } of r.lines.slice(1)) {
    if (cells.length !== names.length) {
      return {
        error: { line, message: `the row has ${cells.length} cells, the header ${names.length}` },
      };
    }
    for (const c of cells) {
      if (c.length > limits.cell) {
        return { error: { line, message: `a cell is longer than ${limits.cell} characters` } };
      }
    }
    const get = (n: (typeof columns)[number]): string => (cells[at(n)] ?? "").trim();
    const code = get("deck_code");
    const ids = [get("mv_id"), get("deck_uuid")];
    const deckId = ids.map((x) => x.toLowerCase()).find((x) => uuid.test(x)) ?? "";
    rows.push({
      line,
      label: get("label"),
      position: get("position"),
      deckName: get("deck_name"),
      code,
      deckId,
      badId: deckId === "" && ids.some((x) => x !== ""),
      clone: yes(get("is_clone")) || /^c-/i.test(code),
    });
  }
  return { rows };
}

/** Location joins the label and the position as given. A blank part is left out. */
export const location = (r: { label: string; position: string }, sep: Separator): string =>
  [r.label, r.position].filter((x) => x !== "").join(joiners[sep]);

// Control characters, and the zero-width and bidi characters that change how a text reads.
/* eslint-disable no-control-regex */
const hidden =
  /[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
/* eslint-enable no-control-regex */

/** LocationProblem says why keyforge.cards would refuse a text, or returns null. */
export const locationProblem = (text: string): string | null => {
  if (text === "") {
    return "The location is empty";
  }
  let runes = 0;
  for (const _ of text) {
    runes++;
  }
  if (runes > limits.location) {
    return `The location is longer than ${limits.location} characters`;
  }
  if (hidden.test(text)) {
    return "The location has control or hidden characters";
  }
  return null;
};

/**
 * The identity of a deck in the file, or "" for a row that has none. A clone
 * of a code is one clone whatever the row count; a clone without a code is
 * one clone for each row (the file has no other way to tell them apart).
 */
export const identity = (r: ArchivistRow): string => {
  if (r.clone) {
    return r.code !== ""
      ? `clone:code:${r.code.toUpperCase()}`
      : r.deckId !== ""
        ? `clone:row:${r.line}`
        : "";
  }
  return r.deckId !== "" ? `id:${r.deckId}` : r.code !== "" ? `code:${r.code.toUpperCase()}` : "";
};

/** LastPerDeck keeps the last row of each deck (the file is oldest first): a deck scanned again moved. */
export function lastPerDeck(rows: ArchivistRow[]): ArchivistRow[] {
  const last = new Map<string, number>();
  rows.forEach((r, i) => {
    const k = identity(r);
    if (k !== "") {
      last.set(k, i);
    }
  });
  return rows.filter((r, i) => last.get(identity(r)) === i);
}

export interface Preview {
  rows: number;
  decks: number;
  clones: number;
  /** Decks that the file gives by code only: they need one MV call each. */
  byCode: number;
  /** Rows without a deck identity or without a label and position. */
  unusable: number;
  /** Rows whose text keyforge.cards would refuse (over 32 characters, or control characters). */
  invalid: number;
  /** The import writes the text of every listed deck over the text that it has, also a text that the person edited. */
  overwrites: true;
  notice: string;
  first: {
    label: string;
    position: string;
    deckName: string;
    location: string;
    /** Why this text cannot be written, or "". */
    problem: string;
  }[];
}

export const overwriteNotice =
  "The import overwrites the Location text of every deck in the file, also a text that you edited by hand.";

/** Summary is what the page shows before the import: counts and five rows, no codes. */
export function summary(rows: ArchivistRow[], sep: Separator): Preview {
  const decks = lastPerDeck(rows);
  return {
    rows: rows.length,
    decks: decks.length,
    clones: decks.filter((r) => r.clone).length,
    byCode: decks.filter((r) => r.deckId === "" && !r.clone).length,
    unusable: rows.filter((r) => identity(r) === "" || location(r, sep) === "").length,
    invalid: decks.filter((r) => {
      const t = location(r, sep);
      return t !== "" && locationProblem(t) !== null;
    }).length,
    overwrites: true,
    notice: overwriteNotice,
    first: rows.slice(0, 5).map((r) => ({
      label: r.label,
      position: r.position,
      deckName: r.deckName,
      location: location(r, sep),
      problem: locationProblem(location(r, sep)) ?? "",
    })),
  };
}
