/**
 * The box layout and the slot picker (ADR 0002). The user writes the layout
 * as text: one line for a box or a range of boxes, a capacity, and flags.
 *
 *     # boxes   capacity  flags
 *     A1-A2     60        reserved
 *     B1-B2     100
 */

export interface Box {
  /** The box ID: letters and a number, for example "B2". */
  id: string;
  letters: string;
  num: number;
  capacity: number;
  /** A reserved box is not in the automatic fill. */
  reserved: boolean;
}

export interface LineError {
  /** The line number, from 1. 0 is the whole text. */
  line: number;
  message: string;
}

export type Layout =
  | { boxes: Box[]; errors?: undefined }
  | { boxes?: undefined; errors: LineError[] };

/** The most boxes in a layout, so that "A1-A999999" does not make a huge list. */
export const maxBoxes = 1000;

/** The largest capacity of a box, so that a typo does not make a huge list. */
export const maxCapacity = 10_000;

// At most 6 digits: a larger number is a typo, and 2^53 would not end a loop.
const idRe = /^([A-Z]{1,8})(\d{1,6})$/;

/** ParseLayout reads the layout text. It returns the boxes, or the errors with line numbers. */
export const parseLayout = (text: string): Layout => {
  const boxes: Box[] = [];
  const errors: LineError[] = [];
  const seen = new Set<string>();
  const boxLine: number[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const body = (lines[i] ?? "").split("#")[0]?.trim() ?? "";
    if (body === "") {
      continue;
    }
    const err = (message: string) => errors.push({ line, message });
    const [range = "", cap, ...flags] = body.split(/\s+/);
    const ends = range.toUpperCase().split("-");
    if (ends.length > 2) {
      err(`"${range}" is not a box or a range of boxes`);
      continue;
    }
    const a = idRe.exec(ends[0] ?? "");
    const b = ends.length === 2 ? idRe.exec(ends[1] ?? "") : a;
    if (a === null || b === null) {
      err(`"${range}" is not a box ID: use letters and a number, for example B2 or D1-D6`);
      continue;
    }
    const letters = a[1] ?? "";
    const from = Number(a[2]);
    const to = Number(b[2]);
    if (b[1] !== letters) {
      err(`a range needs the same letters on both ends, not "${range}"`);
      continue;
    }
    if (to < from) {
      err(`the range "${range}" goes down`);
      continue;
    }
    if (cap === undefined || !/^\d+$/.test(cap) || Number(cap) < 1 || Number(cap) > maxCapacity) {
      err(`the capacity is missing or is not a number from 1 to ${maxCapacity}`);
      continue;
    }
    const bad = flags.find((f) => f.toLowerCase() !== "reserved");
    if (bad !== undefined) {
      err(`unknown flag "${bad}": the only flag is reserved`);
      continue;
    }
    if (boxes.length + (to - from + 1) > maxBoxes) {
      err(`the layout has more than ${maxBoxes} boxes`);
      continue;
    }
    const capacity = Number(cap);
    const reserved = flags.length > 0;
    let dup = false;
    for (let n = from; n <= to; n++) {
      const id = `${letters}${n}`;
      if (seen.has(id)) {
        err(`box ${id} is already in the layout`);
        dup = true;
        break;
      }
    }
    if (dup) {
      continue;
    }
    for (let n = from; n <= to; n++) {
      const id = `${letters}${n}`;
      seen.add(id);
      boxes.push({ id, letters, num: n, capacity, reserved });
      boxLine.push(line);
    }
  }
  for (let j = 1; j < boxes.length; j++) {
    const b = boxes[j] as Box;
    const a = boxes.slice(0, j).find((x) => collides(x, b) || collides(b, x));
    if (a !== undefined && !errors.some((e) => e.line === boxLine[j])) {
      errors.push({
        line: boxLine[j] as number,
        message: `box ${b.id} and box ${a.id} would have the same slot names`,
      });
    }
  }
  if (errors.length > 0) {
    return { errors: errors.sort((x, y) => x.line - y.line) };
  }
  if (boxes.length === 0) {
    return { errors: [{ line: 0, message: "the layout has no boxes" }] };
  }
  return { boxes };
};

/** Width is the number of digits of a position: the digits of capacity - 1, at least 2. */
const width = (b: Box): number => Math.max(2, String(b.capacity - 1).length);

/** SlotOf is the slot of a position in a box: "B2" and 15 make "B215". */
export const slotOf = (b: Box, pos: number): string =>
  `${b.id}${String(pos).padStart(width(b), "0")}`;

/** Slots lists all slots of a box in order. */
export const slots = (b: Box): string[] =>
  Array.from({ length: b.capacity }, (_, i) => slotOf(b, i));

/**
 * Collides tells if a box a and a box b with the same letters can have the
 * same slot name: "B1" with capacity 1000 and "B10" with capacity 100 both
 * have "B1050". The ID of b is the ID of a plus the digits s, and then a
 * position of a is s and a position of b.
 */
const collides = (a: Box, b: Box): boolean => {
  if (a.letters !== b.letters || b.id.length <= a.id.length || !b.id.startsWith(a.id)) {
    return false;
  }
  const s = b.id.slice(a.id.length);
  return width(a) === s.length + width(b) && Number(s) * 10 ** width(b) < a.capacity;
};

/** The slots that are in use, and the last slot that an automatic fill gave. */
export interface Filled {
  used: ReadonlySet<string>;
  last: string | null;
}

export type Mode = "append" | "fillGaps" | { reserved: string };

export type Pick = { slot: string; box: Box; newBox: boolean } | { error: string };

/**
 * The fill order: the boxes of the layout without the reserved ones, then
 * the new boxes. A new box has the letters and the capacity of the last box
 * of the fill order and the next free number (E6 gives E7).
 */
class Order {
  readonly auto: Box[];
  private readonly base: Box;
  private readonly top: number;

  constructor(layout: readonly Box[]) {
    this.auto = layout.filter((b) => !b.reserved);
    this.base = this.auto[this.auto.length - 1] as Box;
    this.top = Math.max(...layout.filter((b) => b.letters === this.base.letters).map((b) => b.num));
  }

  /** At returns the box at index i of the fill order. */
  at(i: number): Box {
    if (i < this.auto.length) {
      return this.auto[i] as Box;
    }
    const num = this.top + (i - this.auto.length) + 1;
    return { ...this.base, num, id: `${this.base.letters}${num}`, reserved: false };
  }

  /** Locate returns the index of the box and the position of a slot, or null. */
  locate(slot: string): { i: number; pos: number } | null {
    for (let i = 0; i < this.auto.length; i++) {
      const b = this.auto[i] as Box;
      const rest = slot.slice(b.id.length);
      if (slot.startsWith(b.id) && rest.length === width(b) && /^\d+$/.test(rest)) {
        const pos = Number(rest);
        if (pos < b.capacity) {
          return { i, pos };
        }
      }
    }
    const w = width(this.base);
    const m = new RegExp(`^${this.base.letters}(\\d+)(\\d{${w}})$`).exec(slot);
    const num = m === null ? 0 : Number(m[1]);
    if (m !== null && num > this.top && Number(m[2]) < this.base.capacity) {
      return { i: this.auto.length + (num - this.top) - 1, pos: Number(m[2]) };
    }
    return null;
  }
}

/**
 * NextSlot picks the slot for a new deck.
 *
 * - append: the slot after filled.last, then the next box of the fill order,
 *   then a new box (E6 gives E7). It does not go back to gaps. It skips a
 *   slot that is in use. If filled.last is not in the fill order (a reserved
 *   box, free text), it starts after the highest slot in use. A caller that
 *   fills a reserved box does not change filled.last.
 * - fillGaps: the lowest free slot of the fill order.
 * - { reserved: box }: the slot after the highest slot in use of that box.
 *
 * The reserved boxes are never in the automatic fill.
 */
export const nextSlot = (layout: readonly Box[], filled: Filled, mode: Mode): Pick => {
  if (typeof mode === "object") {
    const id = mode.reserved.toUpperCase();
    const box = layout.find((b) => b.id === id);
    if (box === undefined) {
      return { error: `box ${id} is not in the layout` };
    }
    let pos = box.capacity;
    while (pos > 0 && !filled.used.has(slotOf(box, pos - 1))) {
      pos--;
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
    const at = filled.last === null ? null : order.locate(filled.last);
    let start = at;
    if (start === null) {
      for (const s of filled.used) {
        const l = order.locate(s);
        if (
          l !== null &&
          (start === null || l.i > start.i || (l.i === start.i && l.pos > start.pos))
        ) {
          start = l;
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
    for (; pos < b.capacity; pos++) {
      const slot = slotOf(b, pos);
      if (!filled.used.has(slot)) {
        return { slot, box: b, newBox: i >= order.auto.length && pos === 0 };
      }
    }
    i++;
    pos = 0;
  }
};
