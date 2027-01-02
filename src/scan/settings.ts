/**
 * The Archivist settings of the scan queue (they replace the options of each scan):
 * - `enabled`: false registers, claims and names a deck and marks it mine, but gives no slot and
 *   leaves every existing location alone.
 * - `rescan`: "keep" leaves the location of a deck that has one, "assign" gives a rescan a new one.
 * - `fill`: "lowest" takes the lowest empty slot in layout order (holes get filled), "last" the
 *   first empty slot after the highest used slot (holes stay).
 * An older store has `fillGaps` instead of `fill` (true is "lowest", false is "last"), and no
 * `enabled`: it is on when there is a layout, as before.
 */

export type Rescan = "keep" | "assign";
export type Fill = "lowest" | "last";

export interface ScanSettings {
  layout: string;
  enabled: boolean;
  rescan: Rescan;
  fill: Fill;
}

export const maxLayoutText = 20_000;

export const defaultScanSettings = (): ScanSettings => ({
  layout: "",
  enabled: false,
  rescan: "keep",
  fill: "lowest",
});

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** NormalizeScanSettings reads a stored value: a missing or wrong field gets its default. */
export const normalizeScanSettings = (raw: unknown): ScanSettings => {
  const s = defaultScanSettings();
  if (!isObj(raw)) {
    return s;
  }
  if (typeof raw["layout"] === "string") {
    s.layout = raw["layout"];
  }
  // A store from before the Archivist switch has no "enabled": it filed whenever it had a layout.
  s.enabled = typeof raw["enabled"] === "boolean" ? raw["enabled"] : s.layout.trim() !== "";
  if (raw["rescan"] === "assign") {
    s.rescan = "assign";
  }
  if (raw["fill"] === "lowest" || raw["fill"] === "last") {
    s.fill = raw["fill"];
  } else if (typeof raw["fillGaps"] === "boolean") {
    s.fill = raw["fillGaps"] ? "lowest" : "last";
  }
  return s;
};

/**
 * ParseScanSettings checks what a page sends. A field that is missing keeps its value in
 * `current` (an old page sends only the layout and fillGaps); a field of a wrong type or size is a
 * bad request.
 */
export const parseScanSettings = (v: unknown, current: ScanSettings): ScanSettings => {
  if (!isObj(v)) {
    throw new Error("bad request");
  }
  const s = { ...current };
  if (v["layout"] !== undefined) {
    if (typeof v["layout"] !== "string" || v["layout"].length > maxLayoutText) {
      throw new Error("bad request");
    }
    s.layout = v["layout"];
  }
  if (v["enabled"] !== undefined) {
    if (typeof v["enabled"] !== "boolean") {
      throw new Error("bad request");
    }
    s.enabled = v["enabled"];
  }
  if (v["rescan"] !== undefined) {
    if (v["rescan"] !== "keep" && v["rescan"] !== "assign") {
      throw new Error("bad request");
    }
    s.rescan = v["rescan"];
  }
  if (v["fill"] !== undefined) {
    if (v["fill"] !== "lowest" && v["fill"] !== "last") {
      throw new Error("bad request");
    }
    s.fill = v["fill"];
  } else if (v["fillGaps"] !== undefined) {
    if (typeof v["fillGaps"] !== "boolean") {
      throw new Error("bad request");
    }
    s.fill = v["fillGaps"] ? "lowest" : "last";
  }
  if (v["enabled"] === undefined && v["fillGaps"] !== undefined) {
    // An old page (it sends layout and fillGaps, and no switch) files whenever it has a layout.
    s.enabled = s.layout.trim() !== "";
  }
  return s;
};
