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

const idRe = /^([A-Z]+)(\d+)$/;

/** ParseLayout reads the layout text. It returns the boxes, or the errors with line numbers. */
export const parseLayout = (text: string): Layout => {
  const boxes: Box[] = [];
  const errors: LineError[] = [];
  const seen = new Set<string>();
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
    if (cap === undefined || !/^\d+$/.test(cap) || Number(cap) < 1) {
      err("the capacity is missing or is not a number above 0");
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
    }
  }
  if (errors.length > 0) {
    return { errors };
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

/** The slots that are in use, and the last slot that an automatic fill gave. */
export interface Filled {
  used: ReadonlySet<string>;
  last: string | null;
}

export type Mode = "append" | "fillGaps" | { reserved: string };

export type Pick = { slot: string; box: Box; newBox: boolean } | { error: string };

/** A box after the end of the layout: the same letters, the next number, the last capacity. */
const extra = (boxes: readonly Box[], k: number): Box => {
  const last = boxes[boxes.length - 1] as Box;
  return { ...last, num: last.num + k, id: `${last.letters}${last.num + k}`, reserved: false };
};

/**
 * NextSlot picks the slot for a new deck.
 *
 * - append: the slot after filled.last, then the next box of the fill order
 *   without the reserved boxes, then a new box (E6 gives E7). It does not go
 *   back to gaps. It skips a slot that is in use.
 * - fillGaps: the lowest free slot of the fill order, without reserved boxes.
 * - { reserved: box }: the slot after the highest slot in use of that box.
 */
export const nextSlot = (layout: readonly Box[], filled: Filled, mode: Mode): Pick => {
  if (layout.length === 0) {
    return { error: "the layout has no boxes" };
  }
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

  const auto = layout.filter((b) => !b.reserved);
  // Position of the start: the box of the last slot and the position after it.
  let boxIdx = 0;
  let pos = 0;
  if (mode === "append" && filled.last !== null) {
    for (let i = 0; i < auto.length; i++) {
      const b = auto[i] as Box;
      for (let p = 0; p < b.capacity; p++) {
        if (slotOf(b, p) === filled.last) {
          boxIdx = i;
          pos = p + 1;
        }
      }
    }
    if (pos === 0) {
      // The last slot is a new box, free text or not in the layout.
      const k = newBoxIndex(layout, filled.last);
      if (k > 0) {
        boxIdx = auto.length + k - 1;
        pos = lastPos(extra(layout, k), filled.last) + 1;
      }
    }
  }
  const inLayout = auto.length;
  for (let guard = 0; guard < maxBoxes * 2 + 100_000; guard++) {
    const k = boxIdx - inLayout;
    const b = boxIdx < inLayout ? (auto[boxIdx] as Box) : extra(layout, k + 1);
    while (pos < b.capacity) {
      const slot = slotOf(b, pos);
      if (!filled.used.has(slot)) {
        return { slot, box: b, newBox: boxIdx >= inLayout && pos === 0 };
      }
      pos++;
    }
    boxIdx++;
    pos = 0;
  }
  return { error: "no free slot found" };
};

/** NewBoxIndex returns k if slot is in the k-th box after the end of the layout, else 0. */
const newBoxIndex = (layout: readonly Box[], slot: string): number => {
  for (let k = 1; k <= maxBoxes; k++) {
    const b = extra(layout, k);
    if (slot.startsWith(b.id) && slot.length === b.id.length + width(b)) {
      return k;
    }
  }
  return 0;
};

const lastPos = (b: Box, slot: string): number => Number(slot.slice(b.id.length));
