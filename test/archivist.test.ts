import { describe, expect, it } from "vite-plus/test";

import {
  type ArchivistRow,
  lastPerDeck,
  limits,
  location,
  parseArchivist,
  summary,
} from "../src/import/archivist.ts";

const head =
  "scanned_at,label,position,deck_name,deck_id,deck_code,deck_uuid,mv_id,set_id,is_clone,name_source";
const u = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (o: Partial<Record<string, string>> = {}): string =>
  [
    o["at"] ?? "2024-01-01T00:00:00Z",
    o["label"] ?? "C1",
    o["position"] ?? "24",
    o["name"] ?? "A Deck",
    o["id"] ?? "",
    o["code"] ?? "",
    o["uuid"] ?? "",
    o["mv"] ?? "",
    o["set"] ?? "CotA",
    o["clone"] ?? "false",
    o["src"] ?? "mv",
  ].join(",");
const file = (...rows: string[]): string => [head, ...rows].join("\r\n") + "\r\n";
const ok = (t: string): ArchivistRow[] => {
  const r = parseArchivist(t);
  if ("error" in r) {
    throw new Error(`${r.error.line}: ${r.error.message}`);
  }
  return r.rows;
};

describe("the Archivist CSV parser", () => {
  it("reads rows with CRLF, and puts the label and the position in the Location text", () => {
    const rows = ok(file(row({ mv: u(1) }), row({ label: "C2", position: "3", uuid: u(3) })));
    expect(rows.map((r) => [r.label, r.position, r.deckId])).toEqual([
      ["C1", "24", u(1)],
      ["C2", "3", u(3)],
    ]);
    expect(location(rows[0] as ArchivistRow, "space")).toBe("C1 24");
    expect(location(rows[0] as ArchivistRow, "dash")).toBe("C1-24");
    expect(location(rows[0] as ArchivistRow, "none")).toBe("C124");
    expect(location({ label: "Shelf", position: "" }, "space")).toBe("Shelf");
  });

  it("reads quoted commas, doubled quotes and newlines, and a BOM and LF ends", () => {
    const text = `\ufeff${head}\n2024,B,"1,2","Say ""hi""\nthere",,,,${u(1)},,false,mv\n`;
    const [r] = ok(text);
    expect(r?.position).toBe("1,2");
    expect(r?.deckName).toBe('Say "hi"\nthere');
    expect(r?.line).toBe(2);
  });

  it("keeps the last row of a deck: a deck scanned again moved", () => {
    const rows = ok(
      file(
        row({ mv: u(1), label: "A", position: "1" }),
        row({ mv: u(2), label: "A", position: "2" }),
        row({ mv: u(1), label: "Z", position: "9" }),
        row({ code: "abc", label: "Q", position: "1" }),
        row({ code: "ABC", label: "Q", position: "2" }),
      ),
    );
    const last = lastPerDeck(rows);
    expect(last.map((r) => location(r, "space"))).toEqual(["A 2", "Z 9", "Q 2"]);
  });

  it("sees a clone by the flag or by the C- code, and counts it apart", () => {
    const rows = ok(
      file(row({ mv: u(1), clone: "true" }), row({ code: "C-XYZ" }), row({ mv: u(2) })),
    );
    expect(rows.map((r) => r.clone)).toEqual([true, true, false]);
    expect(summary(rows, "space")).toMatchObject({ rows: 3, decks: 3, clones: 2, byCode: 0 });
  });

  it("summarises with five rows and no code", () => {
    const rows = ok(
      file(...Array.from({ length: 8 }, (_, i) => row({ code: `code${i}`, position: String(i) }))),
    );
    const s = summary(rows, "dash");
    expect(s.first).toHaveLength(5);
    expect(s.first[2]).toEqual({
      label: "C1",
      position: "2",
      deckName: "A Deck",
      location: "C1-2",
      problem: "",
    });
    expect(JSON.stringify(s)).not.toContain("code");
  });

  it("gives an error with the line for a bad file, and never throws", () => {
    const cases: [string, number, string][] = [
      ["", 1, "empty"],
      [`a,b\n1,2\n`, 1, 'no "label"'],
      [`label,position\n1,2\n`, 1, "no deck_code"],
      [file(row({ mv: u(9) }), "only,three,cells"), 3, "3 cells"],
      [`${head}\n2024,B,1,"open\nline,,,,,,,,\n`, 2, "not closed"],
      [`${head}\n2024,B,1,ab"c,,,,m,,false,mv\n`, 2, "quote inside"],
      [`${head}\n2024,B,1,"ab"c,,,,m,,false,mv\n`, 2, "after a closing quote"],
      [file(row({ mv: u(9), name: "x".repeat(limits.cell + 1) })), 2, "longer than"],
    ];
    for (const [text, line, message] of cases) {
      const r = parseArchivist(text);
      expect(r).toHaveProperty("error");
      const e = (r as { error: { line: number; message: string } }).error;
      expect(e.line).toBe(line);
      expect(e.message).toContain(message);
    }
  });

  it("refuses a file over 5 MB and over 50 000 rows", () => {
    const big = parseArchivist("x".repeat(limits.bytes + 1));
    expect(big).toMatchObject({ error: { message: "the file is larger than 5 MB" } });
    const multibyte = parseArchivist("é".repeat(limits.bytes / 2 + 1));
    expect(multibyte).toHaveProperty("error");
    const many = parseArchivist(
      file(...Array.from({ length: limits.rows + 1 }, () => row({ mv: u(9) }))),
    );
    expect(many).toMatchObject({
      error: { message: expect.stringContaining("more than 50000 rows") },
    });
    expect(ok(file(...Array.from({ length: limits.rows }, () => row({ mv: u(9) }))))).toHaveLength(
      limits.rows,
    );
  });

  it("does not put a code in an error", () => {
    const r = parseArchivist(file(row({ code: "SECRETCODE" }), "a,b"));
    expect(JSON.stringify(r)).not.toContain("SECRETCODE");
  });
});
