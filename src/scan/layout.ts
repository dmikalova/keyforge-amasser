/**
 * The box layout and the slot picker (ADR 0002, amendment of 2026-12-30).
 *
 * A layout is a list of groups. A group makes boxes from a primary index
 * (letters or numbers) and an optional secondary index (numbers). A slot is
 *
 *     prefix + primary + sep + secondary + position + suffix
 *
 * `sep` is an optional separator (0 to 3 characters) between the primary and
 * the secondary index; it is used only by a group that has a secondary. The
 * position starts at 0 and has the width of capacity - 1, at least 2
 * digits. The layout is stored as JSON (`LayoutSpec`, `v: 2`). The old text
 * format (one line for a box or a range of boxes, a capacity, and a flag)
 * still reads, and `textToLayout` converts it:
 *
 *     # boxes   capacity  flags
 *     A1-A2     60        reserved
 *     B1-B2     100
 */

/** A letter index: "A".."E", or "AA".."AZ" (both ends have the same length). */
export interface LetterRange {
  /** Optional in the JSON: two strings of capital letters mean letters. */
  kind: "letters";
  from: string;
  to: string;
}

/** A number index. `leadingZeros` is the least width: 2 makes "01". */
export interface NumberRange {
  /** Optional in the JSON: two whole numbers mean numbers. */
  kind: "numbers";
  from: number;
  to: number;
  leadingZeros?: number;
}

export interface SecondaryRange {
  from: number;
  to: number;
  leadingZeros?: number;
}

/** A group makes a box for each primary with each secondary. */
export interface Group {
  prefix?: string;
  primary: LetterRange | NumberRange;
  secondary?: SecondaryRange;
  /** Between the primary and the secondary index, 0 to 3 of A-Z 0-9 . _ -. */
  sep?: string;
  suffix?: string;
  /** The decks in a box, 1 to maxCapacity. */
  capacity: number;
  /** The capacity of single boxes, by box ID, where it differs from the group. */
  perBox?: Record<string, number>;
  /** A reserved group is not in the automatic fill. */
  reserved?: boolean;
}

/** Positions of a box that Amasser never gives, both ends included. */
export interface Blocked {
  box: string;
  from: number;
  to: number;
}

/** The stored layout. */
export interface LayoutSpec {
  v: 2;
  groups: Group[];
  blocked?: Blocked[];
}

export interface Box {
  /** The box ID: prefix, primary, sep, secondary and suffix, for example "B2" or "A-2". */
  id: string;
  /** The start of each slot (prefix, primary, sep, secondary) and its end (suffix). */
  head: string;
  tail: string;
  capacity: number;
  /** The capacity of the group, which a new box after the last one takes. */
  baseCapacity: number;
  /** A reserved box is not in the automatic fill. */
  reserved: boolean;
  /** The index of the group in the layout. */
  group: number;
  prefix: string;
  suffix: string;
  /** The separator between primary and secondary ("" if none, or no secondary). */
  sep: string;
  primary: string;
  primaryNum: number | null;
  primaryPad: number;
  secondary: number | null;
  secondaryPad: number;
  /** Blocked position ranges, both ends included. */
  blocked: [number, number][];
}

export interface LineError {
  /** The line number (text) or the group number (JSON), from 1. 0 is the whole layout. */
  line: number;
  message: string;
}

export type Layout =
  | { boxes: Box[]; spec: LayoutSpec; errors?: undefined }
  | { boxes?: undefined; spec?: undefined; errors: LineError[] };

/** The most boxes in a layout, so that "A1-A999999" does not make a huge list. */
export const maxBoxes = 1000;

/** The largest capacity of a box, so that a typo does not make a huge list. */
export const maxCapacity = 10_000;

/** The most groups, per-box capacities and blocked ranges in a layout. */
export const maxGroups = 200;
export const maxEntries = 1000;

/** The longest suffix, in characters (the suffix is kept for old layouts; new ones have none). */
export const maxAffix = 8;

/** The longest prefix, in code points: any Unicode text, stored as typed. */
export const maxPrefix = 16;

/** The longest separator between the primary and the secondary index. */
export const maxSep = 3;

const affixRe = /^[A-Z0-9._-]*$/;

/**
 * Control characters, bidi controls and zero-width characters, except U+200D (joiner) and U+FE0F
 * (emoji variation selector), which emoji need.
 */
/* eslint-disable no-control-regex */
const invisibleRe =
  /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b\u200c\u200e\u200f\u202a-\u202e\u2028\u2029\u2060-\u2069\ufeff]/gu;
/* eslint-enable no-control-regex */

/** CleanPrefix strips the characters that a prefix cannot have. It does not trim or change case. */
export const cleanPrefix = (s: string): string => s.replace(invisibleRe, "");

/**
 * Fold is the simple case folding of the matching: each code point to its lower case, unless that
 * makes more than one code point. It does not depend on the locale, and it never changes stored
 * text.
 */
export const fold = (s: string): string =>
  Array.from(s, (c) => {
    const l = c.toLowerCase();
    return Array.from(l).length === 1 ? l : c;
  }).join("");

// At most 6 digits: a larger number is a typo, and 2^53 would not end a loop.
const idRe = /^([A-Z]{1,8})(\d{1,6})$/;

const maxNum = 999_999;

const isInt = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;

const letterNum = (s: string): number => {
  let n = 0;
  for (const c of s) {
    n = n * 26 + (c.charCodeAt(0) - 65);
  }
  return n;
};

const letterStr = (n: number, len: number): string => {
  let s = "";
  for (let i = 0; i < len; i++) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
};

/** Shown shortens text of the user in a message: a whole layout must never be dumped in it. */
const shown = (t: string): string => (t.length > 24 ? `${t.slice(0, 24)}…` : t);

const pad = (n: number, width: number): string => String(n).padStart(width, "0");

/** Width is the number of digits of a position: the digits of capacity - 1, at least 2. */
const width = (b: Box): number => Math.max(2, String(b.capacity - 1).length);

/** SlotOf is the slot of a position in a box: "B2" and 15 make "B215". */
export const slotOf = (b: Box, pos: number): string =>
  `${b.head}${String(pos).padStart(width(b), "0")}${b.tail}`;

const isBlocked = (b: Box, pos: number): boolean =>
  b.blocked.some(([f, t]) => pos >= f && pos <= t);

/** Slots lists all the slots of a box in order, without the blocked ones. */
export const slots = (b: Box): string[] =>
  Array.from({ length: b.capacity }, (_, i) => i)
    .filter((i) => !isBlocked(b, i))
    .map((i) => slotOf(b, i));

/** PosOf returns the position of a slot in a box, or null if it is not a slot of the box. */
const posOf = (b: Box, slot: string): number | null => {
  const w = width(b);
  if (slot.length !== b.head.length + w + b.tail.length || !slot.startsWith(b.head)) {
    return null;
  }
  if (!slot.endsWith(b.tail)) {
    return null;
  }
  const d = slot.slice(b.head.length, b.head.length + w);
  return /^\d+$/.test(d) && Number(d) < b.capacity ? Number(d) : null;
};

/**
 * Squash is the key of a text that a person wrote: capitals, without spaces, dashes, underscores
 * and dots. It only finds the boxes that can match (the head); the match itself is the regex of
 * the box, which lets a separator stand only between the parts of a slot.
 */
const squash = (s: string): string => fold(s).replace(/[\s\-_.]/gu, "");

/** The longest text that splitSlot reads loosely (a location is up to 32 characters). */
const maxLoose = 64;

/** Between two parts of a slot a person may write spaces, dots, dashes and underscores. */
const gap = "[\\s._-]*";

/** LitRe matches a part of a slot: its punctuation is a gap, its letters and digits stay together. */
const litRe = (lit: string): string =>
  fold(lit)
    .split(/[\s._-]+/u)
    .filter((t) => t !== "")
    .map((t) => t.replace(/[.*+?^${}()|[\]\\-]/gu, "\\$&"))
    .join(gap);

/** LooseRe is the regex of a slot of a box on the folded text: group 1 is the position. */
const looseRe = (parts: string[], w: number, suffix: string): RegExp => {
  const lead = parts.filter((p) => p !== "");
  const tail = litRe(suffix);
  return new RegExp(
    `^${lead.map((p) => p + gap).join("")}(\\d{${w}})${tail === "" ? "" : gap + tail}${gap}$`,
    "u",
  );
};

/** A number index may be typed without its leading zeros ("1 05" for the box 01). */
const numRe = (n: number): string => `0*${n}`;

const boxRe = (b: Box): RegExp =>
  looseRe(
    [
      litRe(b.prefix),
      b.primaryNum === null ? litRe(b.primary) : numRe(b.primaryNum),
      litRe(b.sep),
      b.secondary === null ? "" : numRe(b.secondary),
    ],
    width(b),
    b.suffix,
  );

/** The heads that a text of a person can start with: the index numbers with or without zeros. */
const looseKeys = (b: Box): string[] => {
  const keys = new Set<string>();
  const primaries = new Set([b.primary, b.primaryNum === null ? b.primary : String(b.primaryNum)]);
  const seconds =
    b.secondary === null
      ? [null]
      : [...new Set([pad(b.secondary, b.secondaryPad), String(b.secondary)])];
  for (const p of primaries) {
    for (const sec of seconds) {
      keys.add(squash(`${b.prefix}${p}${sec === null ? "" : `${b.sep}${sec}`}`));
    }
  }
  return [...keys];
};

const headOf = (b: {
  prefix: string;
  primary: string;
  sep: string;
  secondary: number | null;
  secondaryPad: number;
}): string =>
  `${b.prefix}${b.primary}${b.secondary === null ? "" : `${b.sep}${pad(b.secondary, b.secondaryPad)}`}`;

/** IsEmpty tells if the end of a range was left out: missing, null or an empty string. */
const isEmpty = (v: unknown): boolean => v === undefined || v === null || v === "";

/**
 * Normalize cleans the prefix and fills in the end of a range that was left empty: letters go to
 * "Z" (as many as the start has), numbers to the next multiple of 10 above the start (4 gives 10,
 * 32 gives 40, 156 gives 160). The secondary index does the same. A value that was given stays.
 */
const normalize = (g: Group): Group => {
  const o = g as Partial<Group> | null;
  if (o === null || typeof o !== "object") {
    return g;
  }
  let out: Group = g;
  if (typeof o.prefix === "string") {
    const prefix = cleanPrefix(o.prefix);
    out = prefix === o.prefix ? out : { ...out, prefix };
  }
  const p = o.primary as { kind?: unknown; from?: unknown; to?: unknown } | null | undefined;
  if (p !== null && typeof p === "object" && isEmpty(p.to)) {
    if (p.kind === "letters" && typeof p.from === "string" && /^[A-Z]{1,8}$/.test(p.from)) {
      out = {
        ...out,
        primary: { ...out.primary, to: "Z".repeat(p.from.length) } as Group["primary"],
      };
    } else if (p.kind === "numbers" && typeof p.from === "number" && Number.isInteger(p.from)) {
      out = { ...out, primary: { ...out.primary, to: nextTen(p.from) } as Group["primary"] };
    }
  }
  const sec = o.secondary as { from?: unknown; to?: unknown } | null | undefined;
  if (sec !== null && typeof sec === "object" && isEmpty(sec.to)) {
    if (typeof sec.from === "number" && Number.isInteger(sec.from)) {
      out = { ...out, secondary: { ...sec, to: nextTen(sec.from) } as SecondaryRange };
    }
  }
  return out;
};

const nextTen = (n: number): number => (Math.floor(n / 10) + 1) * 10;

/**
 * WithKind fills in the kind of the primary index when it is missing and
 * obvious: two strings are letters, two numbers are numbers. Anything else
 * is left for checkGroup to refuse.
 */
const withKind = (g: Group): Group => {
  const p = (g as Partial<Group> | null)?.primary as
    | { kind?: unknown; from?: unknown; to?: unknown }
    | null
    | undefined;
  if (p === null || typeof p !== "object" || p.kind !== undefined) {
    return g;
  }
  const kind =
    typeof p.from === "string" && (typeof p.to === "string" || isEmpty(p.to))
      ? "letters"
      : typeof p.from === "number" && (typeof p.to === "number" || isEmpty(p.to))
        ? "numbers"
        : undefined;
  return kind === undefined ? g : { ...g, primary: { ...g.primary, kind } as Group["primary"] };
};

/** Count returns the number of values of a primary index, or 0 if it is not valid. */
const primaryCount = (p: Group["primary"]): number => {
  if (p.kind === "letters") {
    return letterNum(p.to) - letterNum(p.from) + 1;
  }
  return p.to - p.from + 1;
};

const checkGroup = (g: unknown): string | null => {
  const o = g as Partial<Group> | null;
  if (o === null || typeof o !== "object") {
    return "the group is not an object";
  }
  if (
    o.prefix !== undefined &&
    (typeof o.prefix !== "string" || Array.from(o.prefix).length > maxPrefix)
  ) {
    return `the prefix is up to ${maxPrefix} characters`;
  }
  if (
    o.suffix !== undefined &&
    (typeof o.suffix !== "string" || o.suffix.length > maxAffix || !affixRe.test(o.suffix))
  ) {
    return `the suffix is up to ${maxAffix} of A-Z 0-9 . _ -`;
  }
  if (o.sep !== undefined) {
    if (typeof o.sep !== "string" || o.sep.length > maxSep || !affixRe.test(o.sep)) {
      return `the sep is up to ${maxSep} of A-Z 0-9 . _ -`;
    }
    if (o.sep !== "" && o.secondary === undefined) {
      return "the sep goes between the primary and the secondary index: the group needs a secondary";
    }
  }
  // The JSON is untrusted: read the fields as unknown values.
  const p = o.primary as
    | { kind?: unknown; from?: unknown; to?: unknown; leadingZeros?: unknown }
    | undefined;
  if (p === undefined || p === null || typeof p !== "object") {
    return "the group needs a primary index";
  }
  if (p.kind === "letters") {
    const ok = (s: unknown): s is string => typeof s === "string" && /^[A-Z]{1,8}$/.test(s);
    if (!ok(p.from) || !ok(p.to) || p.from.length !== p.to.length) {
      return "a letter index is 1 to 8 capital letters, the same length at both ends";
    }
    if (letterNum(p.to) < letterNum(p.from)) {
      return `the letter range ${p.from}-${p.to} goes down`;
    }
  } else if (p.kind === "numbers") {
    if (!isInt(p.from, 0, maxNum) || !isInt(p.to, 0, maxNum) || p.to < p.from) {
      return `a number index is a range from 0 to ${maxNum} that does not go down`;
    }
    if (p.leadingZeros !== undefined && !isInt(p.leadingZeros, 0, 6)) {
      return "leadingZeros is a width from 0 to 6";
    }
  } else {
    return 'the primary index is "letters" or "numbers" (or from and to, both letters or both numbers)';
  }
  const s = o.secondary;
  if (s !== undefined) {
    if (s === null || typeof s !== "object") {
      return "the secondary index is a number range";
    }
    if (!isInt(s.from, 0, maxNum) || !isInt(s.to, 0, maxNum) || s.to < s.from) {
      return `the secondary index is a range from 0 to ${maxNum} that does not go down`;
    }
    if (s.leadingZeros !== undefined && !isInt(s.leadingZeros, 0, 6)) {
      return "leadingZeros is a width from 0 to 6";
    }
  }
  if (!isInt(o.capacity, 1, maxCapacity)) {
    return `the capacity is a number from 1 to ${maxCapacity}`;
  }
  return null;
};

const expand = (g: Group, index: number): Box[] => {
  const out: Box[] = [];
  const prefix = g.prefix ?? "";
  const suffix = g.suffix ?? "";
  const sep = g.secondary === undefined ? "" : (g.sep ?? "");
  const p = g.primary;
  const n = primaryCount(p);
  for (let i = 0; i < n; i++) {
    const primaryNum = p.kind === "numbers" ? p.from + i : null;
    const primaryPad = p.kind === "numbers" ? (p.leadingZeros ?? 0) : 0;
    const primary =
      p.kind === "letters"
        ? letterStr(letterNum(p.from) + i, p.from.length)
        : pad(primaryNum as number, primaryPad);
    const from = g.secondary?.from ?? 0;
    const to = g.secondary?.to ?? 0;
    for (let sec = from; sec <= to; sec++) {
      const secondary = g.secondary === undefined ? null : sec;
      const secondaryPad = g.secondary?.leadingZeros ?? 0;
      const head = headOf({ prefix, primary, sep, secondary, secondaryPad });
      out.push({
        id: `${head}${suffix}`,
        head,
        tail: suffix,
        capacity: g.capacity,
        baseCapacity: g.capacity,
        reserved: g.reserved === true,
        group: index,
        prefix,
        suffix,
        sep,
        primary,
        primaryNum,
        primaryPad,
        secondary,
        secondaryPad,
        blocked: [],
      });
    }
  }
  return out;
};

/** The most positions that the collision checks of one layout walk. */
const workBudget = 2_000_000;

/**
 * Collides tells if two boxes can have the same slot name: "B1" with
 * capacity 1000 and "B10" with capacity 100 both have "B1050". Most pairs
 * cannot, and three cheap tests say so: the slots must have the same
 * length, one head must start the other, and the shorter tail must end the
 * longer one. The few pairs that pass walk the positions of one box, and
 * the walk counts against `work`. It returns null when the work is spent.
 */
const foldedBoxes = new WeakMap<Box, Box>();
const foldBox = (b: Box): Box => {
  let f = foldedBoxes.get(b);
  if (f === undefined) {
    f = { ...b, head: fold(b.head), tail: fold(b.tail) };
    foldedBoxes.set(b, f);
  }
  return f;
};

const collides = (a0: Box, b0: Box, work: { left: number }): boolean | null => {
  // The matching folds case, so "x1050" and "X1050" are the same slot.
  const a = foldBox(a0);
  const b = foldBox(b0);
  if (width(a) + a.head.length + a.tail.length !== width(b) + b.head.length + b.tail.length) {
    return false;
  }
  if (!a.head.startsWith(b.head) && !b.head.startsWith(a.head)) {
    return false;
  }
  const [short, long] = a.tail.length <= b.tail.length ? [a.tail, b.tail] : [b.tail, a.tail];
  if (!long.endsWith(short)) {
    return false;
  }
  work.left -= a.capacity;
  if (work.left < 0) {
    return null;
  }
  for (let pos = 0; pos < a.capacity; pos++) {
    if (posOf(b, slotOf(a, pos)) !== null) {
      return true;
    }
  }
  return false;
};

/**
 * Overlap tells if two groups make the same boxes: the same prefix, separator, suffix and padding,
 * and primary and secondary ranges that intersect. It returns the boxes where they meet, for
 * example "A1-A5", or null. (Boxes with the same ID by other ways are found by the ID check.)
 */
const overlap = (a: Group, b: Group): string | null => {
  // Prefixes that differ only in case are the same to the matching (fold), so they overlap too.
  const same =
    fold(a.prefix ?? "") === fold(b.prefix ?? "") &&
    fold(a.suffix ?? "") === fold(b.suffix ?? "") &&
    (a.secondary === undefined) === (b.secondary === undefined) &&
    (a.secondary === undefined || (a.sep ?? "") === (b.sep ?? "")) &&
    a.primary.kind === b.primary.kind &&
    (a.secondary?.leadingZeros ?? 0) === (b.secondary?.leadingZeros ?? 0);
  if (!same) {
    return null;
  }
  let lo: number;
  let hi: number;
  let name: (n: number) => string;
  if (a.primary.kind === "letters" && b.primary.kind === "letters") {
    if (a.primary.from.length !== b.primary.from.length) {
      return null;
    }
    const len = a.primary.from.length;
    lo = Math.max(letterNum(a.primary.from), letterNum(b.primary.from));
    hi = Math.min(letterNum(a.primary.to), letterNum(b.primary.to));
    name = (n) => letterStr(n, len);
  } else if (a.primary.kind === "numbers" && b.primary.kind === "numbers") {
    if ((a.primary.leadingZeros ?? 0) !== (b.primary.leadingZeros ?? 0)) {
      return null;
    }
    const w = a.primary.leadingZeros ?? 0;
    lo = Math.max(a.primary.from, b.primary.from);
    hi = Math.min(a.primary.to, b.primary.to);
    name = (n) => pad(n, w);
  } else {
    return null;
  }
  if (hi < lo) {
    return null;
  }
  const prefix = a.prefix ?? "";
  const suffix = a.suffix ?? "";
  if (a.secondary === undefined || b.secondary === undefined) {
    const first = `${prefix}${name(lo)}${suffix}`;
    const last = `${prefix}${name(hi)}${suffix}`;
    return first === last ? first : `${first}-${last}`;
  }
  const slo = Math.max(a.secondary.from, b.secondary.from);
  const shi = Math.min(a.secondary.to, b.secondary.to);
  if (shi < slo) {
    return null;
  }
  const w = a.secondary.leadingZeros ?? 0;
  const sep = a.sep ?? "";
  const first = `${prefix}${name(lo)}${sep}${pad(slo, w)}${suffix}`;
  const last = `${prefix}${name(hi)}${sep}${pad(shi, w)}${suffix}`;
  return first === last ? first : `${first}-${last}`;
};

/**
 * Compile checks a layout and makes its boxes. An error names the group
 * (the line is the group number, from 1).
 */
export const compile = (input: LayoutSpec): Layout => {
  const spec: LayoutSpec = Array.isArray(input.groups)
    ? { ...input, groups: input.groups.map((g) => normalize(withKind(g))) }
    : input;
  const errors: LineError[] = [];
  const err = (line: number, message: string) => {
    if (!errors.some((e) => e.line === line)) {
      errors.push({ line, message });
    }
  };
  if (spec.groups.length === 0) {
    return { errors: [{ line: 0, message: "the layout has no boxes" }] };
  }
  if (spec.groups.length > maxGroups) {
    return { errors: [{ line: 0, message: `the layout has more than ${maxGroups} groups` }] };
  }
  const boxes: Box[] = [];
  const byId = new Map<string, Box>();
  const seen: [Group, number][] = [];
  // The IDs as the matching sees them: "a1" and "A1" cannot be told apart by a person's text.
  const folded = new Set<string>();
  spec.groups.forEach((g, gi) => {
    const line = gi + 1;
    const bad = checkGroup(g);
    if (bad !== null) {
      err(line, bad);
      return;
    }
    const sec = g.secondary === undefined ? 1 : g.secondary.to - g.secondary.from + 1;
    if (boxes.length + primaryCount(g.primary) * sec > maxBoxes) {
      err(line, `the layout has more than ${maxBoxes} boxes`);
      return;
    }
    for (const [other, oi] of seen) {
      const at = overlap(other, g);
      if (at !== null) {
        err(line, `Group ${oi + 1} and group ${line} overlap at ${at}`);
        return;
      }
    }
    seen.push([g, gi]);
    const made = expand(g, gi);
    const dup = made.find((b) => byId.has(b.id) || folded.has(fold(b.id)));
    if (dup !== undefined) {
      err(line, `box ${dup.id} is already in the layout`);
      return;
    }
    const entries = Object.entries(g.perBox ?? {});
    if (entries.length > maxEntries) {
      err(line, `more than ${maxEntries} boxes with their own capacity`);
      return;
    }
    for (const [id, cap] of entries) {
      const b = made.find((x) => x.id === id);
      if (b === undefined) {
        err(line, `perBox names box ${id}, which is not in this group`);
      } else if (!isInt(cap, 1, maxCapacity)) {
        err(line, `the capacity of box ${id} is a number from 1 to ${maxCapacity}`);
      } else {
        b.capacity = cap;
      }
    }
    for (const b of made) {
      folded.add(fold(b.id));
      byId.set(b.id, b);
      boxes.push(b);
    }
  });
  const blocked = spec.blocked ?? [];
  if (blocked.length > maxEntries) {
    err(0, `more than ${maxEntries} blocked ranges`);
  }
  for (const r of blocked.slice(0, maxEntries)) {
    const b = typeof r?.box === "string" ? byId.get(r.box) : undefined;
    if (b === undefined) {
      err(0, `a blocked range names box ${String(r?.box)}, which is not in the layout`);
    } else if (
      !isInt(r.from, 0, b.capacity - 1) ||
      !isInt(r.to, 0, b.capacity - 1) ||
      r.to < r.from
    ) {
      err(0, `the blocked range of box ${b.id} is positions from 0 to ${b.capacity - 1}`);
    } else {
      b.blocked.push([r.from, r.to]);
    }
  }
  if (errors.length === 0) {
    const work = { left: workBudget };
    for (let j = 1; j < boxes.length && errors.length === 0; j++) {
      const b = boxes[j] as Box;
      for (const x of boxes.slice(0, j)) {
        const hit = collides(x, b, work);
        if (hit === null) {
          err(0, "the layout is too complex to check: use fewer boxes with the same names");
          break;
        }
        if (hit) {
          err(b.group + 1, `box ${b.id} and box ${x.id} would have the same slot names`);
          break;
        }
      }
    }
  }
  if (errors.length > 0) {
    return { errors: errors.sort((x, y) => x.line - y.line) };
  }
  return { boxes, spec };
};

/** ReadSpec checks the shape of a stored layout, and returns it or an error. */
export const readSpec = (v: unknown): { spec: LayoutSpec } | { errors: LineError[] } => {
  const o = v as Partial<LayoutSpec> | null;
  if (o === null || typeof o !== "object" || o.v !== 2 || !Array.isArray(o.groups)) {
    return { errors: [{ line: 0, message: 'the layout is not {"v": 2, "groups": [...]}' }] };
  }
  if (o.blocked !== undefined && !Array.isArray(o.blocked)) {
    return { errors: [{ line: 0, message: "blocked is a list" }] };
  }
  return { spec: o as LayoutSpec };
};

interface TextRead {
  spec: LayoutSpec;
  /** The line of each group. */
  lines: number[];
  errors: LineError[];
}

/** ReadText reads the old text format into groups, with the errors of its lines. */
const readText = (text: string): TextRead => {
  const groups: Group[] = [];
  const lines: number[] = [];
  const errors: LineError[] = [];
  const seen = new Set<string>();
  let count = 0;
  const rows = text.split(/\r?\n/);
  for (let i = 0; i < rows.length; i++) {
    const line = i + 1;
    const body = (rows[i] ?? "").split("#")[0]?.trim() ?? "";
    if (body === "") {
      continue;
    }
    const err = (message: string) => errors.push({ line, message });
    const [range = "", cap, ...flags] = body.split(/\s+/);
    const ends = range.toUpperCase().split("-");
    if (ends.length > 2) {
      err(`"${shown(range)}" is not a box or a range of boxes`);
      continue;
    }
    const a = idRe.exec(ends[0] ?? "");
    const b = ends.length === 2 ? idRe.exec(ends[1] ?? "") : a;
    if (a === null || b === null) {
      err(`"${shown(range)}" is not a box ID: use letters and a number, for example B2 or D1-D6`);
      continue;
    }
    const letters = a[1] ?? "";
    const from = Number(a[2]);
    const to = Number(b[2]);
    if (b[1] !== letters) {
      err(`a range needs the same letters on both ends, not "${shown(range)}"`);
      continue;
    }
    if (to < from) {
      err(`the range "${shown(range)}" goes down`);
      continue;
    }
    if (cap === undefined || !/^\d+$/.test(cap) || Number(cap) < 1 || Number(cap) > maxCapacity) {
      err(`the capacity is missing or is not a number from 1 to ${maxCapacity}`);
      continue;
    }
    const bad = flags.find((f) => f.toLowerCase() !== "reserved");
    if (bad !== undefined) {
      err(`unknown flag "${shown(bad)}": the only flag is reserved`);
      continue;
    }
    if (count + (to - from + 1) > maxBoxes) {
      err(`the layout has more than ${maxBoxes} boxes`);
      continue;
    }
    let dup = false;
    for (let n = from; n <= to; n++) {
      if (seen.has(`${letters}${n}`)) {
        err(`box ${letters}${n} is already in the layout`);
        dup = true;
        break;
      }
    }
    if (dup) {
      continue;
    }
    for (let n = from; n <= to; n++) {
      seen.add(`${letters}${n}`);
    }
    count += to - from + 1;
    const g: Group = {
      primary: { kind: "letters", from: letters, to: letters },
      secondary: { from, to },
      capacity: Number(cap),
    };
    if (flags.length > 0) {
      g.reserved = true;
    }
    groups.push(g);
    lines.push(line);
  }
  return { spec: { v: 2, groups }, lines, errors };
};

/**
 * TextToLayout converts the old text format to the stored layout. It
 * returns the errors with line numbers, or the layout and its boxes.
 */
export const textToLayout = (text: string): Layout => {
  const r = readText(text);
  const errors = [...r.errors];
  if (r.spec.groups.length === 0) {
    return errors.length > 0
      ? { errors }
      : { errors: [{ line: 0, message: "the layout has no boxes" }] };
  }
  const made = compile(r.spec);
  if (made.errors !== undefined) {
    for (const e of made.errors) {
      const line = e.line === 0 ? 0 : (r.lines[e.line - 1] as number);
      if (!errors.some((x) => x.line === line)) {
        errors.push({ line, message: e.message });
      }
    }
  }
  if (errors.length > 0) {
    return { errors: errors.sort((x, y) => x.line - y.line) };
  }
  return made;
};

/**
 * ParseLayout reads a layout setting: the JSON of version 2 (text that
 * starts with "{") or the old text. It returns the boxes, or the errors.
 */
export const parseLayout = (text: string): Layout => {
  if (!text.trimStart().startsWith("{")) {
    return textToLayout(text);
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { errors: [{ line: 0, message: "the layout is not valid JSON" }] };
  }
  const r = readSpec(v);
  const l = "errors" in r ? { errors: r.errors } : compile(r.spec);
  if (l.errors === undefined) {
    return l;
  }
  // The line of a JSON layout is the number of its group.
  return {
    errors: l.errors.map((e) =>
      e.line > 0 && !e.message.startsWith("Group ")
        ? { ...e, message: `group ${e.line}: ${e.message}` }
        : e,
    ),
  };
};

/** The taken positions of each box (by box ID) as sorted ranges, both ends included. */
export type Taken = ReadonlyMap<string, readonly (readonly [number, number])[]>;

/**
 * TakenFromSlots makes the taken ranges of a box list from slot names: what
 * kf.c keeps for each box, and what a device builds from its own copies.
 */
export const takenFromSlots = (boxes: readonly Box[], names: Iterable<string>): Taken => {
  const pos = new Map<string, number[]>();
  for (const s of names) {
    const r = resolve(boxes, s.trim());
    // Only the boxes of the layout: a new box has no range here.
    if (r !== null && boxes.includes(r.box)) {
      const list = pos.get(r.box.id) ?? [];
      list.push(r.pos);
      pos.set(r.box.id, list);
    }
  }
  const out = new Map<string, [number, number][]>();
  for (const [id, list] of pos) {
    const ranges: [number, number][] = [];
    for (const p of [...new Set(list)].sort((x, y) => x - y)) {
      const last = ranges[ranges.length - 1];
      if (last !== undefined && last[1] + 1 === p) {
        last[1] = p;
      } else {
        ranges.push([p, p]);
      }
    }
    out.set(id, ranges);
  }
  return out;
};

/**
 * The slots that are in use, and the last slot that an automatic fill gave.
 * `taken` holds more taken positions as ranges per box (what kf.c keeps).
 */
export interface Filled {
  used: ReadonlySet<string>;
  last: string | null;
  taken?: Taken;
}

export type Mode = "append" | "fillGaps" | { reserved: string };

export type Pick = { slot: string; box: Box; newBox: boolean } | { error: string };

const inTaken = (f: Filled, b: Box, pos: number): boolean =>
  (f.taken?.get(b.id) ?? []).some(([from, to]) => pos >= from && pos <= to);

/** Held tells if a position is in use or taken (a blocked one is not). */
const held = (f: Filled, b: Box, pos: number): boolean =>
  f.used.has(slotOf(b, pos)) || inTaken(f, b, pos);

/** Free tells if a position can be given: not blocked, not in use, not taken. */
const free = (f: Filled, b: Box, pos: number): boolean =>
  !isBlocked(b, pos) && !f.used.has(slotOf(b, pos)) && !inTaken(f, b, pos);

const esc = (v: string): string => v.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");

/** The most candidates for a new box that one pick looks at. */
const maxCandidates = 5000;

/**
 * The fill order: the boxes of the layout without the reserved ones, then
 * the new boxes. A new box has the group of the last box of the fill order,
 * its capacity, and the next free index (E6 gives E7). A box with no
 * secondary index counts up its number primary instead; with neither, the
 * layout cannot start a new box. A new box never has slot names of a box
 * of the layout: the index that would make them is skipped.
 */
class Order {
  readonly auto: Box[];
  private readonly base: Box;
  private readonly top: number | null;
  private readonly lead: string;
  private readonly ids: Set<string>;
  /** The new boxes made so far, and the index of each. */
  private readonly made: { box: Box; n: number }[] = [];
  private next = 0;
  private spent = false;

  private readonly layout: readonly Box[];

  constructor(layout: readonly Box[]) {
    this.layout = layout;
    this.auto = layout.filter((b) => !b.reserved);
    this.base = this.auto[this.auto.length - 1] as Box;
    this.ids = new Set(layout.map((b) => b.id));
    const b = this.base;
    this.lead = b.secondary !== null ? `${b.prefix}${b.primary}${b.sep}` : b.prefix;
    if (b.secondary === null && b.primaryNum === null) {
      this.top = null;
    } else {
      // Every box that is named lead + digits + suffix counts, whatever its group.
      const re = new RegExp(`^${esc(this.lead)}(\\d+)${esc(b.suffix)}$`);
      let top = -1;
      for (const x of layout) {
        const m = re.exec(x.id);
        top = Math.max(top, m === null ? -1 : Number(m[1]));
      }
      this.top = top < 0 ? null : top;
    }
    this.next = (this.top ?? 0) + 1;
  }

  private candidate(n: number): Box {
    const b = this.base;
    const made: Box =
      b.secondary !== null
        ? { ...b, secondary: n }
        : { ...b, primaryNum: n, primary: pad(n, b.primaryPad) };
    made.head = headOf(made);
    made.id = `${made.head}${made.suffix}`;
    made.capacity = b.baseCapacity;
    made.blocked = [];
    made.reserved = false;
    return made;
  }

  /** Grow makes new boxes until there are `count`, or no more can be made. */
  private grow(count: number): void {
    const work = { left: workBudget };
    while (this.made.length < count && !this.spent) {
      if (this.next - (this.top ?? 0) > maxCandidates) {
        this.spent = true;
        break;
      }
      const n = this.next++;
      const box = this.candidate(n);
      if (!this.ids.has(box.id) && !this.layout.some((x) => collides(x, box, work) !== false)) {
        this.made.push({ box, n });
      }
    }
  }

  /** At returns the box at index i of the fill order, or null if no box can follow. */
  at(i: number): Box | null {
    if (i < this.auto.length) {
      return this.auto[i] as Box;
    }
    if (this.top === null) {
      return null;
    }
    this.grow(i - this.auto.length + 1);
    return this.made[i - this.auto.length]?.box ?? null;
  }

  /** IndexOfNew returns the index of the new box with the number n, or null. */
  private indexOfNew(n: number): number | null {
    if (this.top === null || n <= this.top || n - this.top > maxCandidates) {
      return null;
    }
    for (;;) {
      const at = this.made.findIndex((m) => m.n === n);
      if (at >= 0) {
        return this.auto.length + at;
      }
      if (this.next > n || this.spent) {
        return null;
      }
      this.grow(this.made.length + 1);
    }
  }

  /** IndexOfId returns the fill index of a box ID that is not in the layout, or null. */
  indexOfId(id: string): { i: number; capacity: number } | null {
    if (this.top === null || this.ids.has(id)) {
      return null;
    }
    const m = new RegExp(`^${esc(this.lead)}(\\d+)${esc(this.base.suffix)}$`).exec(id);
    const i = m === null ? null : this.indexOfNew(Number(m[1]));
    return i === null ? null : { i, capacity: this.base.baseCapacity };
  }

  /** Locate returns the index of the box and the position of a slot, or null. */
  locate(slot: string): { i: number; pos: number } | null {
    for (let i = 0; i < this.auto.length; i++) {
      const pos = posOf(this.auto[i] as Box, slot);
      if (pos !== null) {
        return { i, pos };
      }
    }
    if (this.top === null) {
      return null;
    }
    const b = this.base;
    const w = width({ ...b, capacity: b.baseCapacity });
    const m = new RegExp(`^${esc(this.lead)}(\\d+)(\\d{${w}})${esc(b.suffix)}$`).exec(slot);
    if (m === null || Number(m[2]) >= b.baseCapacity) {
      return null;
    }
    const i = this.indexOfNew(Number(m[1]));
    return i === null ? null : { i, pos: Number(m[2]) };
  }

  /** LocateLoose is locate for a new box, on the folded text of a person (gaps at the joints). */
  locateLoose(text: string): { i: number; pos: number } | null {
    if (this.top === null) {
      return null;
    }
    const b = this.base;
    const w = width({ ...b, capacity: b.baseCapacity });
    // The parts before the new number, each with a gap after it (prefix, primary, sep).
    const parts =
      b.secondary !== null
        ? [
            litRe(b.prefix),
            b.primaryNum === null ? litRe(b.primary) : numRe(b.primaryNum),
            litRe(b.sep),
          ]
        : [litRe(b.prefix)];
    const lead = parts
      .filter((p) => p !== "")
      .map((p) => p + gap)
      .join("");
    const tail = litRe(b.suffix);
    const m = new RegExp(
      `^${lead}(\\d+)${gap}(\\d{${w}})${tail === "" ? "" : gap + tail}${gap}$`,
      "u",
    ).exec(text);
    if (m === null || Number(m[2]) >= b.baseCapacity) {
      return null;
    }
    const i = this.indexOfNew(Number(m[1]));
    return i === null ? null : { i, pos: Number(m[2]) };
  }
}

/**
 * NextSlot picks the slot for a new deck.
 *
 * - append: the slot after filled.last, then the next box of the fill order,
 *   then a new box (E6 gives E7). It does not go back to gaps. It skips a
 *   slot that is in use, taken or blocked. If filled.last is not in the
 *   fill order (a reserved box, free text), it starts after the highest slot
 *   in use or taken. A caller that fills a reserved box does not change
 *   filled.last.
 * - fillGaps: the lowest free slot of the fill order.
 * - { reserved: box }: the slot after the highest slot in use, taken or
 *   blocked of that box.
 *
 * The reserved boxes are never in the automatic fill.
 */
export const nextSlot = (layout: readonly Box[], filled: Filled, mode: Mode): Pick => {
  if (typeof mode === "object") {
    const id = mode.reserved;
    const box = layout.find((b) => b.id === id) ?? layout.find((b) => fold(b.id) === fold(id));
    if (box === undefined) {
      return { error: `box ${id} is not in the layout` };
    }
    // After the highest slot that is in use or taken, then past blocked positions.
    let pos = box.capacity;
    while (pos > 0 && !held(filled, box, pos - 1)) {
      pos--;
    }
    while (pos < box.capacity && !free(filled, box, pos)) {
      pos++;
    }
    if (pos >= box.capacity) {
      return { error: `box ${box.id} is full` };
    }
    return { slot: slotOf(box, pos), box, newBox: false };
  }
  if (layout.every((b) => b.reserved)) {
    return { error: "the layout has no box for the automatic fill" };
  }

  const order = new Order(layout);
  let i = 0;
  let pos = 0;
  if (mode === "append") {
    let start = filled.last === null ? null : order.locate(filled.last);
    if (start === null) {
      const later = (l: { i: number; pos: number }) =>
        start === null || l.i > start.i || (l.i === start.i && l.pos > start.pos);
      for (const s of filled.used) {
        const l = order.locate(s);
        if (l !== null && later(l)) {
          start = l;
        }
      }
      for (const [id, ranges] of filled.taken ?? []) {
        const inLayout = order.auto.findIndex((b) => b.id === id);
        const beyond = inLayout >= 0 ? null : order.indexOfId(id);
        const at = inLayout >= 0 ? inLayout : (beyond?.i ?? -1);
        const cap =
          inLayout >= 0 ? (order.auto[inLayout] as Box).capacity : (beyond?.capacity ?? 0);
        // A stale range past the capacity does not count: clamp it to the box.
        const top = ranges.reduce(
          (m, r) => (r[0] < cap ? Math.max(m, Math.min(r[1], cap - 1)) : m),
          -1,
        );
        if (at >= 0 && top >= 0 && later({ i: at, pos: top })) {
          start = { i: at, pos: top };
        }
      }
    }
    if (start !== null) {
      i = start.i;
      pos = start.pos + 1;
    }
  }
  for (;;) {
    const b = order.at(i);
    if (b === null) {
      return { error: "the layout is full and cannot start a new box" };
    }
    for (; pos < b.capacity; pos++) {
      if (free(filled, b, pos)) {
        return { slot: slotOf(b, pos), box: b, newBox: i >= order.auto.length && pos === 0 };
      }
    }
    i++;
    pos = 0;
  }
};

/**
 * Resolve finds the box (of the layout, or a new box that the fill order
 * would make) and the position of a slot. An exact slot comes first. A text
 * that a person wrote ("c1 24", "C1-24", "C1_24") is read without case,
 * spaces, dashes, underscores and dots; it must give exactly one box and
 * position, or it is ignored.
 */
interface Matcher {
  /** The boxes by the length of their head, then by the head: the exact candidates. */
  exact: Map<number, Map<string, number[]>>;
  /** The same for the squashed head: the candidates of a text that a person wrote. */
  loose: Map<number, Map<string, number[]>>;
  res: (RegExp | undefined)[];
  order: Order | null;
}

const index = (
  boxes: readonly Box[],
  keys: (b: Box) => string[],
): Map<number, Map<string, number[]>> => {
  const out = new Map<number, Map<string, number[]>>();
  boxes.forEach((b, i) => {
    for (const k of keys(b)) {
      const m = out.get(k.length) ?? new Map<string, number[]>();
      const list = m.get(k) ?? [];
      if (!list.includes(i)) {
        list.push(i);
      }
      m.set(k, list);
      out.set(k.length, m);
    }
  });
  return out;
};

/** One matcher for each layout (by its array): the indexes and the new-box order are made once. */
const matchers = new WeakMap<readonly Box[], Matcher>();

const matcherOf = (layout: readonly Box[]): Matcher => {
  let m = matchers.get(layout);
  if (m === undefined) {
    m = {
      exact: index(layout, (b) => [b.head]),
      loose: index(layout, looseKeys),
      res: [],
      order: layout.every((b) => b.reserved) ? null : new Order(layout),
    };
    matchers.set(layout, m);
  }
  return m;
};

const candidates = (idx: Map<number, Map<string, number[]>>, text: string): number[] => {
  const out: number[] = [];
  for (const [len, heads] of idx) {
    out.push(...(heads.get(text.slice(0, len)) ?? []));
  }
  return out;
};

const resolve = (layout: readonly Box[], slot: string): { box: Box; pos: number } | null => {
  const m = matcherOf(layout);
  let first = -1;
  let firstPos = 0;
  for (const i of candidates(m.exact, slot)) {
    const pos = posOf(layout[i] as Box, slot);
    if (pos !== null && (first < 0 || i < first)) {
      first = i;
      firstPos = pos;
    }
  }
  if (first >= 0) {
    return { box: layout[first] as Box, pos: firstPos };
  }
  const exact = m.order?.locate(slot) ?? null;
  const exactBox = exact === null ? null : (m.order?.at(exact.i) ?? null);
  if (exact !== null && exactBox !== null) {
    return { box: exactBox, pos: exact.pos };
  }
  if (slot.length > maxLoose) {
    return null;
  }
  const up = fold(slot.trim());
  const found = new Map<string, { box: Box; pos: number }>();
  for (const i of candidates(m.loose, squash(slot))) {
    const b = layout[i] as Box;
    const hit = (m.res[i] ??= boxRe(b)).exec(up);
    if (hit !== null && Number(hit[1]) < b.capacity) {
      found.set(`${b.id}#${Number(hit[1])}`, { box: b, pos: Number(hit[1]) });
    }
  }
  const at = m.order?.locateLoose(up) ?? null;
  const box = at === null ? null : (m.order?.at(at.i) ?? null);
  if (at !== null && box !== null) {
    found.set(`${box.id}#${at.pos}`, { box, pos: at.pos });
  }
  return found.size === 1 ? ([...found.values()][0] ?? null) : null;
};

/**
 * SplitSlot returns the box ID and the position of a slot, for a box of the
 * layout or a new box that the fill order would make (E7), or null for a slot
 * that the layout cannot split (free text, an old label, a text that fits
 * more than one box). A text that a person typed or imported ("c1 24") is
 * read like "C124".
 */
export const splitSlot = (
  layout: readonly Box[],
  slot: string,
): { box: string; pos: number } | null => {
  const r = resolve(layout, slot);
  return r === null ? null : { box: r.box.id, pos: r.pos };
};

/** CanonicalSlot returns the slot in the form that the scanner writes ("c1 24" gives "C124"), or null. */
export const canonicalSlot = (layout: readonly Box[], text: string): string | null => {
  const r = resolve(layout, text.trim());
  return r === null ? null : slotOf(r.box, r.pos);
};

/** What a person sees of a layout: how many boxes and slots it has, and its groups in short. */
export interface BoxSummary {
  /** The number of boxes. */
  boxes: number;
  /** The number of slots (the capacity of the boxes, without the blocked positions). */
  slots: number;
  groups: {
    /** The IDs of the first two boxes of the group. */
    first: string[];
    /** The IDs of the last two boxes of the group, without those in `first`. */
    last: string[];
    /** The decks in a box of the group (the capacity of the group). */
    perBox: number;
  }[];
}

/**
 * BoxSummary describes a layout for the settings page: the number of boxes and slots, and for each
 * group its first two boxes, its last two boxes and its capacity. It is pure, and it returns null
 * for a layout with errors.
 */
export const boxSummary = (layout: Layout): BoxSummary | null => {
  if (layout.errors !== undefined) {
    return null;
  }
  const groups: BoxSummary["groups"] = layout.spec.groups.map((g) => ({
    first: [],
    last: [],
    perBox: g.capacity,
  }));
  let slots = 0;
  layout.boxes.forEach((b) => {
    // The blocked ranges may touch: count each position once.
    let blocked = 0;
    let end = -1;
    for (const [from, to] of [...b.blocked].sort((x, y) => x[0] - y[0])) {
      const start = Math.max(from, end + 1);
      blocked += Math.max(0, to - start + 1);
      end = Math.max(end, to);
    }
    slots += b.capacity - blocked;
  });
  for (const [i, g] of groups.entries()) {
    const ids = layout.boxes.filter((b) => b.group === i).map((b) => b.id);
    g.first = ids.slice(0, 2);
    g.last = ids.slice(2).slice(-2);
  }
  return { boxes: layout.boxes.length, slots, groups };
};
