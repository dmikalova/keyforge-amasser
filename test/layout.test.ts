import { describe, expect, it } from "vite-plus/test";

import {
  type Box,
  type Filled,
  type LayoutSpec,
  nextSlot,
  parseLayout,
  type Pick,
  boxSummary,
  canonicalSlot,
  slotOf,
  slots,
  splitSlot,
  takenFromSlots,
  textToLayout,
} from "../src/scan/layout.ts";

/** The real layout of the user: the historical ranges, with the sleeved box A1. */
const real: LayoutSpec = {
  v: 2,
  groups: [
    {
      primary: { kind: "letters", from: "A", to: "A" },
      secondary: { from: 1, to: 2 },
      capacity: 100,
      perBox: { A1: 60 },
    },
    {
      primary: { kind: "letters", from: "B", to: "B" },
      secondary: { from: 3, to: 4 },
      capacity: 100,
    },
    {
      primary: { kind: "letters", from: "C", to: "C" },
      secondary: { from: 1, to: 5 },
      capacity: 100,
    },
    {
      primary: { kind: "letters", from: "D", to: "D" },
      secondary: { from: 1, to: 6 },
      capacity: 100,
    },
    {
      primary: { kind: "letters", from: "E", to: "E" },
      secondary: { from: 1, to: 6 },
      capacity: 100,
    },
  ],
};

const boxesOf = (spec: LayoutSpec): Box[] => {
  const l = parseLayout(JSON.stringify(spec));
  expect(l.errors).toBeUndefined();
  return l.boxes ?? [];
};

const errorsOf = (spec: unknown) => parseLayout(JSON.stringify(spec)).errors ?? [];

const filled = (used: string[] = [], last: string | null = null, taken?: Filled["taken"]) =>
  ({ used: new Set(used), last, ...(taken === undefined ? {} : { taken }) }) as Filled;

const slot = (p: Pick): string => ("slot" in p ? p.slot : `error: ${p.error}`);

describe("the layout of the user", () => {
  const boxes = boxesOf(real);
  const box = (id: string) => boxes.find((b) => b.id === id) as Box;

  it("has the historical ranges", () => {
    expect(boxes.map((b) => b.id).join(" ")).toBe(
      "A1 A2 B3 B4 C1 C2 C3 C4 C5 D1 D2 D3 D4 D5 D6 E1 E2 E3 E4 E5 E6",
    );
  });

  it("gives the sleeved box A1 60 slots and the others 100", () => {
    expect(slots(box("A1"))[0]).toBe("A100");
    expect(slots(box("A1")).at(-1)).toBe("A159");
    expect(slots(box("A1"))).toHaveLength(60);
    expect(slots(box("A2"))[0]).toBe("A200");
    expect(slots(box("A2")).at(-1)).toBe("A299");
    expect(slots(box("B3"))[0]).toBe("B300");
    expect(slots(box("D6")).at(-1)).toBe("D699");
  });

  it("fills A1 to its own capacity, then A2, and goes on to B3", () => {
    expect(slot(nextSlot(boxes, filled(), "append"))).toBe("A100");
    expect(slot(nextSlot(boxes, filled(["A159"], "A159"), "append"))).toBe("A200");
    expect(slot(nextSlot(boxes, filled(["A299"], "A299"), "append"))).toBe("B300");
    expect(slot(nextSlot(boxes, filled(["B499"], "B499"), "append"))).toBe("C100");
  });

  it("starts a new box E7 with the capacity of its group", () => {
    const p = nextSlot(boxes, filled(["E699"], "E699"), "append");
    expect(slot(p)).toBe("E700");
    expect("newBox" in p && p.newBox).toBe(true);
    expect("box" in p && p.box.id).toBe("E7");
  });

  it("starts a new box after a sleeved last box with the group capacity", () => {
    const spec: LayoutSpec = {
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 1 },
          capacity: 100,
          perBox: { A1: 3 },
        },
      ],
    };
    const b = boxesOf(spec);
    const p = nextSlot(b, filled(["A102"], "A102"), "append");
    expect(slot(p)).toBe("A200");
    expect(slot(nextSlot(b, filled(["A299"], "A299"), "append"))).toBe("A300");
  });

  it("reserves a group and picks it by ID", () => {
    const spec = structuredClone(real);
    (spec.groups[0] as { reserved?: boolean }).reserved = true;
    const b = boxesOf(spec);
    expect(slot(nextSlot(b, filled(), "append"))).toBe("B300");
    expect(slot(nextSlot(b, filled(["A100", "A101"]), { reserved: "a1" }))).toBe("A102");
    expect(slot(nextSlot(b, filled(["A159"]), { reserved: "A1" }))).toBe("error: box A1 is full");
  });
});

describe("blocked ranges", () => {
  const spec: LayoutSpec = {
    ...real,
    blocked: [
      { box: "A1", from: 0, to: 4 },
      { box: "A1", from: 58, to: 59 },
    ],
  };
  const boxes = boxesOf(spec);

  it("leaves the blocked positions out of the slots", () => {
    const s = slots(boxes[0] as Box);
    expect(s).toHaveLength(53);
    expect(s[0]).toBe("A105");
    expect(s.at(-1)).toBe("A157");
  });

  it("never gives a blocked slot, in append and in fill gaps", () => {
    expect(slot(nextSlot(boxes, filled(), "append"))).toBe("A105");
    expect(slot(nextSlot(boxes, filled(), "fillGaps"))).toBe("A105");
    expect(slot(nextSlot(boxes, filled(["A157"], "A157"), "append"))).toBe("A200");
    expect(slot(nextSlot(boxes, filled(["A105", "A106"]), "fillGaps"))).toBe("A107");
  });

  it("steps past blocked positions in a reserved box", () => {
    const r: LayoutSpec = structuredClone(spec);
    (r.groups[0] as { reserved?: boolean }).reserved = true;
    const b = boxesOf(r);
    expect(slot(nextSlot(b, filled(), { reserved: "A1" }))).toBe("A105");
    // Blocked positions at the end do not make a box with room full.
    const tail: LayoutSpec = {
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 1 },
          capacity: 60,
          reserved: true,
        },
      ],
      blocked: [{ box: "A1", from: 50, to: 59 }],
    };
    const t = boxesOf(tail);
    expect(slot(nextSlot(t, filled(), { reserved: "A1" }))).toBe("A100");
    expect(slot(nextSlot(t, filled(["A149"]), { reserved: "A1" }))).toBe("error: box A1 is full");
    expect(slot(nextSlot(t, filled(["A148"]), { reserved: "A1" }))).toBe("A149");
  });

  it("rejects a blocked range outside the box or on an unknown box", () => {
    expect(errorsOf({ ...real, blocked: [{ box: "A1", from: 50, to: 60 }] })).toHaveLength(1);
    expect(errorsOf({ ...real, blocked: [{ box: "Q9", from: 0, to: 1 }] })).toHaveLength(1);
    expect(errorsOf({ ...real, blocked: [{ box: "A1", from: 5, to: 2 }] })).toHaveLength(1);
  });
});

describe("indexes, prefix and suffix", () => {
  it("pads the secondary index with leading zeros", () => {
    const b = boxesOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "B" },
          secondary: { from: 1, to: 2, leadingZeros: 2 },
          capacity: 100,
        },
      ],
    });
    expect(b.map((x) => x.id)).toEqual(["A01", "A02", "B01", "B02"]);
    expect(slotOf(b[0] as Box, 5)).toBe("A0105");
  });

  it("counts a number primary with leading zeros and no secondary", () => {
    const b = boxesOf({
      v: 2,
      groups: [{ primary: { kind: "numbers", from: 1, to: 2, leadingZeros: 3 }, capacity: 3 }],
    });
    expect(b.map((x) => x.id)).toEqual(["001", "002"]);
    expect(slots(b[1] as Box)).toEqual(["00200", "00201", "00202"]);
    expect(slot(nextSlot(b, filled(["00202"], "00202"), "append"))).toBe("00300");
  });

  it("adds a prefix and a suffix around the slot", () => {
    const b = boxesOf({
      v: 2,
      groups: [
        {
          prefix: "KF-",
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 2 },
          suffix: "-X",
          capacity: 3,
        },
      ],
    });
    expect(b.map((x) => x.id)).toEqual(["KF-A1-X", "KF-A2-X"]);
    expect(slots(b[0] as Box)).toEqual(["KF-A100-X", "KF-A101-X", "KF-A102-X"]);
    expect(slot(nextSlot(b, filled(["KF-A102-X"], "KF-A102-X"), "append"))).toBe("KF-A200-X");
    const p = nextSlot(b, filled(["KF-A202-X"], "KF-A202-X"), "append");
    expect(slot(p)).toBe("KF-A300-X");
    expect("box" in p && p.box.id).toBe("KF-A3-X");
    expect(slot(nextSlot(b, filled(["KF-A300-X"], "KF-A300-X"), "append"))).toBe("KF-A301-X");
  });

  it("makes a letter range with two letters", () => {
    const b = boxesOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "AY", to: "BA" },
          secondary: { from: 1, to: 1 },
          capacity: 2,
        },
      ],
    });
    expect(b.map((x) => x.id)).toEqual(["AY1", "AZ1", "BA1"]);
  });
});

describe("validation", () => {
  const one = (g: object): unknown => ({
    v: 2,
    groups: [{ primary: { kind: "letters", from: "A", to: "A" }, capacity: 10, ...g }],
  });

  it("rejects boxes whose slot names collide", () => {
    const e = errorsOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "B", to: "B" },
          secondary: { from: 1, to: 1 },
          capacity: 1000,
        },
        {
          primary: { kind: "letters", from: "B", to: "B" },
          secondary: { from: 10, to: 10 },
          capacity: 100,
        },
      ],
    });
    expect(e.map((x) => x.line)).toEqual([2]);
    expect(e[0]?.message).toContain("same slot names");
  });

  it("allows a prefix that makes the names differ", () => {
    expect(
      errorsOf({
        v: 2,
        groups: [
          {
            primary: { kind: "letters", from: "B", to: "B" },
            secondary: { from: 1, to: 1 },
            capacity: 1000,
          },
          {
            prefix: "X",
            primary: { kind: "letters", from: "B", to: "B" },
            secondary: { from: 10, to: 10 },
            capacity: 100,
          },
        ],
      }),
    ).toEqual([]);
  });

  it("rejects a box that two groups make", () => {
    const g = { primary: { kind: "letters", from: "A", to: "A" }, secondary: { from: 1, to: 2 } };
    const e = errorsOf({
      v: 2,
      groups: [
        { ...g, capacity: 10 },
        { ...g, secondary: { from: 2, to: 3 }, capacity: 10 },
      ],
    });
    expect(e.map((x) => x.line)).toEqual([2]);
    expect(e[0]?.message).toBe("Group 1 and group 2 overlap at A2");
  });

  it("still rejects the same box ID from groups that do not look alike", () => {
    const e = errorsOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 2 },
          capacity: 10,
        },
        { prefix: "A", primary: { kind: "numbers", from: 1, to: 2 }, capacity: 10 },
      ],
    });
    expect(e[0]?.message).toContain("already in the layout");
  });

  it("rejects a per-box capacity for a box that is not in the group", () => {
    expect(errorsOf(one({ perBox: { Z9: 5 } }))).toHaveLength(1);
    expect(errorsOf(one({ secondary: { from: 1, to: 1 }, perBox: { A1: 0 } }))).toHaveLength(1);
  });

  it("enforces the limits", () => {
    expect(errorsOf(one({ capacity: 10_001 }))).toHaveLength(1);
    expect(errorsOf(one({ capacity: 0 }))).toHaveLength(1);
    expect(errorsOf(one({ capacity: 1.5 }))).toHaveLength(1);
    expect(errorsOf(one({ prefix: "12345678901234567" }))).toHaveLength(1);
    expect(errorsOf(one({ suffix: "a b" }))).toHaveLength(1);
    expect(errorsOf(one({ secondary: { from: 1, to: 1001 } }))).toHaveLength(1);
    expect(errorsOf(one({ secondary: { from: 5, to: 1 } }))).toHaveLength(1);
    expect(errorsOf(one({ secondary: { from: 1, to: 2, leadingZeros: 9 } }))).toHaveLength(1);
    expect(
      errorsOf({
        v: 2,
        groups: [{ primary: { kind: "letters", from: "A", to: "ZZZZZZZZ" }, capacity: 1 }],
      }),
    ).toHaveLength(1);
    expect(
      errorsOf({
        v: 2,
        groups: [{ primary: { kind: "letters", from: "E", to: "A" }, capacity: 1 }],
      }),
    ).toHaveLength(1);
    expect(errorsOf({ v: 2, groups: Array.from({ length: 201 }, () => one({})) })).toHaveLength(1);
    expect(errorsOf({ v: 2, groups: [] })).toEqual([
      { line: 0, message: "the layout has no boxes" },
    ]);
  });

  it("rejects text that is not a layout", () => {
    expect(parseLayout("{ nope").errors?.[0]?.message).toContain("not valid JSON");
    expect(parseLayout('{"v": 1, "groups": []}').errors?.[0]?.line).toBe(0);
    expect(parseLayout('{"v": 2, "groups": [null]}').errors?.[0]?.line).toBe(1);
  });
});

describe("the old text", () => {
  const text = `# boxes  capacity  flags
A1-A2   60        reserved
B1-B2   100
B3      60        reserved   # a comment
B4      100
C1-C5   100
D1-D6   100
E1-E6   100
`;

  it("becomes groups, one for each line", () => {
    const l = textToLayout("A1-A2 60 reserved\nB1-B2 100");
    expect(l.spec).toEqual({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 2 },
          capacity: 60,
          reserved: true,
        },
        {
          primary: { kind: "letters", from: "B", to: "B" },
          secondary: { from: 1, to: 2 },
          capacity: 100,
        },
      ],
    });
  });

  it("gives the same boxes and slots as the JSON that it converts to", () => {
    const old = textToLayout(text);
    expect(old.errors).toBeUndefined();
    const again = parseLayout(JSON.stringify(old.spec));
    expect(again.boxes?.map((b) => [b.id, b.capacity, b.reserved, slots(b)[0]])).toEqual(
      old.boxes?.map((b) => [b.id, b.capacity, b.reserved, slots(b)[0]]),
    );
    expect(again.boxes).toEqual(old.boxes);
  });

  it("keeps the old line numbers for a bad line and for a collision", () => {
    expect(textToLayout("B1 1000\nB10 100").errors?.map((e) => e.line)).toEqual([2]);
    expect(
      textToLayout("A1 60\n\nB1\nC2-C1 10\nD1 10 bogus\nA1 5").errors?.map((e) => e.line),
    ).toEqual([3, 4, 5, 6]);
  });
});

describe("taken ranges", () => {
  const boxes = boxesOf(real);

  it("builds ranges from slot names", () => {
    const t = takenFromSlots(boxes, ["A100", "A101", "A102", "A105", "A200", "Q100", "free text"]);
    expect([...t.entries()]).toEqual([
      [
        "A1",
        [
          [0, 2],
          [5, 5],
        ],
      ],
      ["A2", [[0, 0]]],
    ]);
  });

  it("fills a gap that only the ranges know", () => {
    const taken = new Map<string, [number, number][]>([
      ["A1", [[0, 59]]],
      [
        "A2",
        [
          [0, 4],
          [6, 99],
        ],
      ],
    ]);
    expect(slot(nextSlot(boxes, filled([], null, taken), "fillGaps"))).toBe("A205");
  });

  it("appends after the highest taken position and ignores the gap", () => {
    const taken = new Map<string, [number, number][]>([
      ["A1", [[0, 59]]],
      [
        "A2",
        [
          [0, 4],
          [7, 9],
        ],
      ],
    ]);
    expect(slot(nextSlot(boxes, filled([], null, taken), "append"))).toBe("A210");
    expect(slot(nextSlot(boxes, filled([], "A204", taken), "append"))).toBe("A205");
  });

  it("skips a taken slot when it appends, and lets a freed slot back in", () => {
    const taken = new Map<string, [number, number][]>([["A1", [[0, 9]]]]);
    expect(slot(nextSlot(boxes, filled([], null, taken), "fillGaps"))).toBe("A110");
    // A trade freed A103: kf.c removes it from its range.
    const freed = new Map<string, [number, number][]>([
      [
        "A1",
        [
          [0, 2],
          [4, 9],
        ],
      ],
    ]);
    expect(slot(nextSlot(boxes, filled([], null, freed), "fillGaps"))).toBe("A103");
    expect(slot(nextSlot(boxes, filled([], null, freed), "append"))).toBe("A110");
  });

  it("works with both the set and the ranges", () => {
    const taken = new Map<string, [number, number][]>([["A1", [[0, 9]]]]);
    expect(slot(nextSlot(boxes, filled(["A110"], null, taken), "fillGaps"))).toBe("A111");
  });
});

describe("review fixes", () => {
  it("checks a heavy layout in well under a second", () => {
    // 200 groups with the same heads and different 2-letter suffixes, capacity 10 000.
    const letter = (n: number) => String.fromCharCode(65 + n);
    const groups = Array.from({ length: 200 }, (_, i) => ({
      primary: { kind: "letters" as const, from: "A", to: "E" },
      suffix: `${letter(Math.floor(i / 26))}${letter(i % 26)}`,
      capacity: 10_000,
    }));
    const text = JSON.stringify({ v: 2, groups });
    expect(text.length).toBeLessThan(20_000);
    const t = performance.now();
    const l = parseLayout(text);
    expect(performance.now() - t).toBeLessThan(200);
    expect(l.errors).toBeUndefined();
    expect(l.boxes).toHaveLength(1000);
  });

  it("does not give a new box the slot names of another group", () => {
    const b = boxesOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "E", to: "E" },
          secondary: { from: 1, to: 6 },
          capacity: 1000,
        },
        {
          prefix: "E",
          primary: { kind: "numbers", from: 70, to: 70 },
          capacity: 100,
          reserved: true,
        },
      ],
    });
    const p = nextSlot(b, filled(["E6999"], "E6999"), "append");
    expect(slot(p)).not.toBe("E7000");
    expect("box" in p && p.box.id).toBe("E71");
  });

  it("goes on after a new box of a number layout, not back to its gap", () => {
    const b = boxesOf({
      v: 2,
      groups: [{ primary: { kind: "numbers", from: 1, to: 2 }, capacity: 100 }],
    });
    const used = ["300", "301", "302", "304", "349"].map((x) => x);
    expect(slot(nextSlot(b, filled(used, "349"), "append"))).toBe("350");
    expect(slot(nextSlot(b, filled(used), "append"))).toBe("350");
    expect(slot(nextSlot(b, filled(used), "fillGaps"))).toBe("100");
  });

  it("appends after the taken ranges of a new box", () => {
    const b = boxesOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 2 },
          capacity: 100,
          perBox: { A1: 60 },
        },
        {
          primary: { kind: "letters", from: "B", to: "B" },
          secondary: { from: 3, to: 4 },
          capacity: 100,
        },
      ],
    });
    const taken = new Map<string, [number, number][]>([
      ["A1", [[0, 9]]],
      ["B5", [[0, 5]]],
    ]);
    expect(slot(nextSlot(b, filled([], null, taken), "append"))).toBe("B506");
  });

  it("ignores a stale taken range past the capacity of a box", () => {
    const b = boxesOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 2 },
          capacity: 100,
          perBox: { A1: 60 },
        },
      ],
    });
    const taken = new Map<string, [number, number][]>([
      [
        "A1",
        [
          [0, 9],
          [70, 80],
        ],
      ],
    ]);
    expect(slot(nextSlot(b, filled([], null, taken), "append"))).toBe("A110");
    const clipped = new Map<string, [number, number][]>([["A1", [[50, 80]]]]);
    expect(slot(nextSlot(b, filled([], null, clipped), "append"))).toBe("A200");
  });
});

describe("the separator between primary and secondary", () => {
  const sepSpec = (sep?: string): LayoutSpec => ({
    v: 2,
    groups: [
      {
        prefix: "X",
        primary: { kind: "letters", from: "A", to: "B" },
        secondary: { from: 1, to: 2 },
        ...(sep === undefined ? {} : { sep }),
        suffix: "Z",
        capacity: 100,
      },
    ],
  });

  it("puts sep between the primary and the secondary index", () => {
    const b = boxesOf(sepSpec("-"));
    expect(b.map((x) => x.id)).toEqual(["XA-1Z", "XA-2Z", "XB-1Z", "XB-2Z"]);
    expect(slotOf(b[1] as Box, 7)).toBe("XA-207Z");
    expect(b[0]?.head).toBe("XA-1");
  });

  it("reads a layout without sep as before", () => {
    const b = boxesOf(sepSpec());
    expect(b.map((x) => x.id)).toEqual(["XA1Z", "XA2Z", "XB1Z", "XB2Z"]);
    expect(boxesOf(sepSpec("")).map((x) => x.id)).toEqual(b.map((x) => x.id));
    expect(slotOf(b[0] as Box, 0)).toBe("XA100Z");
  });

  it("takes a separator of 0 to 3 of A-Z 0-9 . _ -", () => {
    expect(errorsOf(sepSpec("._-"))).toEqual([]);
    expect(errorsOf(sepSpec("AB1"))).toEqual([]);
    for (const bad of ["abcd", "a", "/", " ", "A B", "....", 1]) {
      expect(errorsOf(sepSpec(bad as string)).map((e) => e.line)).toEqual([1]);
    }
  });

  it("refuses a sep on a group without a secondary index", () => {
    const e = errorsOf({
      v: 2,
      groups: [{ primary: { kind: "numbers", from: 1, to: 3 }, sep: "-", capacity: 10 }],
    });
    expect(e).toHaveLength(1);
    expect(e[0]?.message).toContain("secondary");
    expect(
      errorsOf({
        v: 2,
        groups: [{ primary: { kind: "numbers", from: 1, to: 3 }, sep: "", capacity: 10 }],
      }),
    ).toEqual([]);
  });

  it("uses box IDs with sep in perBox and blocked", () => {
    const spec = sepSpec("-");
    (spec.groups[0] as { perBox?: Record<string, number> }).perBox = { "XA-1Z": 60 };
    spec.blocked = [{ box: "XB-2Z", from: 0, to: 4 }];
    const b = boxesOf(spec);
    expect(b[0]?.capacity).toBe(60);
    expect(nextSlot(b, filled(["XB-199Z"], "XB-199Z"), "append")).toMatchObject({
      slot: "XB-205Z",
    });
    expect(errorsOf({ ...spec, blocked: [{ box: "XA1Z", from: 0, to: 1 }] })).toHaveLength(1);
  });

  it("finds collisions that the separator makes", () => {
    // "A" + "-" + "1" + "00" equals the box "A-1" of a number-less group with prefix "A-".
    const e = errorsOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 1 },
          sep: "-",
          capacity: 100,
        },
        { prefix: "A-", primary: { kind: "numbers", from: 1, to: 1 }, capacity: 100 },
      ],
    });
    expect(e.map((x) => x.line)).toEqual([2]);
    // Different separators do not collide.
    expect(
      errorsOf({
        v: 2,
        groups: [
          {
            primary: { kind: "letters", from: "A", to: "A" },
            secondary: { from: 1, to: 1 },
            sep: "-",
            capacity: 100,
          },
          {
            primary: { kind: "letters", from: "A", to: "A" },
            secondary: { from: 1, to: 1 },
            sep: ".",
            capacity: 100,
          },
        ],
      }),
    ).toEqual([]);
  });

  it("makes a new box after the last one with the separator (E-7 after E-6)", () => {
    const b = boxesOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "E", to: "E" },
          secondary: { from: 1, to: 6 },
          sep: "-",
          capacity: 100,
        },
      ],
    });
    const p = nextSlot(b, filled(["E-699"], "E-699"), "append");
    expect(slot(p)).toBe("E-700");
    expect("box" in p && p.box.id).toBe("E-7");
    expect(splitSlot(b, "E-703")).toEqual({ box: "E-7", pos: 3 });
    // Without the separator, a person's text still reads the same.
    expect(splitSlot(b, "E703")).toEqual({ box: "E-7", pos: 3 });
  });

  it("stays fast at 1000 boxes with a separator", () => {
    const groups = Array.from({ length: 200 }, (_, i) => ({
      primary: { kind: "letters" as const, from: "A", to: "E" },
      secondary: { from: 1, to: 1 },
      sep: "-",
      suffix: `${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`,
      capacity: 10_000,
    }));
    const t = performance.now();
    const l = parseLayout(JSON.stringify({ v: 2, groups }));
    expect(performance.now() - t).toBeLessThan(200);
    expect(l.errors).toBeUndefined();
    expect(l.boxes).toHaveLength(1000);
    expect(
      errorsOf({
        v: 2,
        groups: [
          {
            primary: { kind: "letters", from: "A", to: "Z" },
            secondary: { from: 1, to: 50 },
            sep: "-",
            capacity: 10,
          },
        ],
      })[0]?.message,
    ).toContain("1000 boxes");
  });
});

describe("a primary index without a kind", () => {
  const one = (primary: unknown) =>
    parseLayout(JSON.stringify({ v: 2, groups: [{ primary, capacity: 100 }] }));

  it("takes letters from two strings and numbers from two numbers", () => {
    expect(one({ from: "A", to: "C" }).boxes?.map((b) => b.id)).toEqual(["A", "B", "C"]);
    const n = one({ from: 1, to: 3, leadingZeros: 2 });
    expect(n.boxes?.map((b) => b.id)).toEqual(["01", "02", "03"]);
    expect(n.spec?.groups[0]?.primary.kind).toBe("numbers");
    expect(one({ from: "A", to: "C" }).spec?.groups[0]?.primary.kind).toBe("letters");
  });

  it("refuses a range that does not say what it is", () => {
    for (const p of [{ from: "A", to: 3 }, {}, { kind: "roman", from: 1, to: 2 }]) {
      expect(one(p).errors).toHaveLength(1);
    }
    expect(one({ kind: "letters", from: 1, to: 2 }).errors).toHaveLength(1);
  });

  it("keeps a kind that is given", () => {
    expect(one({ kind: "letters", from: "A", to: "B" }).boxes).toHaveLength(2);
  });
});

describe("a slot that a person wrote", () => {
  const b = boxesOf(real);
  const at = (t: string) => splitSlot(b, t);

  it("reads spaces, dashes, underscores, dots and case like the exact slot", () => {
    for (const t of ["C124", "C1 24", "c1-24", "C1_24", "c1.24", "  C1  24 ", "c 1 _ 24"]) {
      expect(at(t)).toEqual({ box: "C1", pos: 24 });
      expect(canonicalSlot(b, t)).toBe("C124");
    }
    expect(at("D600")).toEqual({ box: "D6", pos: 0 });
    expect(at("A159")).toEqual({ box: "A1", pos: 59 });
  });

  it("does no arithmetic on the digits", () => {
    expect(at("C1 5")).toBeNull();
    expect(at("C1 024")).toBeNull();
    expect(at("C1 100")).toBeNull();
    // The sleeved box A1 has 60 positions.
    expect(at("A1 60")).toBeNull();
    expect(at("A1 07")).toEqual({ box: "A1", pos: 7 });
  });

  it("ignores free text and what does not fit", () => {
    for (const t of ["", "shelf", "Box 3", "C1 24 x", "Z9 01", "C1 2x", "x".repeat(100)]) {
      expect(at(t)).toBeNull();
    }
  });

  it("reads a new box after the last one (E7)", () => {
    expect(at("e 7 03")).toEqual({ box: "E7", pos: 3 });
  });

  it("finds the slots of prefix, suffix and separator groups", () => {
    const g = boxesOf({
      v: 2,
      groups: [
        {
          prefix: "SH-",
          primary: { kind: "letters", from: "A", to: "B" },
          secondary: { from: 1, to: 3 },
          sep: ".",
          suffix: "-X",
          capacity: 100,
        },
      ],
    });
    // The box A.2 has the slots "SH-A.205-X".
    expect(g.find((x) => x.id === "SH-A.2-X")).toBeDefined();
    for (const t of ["SH-A.205-X", "sh a 2 05 x", "SHA205X", "sh_a_2_05_x", "SH-A-2 05 X"]) {
      expect(splitSlot(g, t)).toEqual({ box: "SH-A.2-X", pos: 5 });
      expect(canonicalSlot(g, t)).toBe("SH-A.205-X");
    }
    expect(splitSlot(g, "A2 05")).toBeNull();
  });

  it("ignores a text that fits more than one box or position", () => {
    // The box "A-1" and the reserved box "A1" have different exact slots but squash alike.
    const two = boxesOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "A", to: "A" },
          secondary: { from: 1, to: 1 },
          sep: "-",
          capacity: 100,
        },
        {
          prefix: "A",
          primary: { kind: "numbers", from: 1, to: 1 },
          suffix: "",
          capacity: 100,
          reserved: true,
        },
      ],
    });
    // Exact slots differ ("A-101" and "A101" are not the same text) but both squash to "A101".
    expect(splitSlot(two, "A-101")).toEqual({ box: "A-1", pos: 1 });
    expect(splitSlot(two, "A101")).not.toBeNull();
    expect(splitSlot(two, "a.1.01")).toBeNull();
  });

  it("marks the slot as taken for the picker", () => {
    const taken = takenFromSlots(b, ["C1 24", "c1-25", "D6_00", "nonsense", "C1 24"]);
    expect(taken.get("C1")).toEqual([[24, 25]]);
    expect(taken.get("D6")).toEqual([[0, 0]]);
    const p = nextSlot(b, filled(["C124"], "C124"), "append");
    expect(slot(p)).toBe("C125");
  });
});

describe("a slot that a person wrote: separators only between the parts", () => {
  const nums = boxesOf({
    v: 2,
    groups: [{ primary: { kind: "numbers", from: 1, to: 20 }, capacity: 100 }],
  });
  const letters = boxesOf({
    v: 2,
    groups: [
      {
        primary: { kind: "letters", from: "A", to: "A" },
        secondary: { from: 1, to: 12 },
        capacity: 100,
      },
    ],
  });

  it("does not join digits across a space: A10 5 is no slot of A1", () => {
    expect(splitSlot(letters, "A10 5")).toBeNull();
    expect(splitSlot(letters, "A1 05")).toEqual({ box: "A1", pos: 5 });
    expect(splitSlot(letters, "A10 05")).toEqual({ box: "A10", pos: 5 });
    expect(splitSlot(letters, "A1 0 5")).toBeNull();
    expect(splitSlot(letters, "A 1 05")).toEqual({ box: "A1", pos: 5 });
    expect(canonicalSlot(letters, "a-1-05")).toBe("A105");
    expect(takenFromSlots(letters, ["A10 5"]).size).toBe(0);
  });

  it("reads number boxes with a gap at the joint only", () => {
    expect(splitSlot(nums, "12-05")).toEqual({ box: "12", pos: 5 });
    expect(splitSlot(nums, "1.50")).toEqual({ box: "1", pos: 50 });
    expect(splitSlot(nums, "1 2 05")).toBeNull();
    expect(splitSlot(nums, "1.2.05")).toBeNull();
    expect(splitSlot(nums, "1 5 0")).toBeNull();
  });

  it("keeps the new box (E7) rule: a gap at the joint, digits together", () => {
    const e = boxesOf({
      v: 2,
      groups: [
        {
          primary: { kind: "letters", from: "E", to: "E" },
          secondary: { from: 1, to: 6 },
          capacity: 100,
        },
      ],
    });
    expect(splitSlot(e, "e 7 03")).toEqual({ box: "E7", pos: 3 });
    expect(splitSlot(e, "E7-03")).toEqual({ box: "E7", pos: 3 });
    expect(splitSlot(e, "E7 0 3")).toBeNull();
    expect(splitSlot(e, "E70 3")).toBeNull();
  });

  it("is not much slower than the exact read on 1000 boxes and 20 000 texts", () => {
    const groups = [
      {
        primary: { kind: "letters" as const, from: "A", to: "Y" },
        secondary: { from: 1, to: 40 },
        sep: "-",
        capacity: 100,
      },
    ];
    const big = boxesOf({ v: 2, groups });
    expect(big).toHaveLength(1000);
    const texts = Array.from(
      { length: 20_000 },
      (_, i) =>
        `${String.fromCharCode(65 + (i % 25))}-${1 + (i % 40)}${String(i % 100).padStart(2, "0")}`,
    );
    const t0 = performance.now();
    let hits = 0;
    for (const t of texts) {
      if (splitSlot(big, t) !== null) {
        hits++;
      }
    }
    const exact = performance.now() - t0;
    const loose = texts.map((t) => t.toLowerCase().replace("-", " "));
    const t1 = performance.now();
    let hits2 = 0;
    for (const t of loose) {
      if (splitSlot(big, t) !== null) {
        hits2++;
      }
    }
    const tolerant = performance.now() - t1;
    expect(hits).toBe(20_000);
    expect(hits2).toBe(20_000);
    // Each text looks at the few boxes with its head, not at all 1000.
    expect(exact).toBeLessThan(1000);
    expect(tolerant).toBeLessThan(1500);
  });
});

describe("a typed slot with leading zeros and a prefix", () => {
  const zeros = boxesOf({
    v: 2,
    groups: [{ primary: { kind: "numbers", from: 1, to: 3, leadingZeros: 2 }, capacity: 100 }],
  });

  it("reads the unpadded number of a padded box, like a new box", () => {
    expect(splitSlot(zeros, "0105")).toEqual({ box: "01", pos: 5 });
    expect(splitSlot(zeros, "1 05")).toEqual({ box: "01", pos: 5 });
    expect(splitSlot(zeros, "01-05")).toEqual({ box: "01", pos: 5 });
    expect(splitSlot(zeros, "3.99")).toEqual({ box: "03", pos: 99 });
    // A new box after the last one.
    expect(splitSlot(zeros, "4 05")).toEqual({ box: "04", pos: 5 });
    expect(splitSlot(zeros, "04-05")).toEqual({ box: "04", pos: 5 });
    expect(splitSlot(zeros, "1 0 5")).toBeNull();
  });

  it("marks such a text as taken, so that the pick does not give its slot", () => {
    const taken = takenFromSlots(zeros, ["1 05"]);
    expect(taken.get("01")).toEqual([[5, 5]]);
    expect(slot(nextSlot(zeros, filled(["0105"], "0104"), "append"))).toBe("0106");
    expect(canonicalSlot(zeros, "1 05")).toBe("0105");
  });

  it("reads a secondary index with leading zeros, and a prefix with a separator", () => {
    const b = boxesOf({
      v: 2,
      groups: [
        {
          prefix: "K",
          primary: { kind: "numbers", from: 1, to: 6, leadingZeros: 2 },
          secondary: { from: 1, to: 6, leadingZeros: 2 },
          sep: "-",
          capacity: 100,
        },
      ],
    });
    expect(b[0]?.id).toBe("K01-01");
    expect(splitSlot(b, "K 1 1 05")).toEqual({ box: "K01-01", pos: 5 });
    expect(splitSlot(b, "K01-01-05")).toEqual({ box: "K01-01", pos: 5 });
    // New boxes after the last one (K06-07): every gap, with and without the zeros.
    expect(splitSlot(b, "K 6 7 05")).toEqual({ box: "K06-07", pos: 5 });
    expect(splitSlot(b, "K 6 6 05")).toEqual({ box: "K06-06", pos: 5 });
    expect(splitSlot(b, "K06-0705")).toEqual({ box: "K06-07", pos: 5 });
    expect(splitSlot(b, "K 6 7 0 5")).toBeNull();
  });
});

describe("layout rules of scan round 3 (H)", () => {
  const made = (g: Record<string, unknown>) =>
    parseLayout(JSON.stringify({ v: 2, groups: [{ capacity: 10, ...g }] }));
  const num = (from: number, extra: Record<string, unknown> = {}) =>
    made({ primary: { kind: "numbers", from, to: null }, ...extra });

  it("takes any Unicode prefix up to 16 characters, as typed", () => {
    const l = made({ prefix: "Box 🎲", primary: { kind: "letters", from: "A", to: "B" } });
    expect(l.boxes?.map((b) => b.id)).toEqual(["Box 🎲A", "Box 🎲B"]);
    expect(l.spec?.groups[0]?.prefix).toBe("Box 🎲");
    const long = "🎲".repeat(16);
    expect(made({ prefix: long, primary: { kind: "letters", from: "A", to: "A" } }).errors).toBe(
      undefined,
    );
    expect(
      made({ prefix: `${long}🎲`, primary: { kind: "letters", from: "A", to: "A" } }).errors,
    ).toHaveLength(1);
  });

  it("keeps the joiner and the variation selector, and strips the invisible ones", () => {
    const family = "👨\u200D👩\u200D👧";
    const heart = "❤\uFE0F";
    const dirty = `\u0007\u202E\u200B${family}${heart}\u2066 x\uFEFF`;
    const l = made({ prefix: dirty, primary: { kind: "letters", from: "A", to: "A" } });
    expect(l.spec?.groups[0]?.prefix).toBe(`${family}${heart} x`);
  });

  it("does not uppercase or trim the prefix", () => {
    const l = made({ prefix: " shelf ", primary: { kind: "letters", from: "A", to: "A" } });
    expect(l.spec?.groups[0]?.prefix).toBe(" shelf ");
    expect(l.boxes?.[0]?.id).toBe(" shelf A");
    expect(slotOf(l.boxes?.[0] as Box, 3)).toBe(" shelf A03");
  });

  it("matches what a person types without regard to case, for any script", () => {
    const l = made({
      prefix: "Ärger ",
      primary: { kind: "letters", from: "A", to: "B" },
      secondary: { from: 1, to: 2 },
      capacity: 100,
    });
    const boxes = l.boxes as Box[];
    expect(splitSlot(boxes, "ärger b2 05")).toEqual({ box: "Ärger B2", pos: 5 });
    expect(splitSlot(boxes, "ÄRGER B2 05")).toEqual({ box: "Ärger B2", pos: 5 });
    expect(canonicalSlot(boxes, "ärger-a1-07")).toBe("Ärger A107");
    const greek = made({ prefix: "Κουτί ", primary: { kind: "numbers", from: 1, to: 3 } });
    expect(splitSlot(greek.boxes as Box[], "κουτί 2 05")).toEqual({ box: "Κουτί 2", pos: 5 });
  });

  it("fills an empty end of the range", () => {
    expect(num(4).boxes?.map((b) => b.id)).toEqual(["4", "5", "6", "7", "8", "9", "10"]);
    expect(num(32).boxes).toHaveLength(9);
    expect(num(156).boxes?.at(-1)?.id).toBe("160");
    expect(num(10).boxes?.at(-1)?.id).toBe("20");
    expect(
      made({ primary: { kind: "letters", from: "X", to: "" } }).boxes?.map((b) => b.id),
    ).toEqual(["X", "Y", "Z"]);
    const two = made({ primary: { from: "AX", to: "" } }).boxes;
    expect([two?.[0]?.id, two?.at(-1)?.id]).toEqual(["AX", "ZZ"]);
    const sec = made({
      primary: { kind: "letters", from: "A", to: "A" },
      secondary: { from: 7, to: null },
    });
    expect(sec.boxes?.map((b) => b.id)).toEqual(["A7", "A8", "A9", "A10"]);
  });

  it("does not change an explicit end", () => {
    expect(made({ primary: { kind: "numbers", from: 4, to: 5 } }).boxes).toHaveLength(2);
    expect(made({ primary: { kind: "letters", from: "A", to: "C" } }).boxes).toHaveLength(3);
    expect(
      made({
        primary: { kind: "letters", from: "A", to: "A" },
        secondary: { from: 1, to: 3 },
      }).boxes,
    ).toHaveLength(3);
  });

  it("keeps the suffix of an old layout working", () => {
    const l = made({
      primary: { kind: "letters", from: "A", to: "A" },
      secondary: { from: 1, to: 1 },
      suffix: "-X",
    });
    expect(l.boxes?.[0]?.id).toBe("A1-X");
    expect(splitSlot(l.boxes as Box[], "a1 03 x")).toEqual({ box: "A1-X", pos: 3 });
  });

  it("names the groups that overlap", () => {
    const g = (from: number, to: number) => ({
      primary: { kind: "letters", from: "A", to: "A" },
      secondary: { from, to },
      capacity: 10,
    });
    const e = parseLayout(JSON.stringify({ v: 2, groups: [g(1, 5), g(3, 9)] })).errors;
    expect(e).toEqual([{ line: 2, message: "Group 1 and group 2 overlap at A3-A5" }]);
    const three = parseLayout(JSON.stringify({ v: 2, groups: [g(1, 2), g(5, 6), g(6, 8)] })).errors;
    expect(three?.[0]?.message).toBe("Group 2 and group 3 overlap at A6");
    const p = (from: string, to: string) => ({
      primary: { kind: "letters", from, to },
      capacity: 10,
    });
    expect(
      parseLayout(JSON.stringify({ v: 2, groups: [p("A", "E"), p("D", "F")] })).errors?.[0]
        ?.message,
    ).toBe("Group 1 and group 2 overlap at D-E");
  });

  it("does not call groups that only look alike overlapping", () => {
    const g = (prefix: string, from: number, to: number) => ({
      prefix,
      primary: { kind: "letters", from: "A", to: "A" },
      secondary: { from, to },
      capacity: 10,
    });
    expect(
      parseLayout(JSON.stringify({ v: 2, groups: [g("", 1, 5), g("", 6, 9), g("x", 1, 9)] }))
        .errors,
    ).toBeUndefined();
  });

  it("summarises a layout", () => {
    const l = parseLayout(
      JSON.stringify({
        v: 2,
        groups: [
          {
            primary: { kind: "letters", from: "A", to: "A" },
            secondary: { from: 1, to: 5 },
            capacity: 100,
          },
          { primary: { kind: "letters", from: "S", to: "S" }, capacity: 40 },
        ],
        blocked: [
          { box: "A1", from: 0, to: 9 },
          { box: "A1", from: 5, to: 14 },
        ],
      }),
    );
    expect(boxSummary(l)).toEqual({
      boxes: 6,
      slots: 5 * 100 - 15 + 40,
      groups: [
        { first: ["A1", "A2"], last: ["A4", "A5"], perBox: 100 },
        { first: ["S"], last: [], perBox: 40 },
      ],
    });
    expect(boxSummary(parseLayout("{"))).toBeNull();
  });
});

describe("prefixes that differ only in case (review)", () => {
  const g = (prefix: string, from: number, to: number) => ({
    prefix,
    primary: { kind: "letters", from: "A", to: "A" },
    secondary: { from, to },
    capacity: 10,
  });
  it("refuses them when their boxes overlap", () => {
    const e = parseLayout(JSON.stringify({ v: 2, groups: [g("a", 1, 3), g("A", 2, 5)] })).errors;
    expect(e?.[0]?.message).toBe("Group 1 and group 2 overlap at aA2-aA3");
  });
  it("refuses the same box ID in another case, and allows ranges that do not meet", () => {
    const one = (prefix: string) => ({
      prefix,
      primary: { kind: "numbers", from: 1, to: 1 },
      capacity: 10,
    });
    const e = parseLayout(JSON.stringify({ v: 2, groups: [one("é"), one("É")] })).errors;
    expect(e?.[0]?.message).toContain("overlap");
    expect(
      parseLayout(JSON.stringify({ v: 2, groups: [g("a", 1, 3), g("A", 4, 5)] })).errors,
    ).toBeUndefined();
  });
});

describe("line separators in a prefix (review)", () => {
  it("strips U+2028 and U+2029, and keeps a family emoji that the import accepts", () => {
    const family = "👨\u200D👩\u200D👧";
    const l = parseLayout(
      JSON.stringify({
        v: 2,
        groups: [
          {
            prefix: `${family}\u2028\u2029 `,
            primary: { kind: "letters", from: "A", to: "A" },
            capacity: 10,
          },
        ],
      }),
    );
    expect(l.spec?.groups[0]?.prefix).toBe(`${family} `);
    expect(l.boxes?.[0]?.id).toBe(`${family} A`);
  });
});

describe("collisions fold case (review)", () => {
  const grp = (prefix: string, n: number, capacity: number) => ({
    prefix,
    primary: { kind: "numbers", from: n, to: n },
    capacity,
  });
  it("refuses boxes whose slots meet in another case, in both orders", () => {
    for (const groups of [
      [grp("x", 1, 1000), grp("X", 10, 100)],
      [grp("X", 10, 100), grp("x", 1, 1000)],
    ]) {
      const e = parseLayout(JSON.stringify({ v: 2, groups })).errors;
      expect(e?.[0]?.message).toContain("would have the same slot names");
    }
  });
  it("still accepts case variants whose slots do not meet", () => {
    expect(
      parseLayout(JSON.stringify({ v: 2, groups: [grp("x", 1, 100), grp("X", 2, 100)] })).errors,
    ).toBeUndefined();
  });
});
