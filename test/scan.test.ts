import { describe, expect, it } from "vite-plus/test";

import { AuthError } from "../src/http.ts";
import { Mv } from "../src/sites/mv.ts";
import { codeHash, parseScan, RepeatFilter } from "../src/scan/code.ts";
import {
  type Box,
  type Filled,
  nextSlot,
  parseLayout,
  type Pick,
  slotOf,
  slots,
} from "../src/scan/layout.ts";

const code = "48G8C-4W793-7VMQH";

const mvWith = (answer: () => Response | Promise<Response>) => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const mv = new Mv((url, init) => {
    seen.push({ url, init });
    return Promise.resolve(answer());
  });
  return { mv, seen };
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const owned = "This deck is already in your collection.";
const claimed = "Master Vault Deck ownership of this deck is claimed by another user.";

describe("Mv.register", () => {
  it("returns the UUID of a 201 and sends the code to MV", async () => {
    const { mv, seen } = mvWith(() => json(201, { data: { id: "uuid-1", name: "x" } }));
    expect(await mv.register("tok", code)).toEqual({ kind: "owned", deckId: "uuid-1", name: "x" });
    expect(seen[0]?.url).toBe("https://www.keyforgegame.com/api/decks/v2/");
    expect(seen[0]?.init?.body).toBe(JSON.stringify({ code }));
    const h = seen[0]?.init?.headers as Record<string, string>;
    expect(h["x-authorization"]).toBe("Token tok");
  });

  it("maps the two known 409 texts", async () => {
    expect(await mvWith(() => json(409, { detail: owned })).mv.register("t", code)).toEqual({
      kind: "owned",
      deckId: null,
    });
    expect(await mvWith(() => json(409, { detail: claimed })).mv.register("t", code)).toEqual({
      kind: "claimed",
    });
  });

  it("makes an unknown 409 text an error", async () => {
    expect(await mvWith(() => json(409, { detail: "new text" })).mv.register("t", code)).toEqual({
      kind: "error",
      status: 409,
      retryAfterMs: null,
    });
  });

  it("makes 400 and 404 invalid", async () => {
    for (const status of [400, 404]) {
      expect(await mvWith(() => json(status, {})).mv.register("t", code)).toEqual({
        kind: "invalid",
        status,
      });
    }
  });

  it("reads Retry-After of a 429", async () => {
    const a = mvWith(() => json(429, {}, { "retry-after": "7" }));
    expect(await a.mv.register("t", code)).toEqual({
      kind: "error",
      status: 429,
      retryAfterMs: 7000,
    });
    const b = mvWith(() => json(429, {}));
    expect(await b.mv.register("t", code)).toEqual({
      kind: "error",
      status: 429,
      retryAfterMs: null,
    });
  });

  it("makes a 5xx and a network error an error", async () => {
    expect(await mvWith(() => json(503, {})).mv.register("t", code)).toEqual({
      kind: "error",
      status: 503,
      retryAfterMs: null,
    });
    const net = mvWith(() => Promise.reject(new TypeError(`failed ${code}`)));
    expect(await net.mv.register("t", code)).toEqual({
      kind: "error",
      status: null,
      retryAfterMs: null,
    });
  });

  it("throws AuthError for a 401 without the code in the message", async () => {
    const err = await mvWith(() => json(401, {}))
      .mv.register("t", code)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(String((err as Error).message)).not.toContain(code);
  });
});

describe("Mv.deckIdForCode", () => {
  it("returns the UUID, or null for a 404", async () => {
    const a = mvWith(() => json(200, { data: { id: "uuid-2" } }));
    expect(await a.mv.deckIdForCode(code)).toBe("uuid-2");
    expect(a.seen[0]?.url).toBe(`https://www.keyforgegame.com/api/decks/codes/${code}/`);
    expect(await mvWith(() => json(404, {})).mv.deckIdForCode(code)).toBeNull();
  });

  it("never holds the code in an error", async () => {
    for (const answer of [
      () => json(500, {}),
      () => json(401, {}),
      () => Promise.reject(new TypeError(`failed https://x/${code}/`)),
    ]) {
      const err = await mvWith(answer)
        .mv.deckIdForCode(code)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).not.toContain(code);
      expect(JSON.stringify(err)).not.toContain(code);
      expect((err as { url?: string }).url ?? "").not.toContain(code);
    }
  });
});

describe("parseScan", () => {
  it("reads each QR form", () => {
    expect(parseScan(code)).toEqual({ kind: "code", code });
    expect(parseScan(`https://decksofkeyforge.com/qr/${code}`)).toEqual({ kind: "code", code });
    expect(parseScan(`https://www.keyforgegame.com/qr/${code}\n`)).toEqual({ kind: "code", code });
    expect(parseScan("C-JG489-VXR3Q-RG8H6")).toEqual({ kind: "clone", code: "JG489-VXR3Q-RG8H6" });
    expect(
      parseScan("https://www.keyforgegame.com/deck-details/8E1F2A3B-0000-4000-8000-123456789ABC"),
    ).toEqual({ kind: "deck", deckId: "8e1f2a3b-0000-4000-8000-123456789abc" });
  });

  it("makes a lowercase code uppercase", () => {
    expect(parseScan("  48g8c-4w793-7vmqh ")).toEqual({ kind: "code", code });
    expect(parseScan("c-jg489-vxr3q-rg8h6")).toEqual({ kind: "clone", code: "JG489-VXR3Q-RG8H6" });
  });

  it("returns unknown for junk", () => {
    for (const t of ["", "hello", "48G8C-4W793", "https://example.com/x"]) {
      expect(parseScan(t)).toEqual({ kind: "unknown" });
    }
  });
});

describe("codeHash", () => {
  it("matches a fixed vector", async () => {
    expect(await codeHash(code)).toBe(
      "ce38f5c3bcc7d1f1171b490a6fab26bee2308ac3e6d872c2b0a5577e7e35cb1d",
    );
    expect(await codeHash(code.toLowerCase())).toBe(await codeHash(code));
  });
});

describe("RepeatFilter", () => {
  it("ignores the same scan for 3 s and restarts the window", () => {
    let t = 0;
    const f = new RepeatFilter(() => t);
    expect(f.seen("a")).toBe(false);
    t = 2999;
    expect(f.seen("a")).toBe(true);
    t = 5000;
    expect(f.seen("a")).toBe(true);
    t = 8000;
    expect(f.seen("a")).toBe(false);
    expect(f.seen("b")).toBe(false);
  });
});

describe("parseLayout", () => {
  const example = `# boxes   capacity  flags
A1-A2     60        reserved
B1-B2     100
B3        60        reserved   # a comment
B4        100
C1-C5     100
D1-D6     100
E1-E6     100
`;

  it("reads the ADR example", () => {
    const l = parseLayout(example);
    expect(l.errors).toBeUndefined();
    const boxes = l.boxes ?? [];
    expect(boxes.map((b) => b.id).join(" ")).toBe(
      "A1 A2 B1 B2 B3 B4 C1 C2 C3 C4 C5 D1 D2 D3 D4 D5 D6 E1 E2 E3 E4 E5 E6",
    );
    expect(boxes.filter((b) => b.reserved).map((b) => b.id)).toEqual(["A1", "A2", "B3"]);
    expect(slots(boxes[0] as Box)[0]).toBe("A100");
    expect(slots(boxes[0] as Box).at(-1)).toBe("A159");
    expect(slots(boxes[3] as Box)[0]).toBe("B200");
    expect(slots(boxes[3] as Box).at(-1)).toBe("B299");
  });

  it("works for other letters and capacities", () => {
    const l = parseLayout("Z9 7\nAB10-AB11 101 reserved");
    const boxes = l.boxes ?? [];
    expect(slots(boxes[0] as Box)).toEqual([
      "Z900",
      "Z901",
      "Z902",
      "Z903",
      "Z904",
      "Z905",
      "Z906",
    ]);
    expect(slotOf(boxes[2] as Box, 100)).toBe("AB11100");
    expect(slotOf(boxes[2] as Box, 5)).toBe("AB11005");
  });

  it("gives the line number of a bad line", () => {
    const l = parseLayout("A1 60\n\nB1\nC2-C1 10\nD1 10 bogus\nA1 5\nE1-F2 5\n1A 5\nG1 0");
    expect(l.errors?.map((e) => e.line)).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(parseLayout("# nothing").errors).toEqual([
      { line: 0, message: "the layout has no boxes" },
    ]);
    expect(parseLayout("A1-A99999 5").errors?.[0]?.line).toBe(1);
  });
});

describe("nextSlot", () => {
  const boxes = parseLayout("A1 3 reserved\nB1-B2 3\nC1 2 reserved\nD1 3").boxes as Box[];
  const used = (...s: string[]): Filled => ({ used: new Set(s), last: s.at(-1) ?? null });
  const slot = (p: Pick): string => ("slot" in p ? p.slot : `error: ${p.error}`);

  it("appends from the first non-reserved box and skips reserved boxes", () => {
    expect(slot(nextSlot(boxes, used(), "append"))).toBe("B100");
    expect(slot(nextSlot(boxes, used("B100"), "append"))).toBe("B101");
    expect(slot(nextSlot(boxes, used("B100", "B101", "B102"), "append"))).toBe("B200");
    expect(slot(nextSlot(boxes, used("B200", "B201", "B202"), "append"))).toBe("D100");
  });

  it("does not go back to gaps when it appends", () => {
    expect(slot(nextSlot(boxes, { used: new Set(["B101"]), last: "B101" }, "append"))).toBe("B102");
  });

  it("fills gaps with the lowest free slot", () => {
    expect(slot(nextSlot(boxes, used("B100", "B102"), "fillGaps"))).toBe("B101");
    expect(slot(nextSlot(boxes, used("B100", "B101", "B102", "B200"), "fillGaps"))).toBe("B201");
  });

  it("fills a reserved box after its highest slot, and errors when it is full", () => {
    expect(slot(nextSlot(boxes, used("C100", "C101"), { reserved: "C1" }))).toBe(
      "error: box C1 is full",
    );
    expect(slot(nextSlot(boxes, used("C100", "C101"), { reserved: "c1" }))).toBe(
      "error: box C1 is full",
    );
    expect(slot(nextSlot(boxes, used("A100", "A101"), { reserved: "A1" }))).toBe("A102");
    expect(slot(nextSlot(boxes, used(), { reserved: "A1" }))).toBe("A100");
    expect(slot(nextSlot(boxes, used(), { reserved: "Q1" }))).toBe(
      "error: box Q1 is not in the layout",
    );
  });

  it("makes a new box after the last one with the last capacity", () => {
    const full = used("D100", "D101", "D102");
    const p = nextSlot(boxes, full, "append");
    expect(slot(p)).toBe("D200");
    expect("newBox" in p && p.newBox).toBe(true);
    expect("box" in p && p.box.id).toBe("D2");
    expect(slot(nextSlot(boxes, used("D100", "D101", "D102", "D200"), "append"))).toBe("D201");
    expect(slot(nextSlot(boxes, used("D200", "D201", "D202"), "append"))).toBe("D300");
    const b = ["B100", "B101", "B102", "B200", "B201", "B202"];
    expect(slot(nextSlot(boxes, used(...b, "D100", "D101", "D102"), "fillGaps"))).toBe("D200");
  });
});

describe("review fixes", () => {
  it("does not read a wrong code or clone from a longer token", () => {
    for (const t of ["SPEC-34XG8-7RFV6-H47MM", "XC-JG489-VXR3Q-RG8H6", "ABCDE-34XG8-7RFV6-H47MM"]) {
      expect(parseScan(t)).toEqual({ kind: "unknown" });
    }
    expect(
      parseScan("https://decksofkeyforge.com/decks/8E1F2A3B-0000-4000-8000-123456789ABC"),
    ).toEqual({
      kind: "deck",
      deckId: "8e1f2a3b-0000-4000-8000-123456789abc",
    });
  });

  it("keeps a deck code out of the log", async () => {
    const { route } = await import("../src/log.ts");
    const { redact } = await import("../src/redact.ts");
    const url = `https://www.keyforgegame.com/api/decks/codes/${code}/`;
    expect(route(url)).toBe("www.keyforgegame.com/api/decks/codes/:id/");
    expect(redact(`GET www.keyforgegame.com/api/decks/codes/${code}/ failed`)).not.toContain(code);
    expect(redact(`clone C-${code}`)).not.toContain(code);
  });

  it("rejects boxes whose slot names collide, and a huge capacity", () => {
    expect(parseLayout("B1 1000\nB10 100").errors?.map((e) => e.line)).toEqual([2]);
    expect(parseLayout("B10 100\nB1 1000").errors?.map((e) => e.line)).toEqual([2]);
    expect(parseLayout("B1 100\nB10 100").errors).toBeUndefined();
    expect(parseLayout("A1 1000000000").errors?.[0]?.line).toBe(1);
  });

  const boxes = parseLayout("A1-A2 60 reserved\nB1-B2 100\nE1 100").boxes as Box[];
  const slot = (p: Pick): string => ("slot" in p ? p.slot : `error: ${p.error}`);
  const all = (box: string, n: number, w = 2) =>
    Array.from({ length: n }, (_, i) => `${box}${String(i).padStart(w, "0")}`);

  it("appends after the highest slot, not into a gap, when last is not in the fill order", () => {
    const used = new Set([...all("B1", 100), ...all("B2", 51)]);
    used.delete("B105");
    expect(slot(nextSlot(boxes, { used, last: "A100" }, "append"))).toBe("B251");
    expect(slot(nextSlot(boxes, { used, last: "Shelf 3" }, "append"))).toBe("B251");
    expect(slot(nextSlot(boxes, { used, last: "B250" }, "append"))).toBe("B251");
    expect(slot(nextSlot(boxes, { used, last: null }, "append"))).toBe("B251");
  });

  it("makes the new box from the last box of the fill order", () => {
    const l = parseLayout("B1-B2 100\nA1 60 reserved").boxes as Box[];
    const used = new Set([...all("B1", 100), ...all("B2", 100)]);
    const p = nextSlot(l, { used, last: "B299" }, "append");
    expect(slot(p)).toBe("B300");
    expect("box" in p && p.box.id).toBe("B3");
    const l2 = parseLayout("A2 60 reserved\nB1 100\nA1 60").boxes as Box[];
    const full = new Set([...all("B1", 100), ...all("A1", 60)]);
    expect(slot(nextSlot(l2, { used: full, last: "A159" }, "append"))).toBe("A300");
  });

  it("errors when every box is reserved", () => {
    const l = parseLayout("A1 5 reserved").boxes as Box[];
    expect(slot(nextSlot(l, { used: new Set(), last: null }, "append"))).toBe(
      "error: the layout has no box for the automatic fill",
    );
  });
});

describe("the deck name from MV", () => {
  it("is cleaned: a string, no control characters, at most 120 characters, else null", async () => {
    const long = "n".repeat(300);
    const a = await mvWith(() => json(201, { data: { id: "u", name: `${long}` } })).mv.register(
      "t",
      code,
    );
    expect(a).toMatchObject({ kind: "owned", name: "n".repeat(120) });
    const b = await mvWith(() => json(201, { data: { id: "u", name: "a\nb\u0000c" } })).mv.register(
      "t",
      code,
    );
    expect(b).toMatchObject({ name: "a b c" });
    for (const name of [5, null, {}, "  ", undefined]) {
      expect(
        await mvWith(() => json(201, { data: { id: "u", name } })).mv.register("t", code),
      ).toMatchObject({ kind: "owned", name: null });
    }
  });

  it("comes with the deck of the codes route", async () => {
    const a = mvWith(() => json(200, { data: { id: "uuid-2", name: "The Deck" } }));
    expect(await a.mv.deckForCode(code)).toEqual({ id: "uuid-2", name: "The Deck" });
    expect(await a.mv.deckIdForCode(code)).toBe("uuid-2");
    expect(await mvWith(() => json(404, {})).mv.deckForCode(code)).toBeNull();
  });
});

describe("deckName hardening", () => {
  it("strips bidi and zero-width characters and keeps a surrogate pair whole", async () => {
    const { deckName } = await import("../src/sites/mv.ts");
    expect(deckName("a\u202eb\u200bc\ufeffd")).toBe("a b c d");
    const cut = deckName(`${"x".repeat(119)}😀`);
    expect(cut).toBe("x".repeat(119));
    expect(deckName("😀".repeat(100))?.length).toBeLessThanOrEqual(120);
    expect(deckName("\u200b\u202e")).toBeNull();
  });
});
