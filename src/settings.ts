import type { NotesWinner, Settings, Target } from "./types.ts";
import { targets } from "./types.ts";

export const defaults = (): Settings => ({
  // A connected keyforge.cards account is one the person signed in to on
  // purpose, and the mark only says which decks are theirs.
  targets: { dok: false, tco: false, kfc: true },
  auto: false,
  reports: false,
  links: { dok: false, kfc: false, dokKfc: false },
  remove: { dok: false, tco: false, kfc: false },
  notes: { sync: false, tags: false, winner: "none" },
  mapping: {},
  off: [],
  updatedAt: 0,
});

const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Normalize returns settings from any stored or sent value, with defaults for the gaps. */
export const normalize = (v: unknown): Settings => {
  const d = defaults();
  const s = rec(v);
  const t = rec(s["targets"]);
  const l = rec(s["links"]);
  const r = rec(s["remove"]);
  const n = rec(s["notes"]);
  const pick = (o: Record<string, unknown>, def: Record<Target, boolean>) =>
    Object.fromEntries(targets.map((k) => [k, bool(o[k], def[k])])) as Record<Target, boolean>;
  const mapping: Record<string, string[]> = {};
  for (const [k, ids] of Object.entries(rec(s["mapping"]))) {
    if (Array.isArray(ids)) {
      mapping[k] = ids.filter((x): x is string => typeof x === "string");
    }
  }
  const winner: NotesWinner = n["winner"] === "dok" || n["winner"] === "kfc" ? n["winner"] : "none";
  return {
    targets: pick(t, d.targets),
    auto: bool(s["auto"], d.auto),
    reports: bool(s["reports"], d.reports),
    links: {
      dok: bool(l["dok"], d.links.dok),
      kfc: bool(l["kfc"], d.links.kfc),
      dokKfc: bool(l["dokKfc"], d.links.dokKfc),
    },
    remove: pick(r, d.remove),
    // Settings from before the tags setting copied the tags with the notes.
    notes: {
      sync: bool(n["sync"], d.notes.sync),
      tags: bool(n["tags"], bool(n["sync"], d.notes.tags)),
      winner,
    },
    mapping,
    off: Array.isArray(s["off"]) ? s["off"].filter((x): x is string => typeof x === "string") : [],
    updatedAt: typeof s["updatedAt"] === "number" ? s["updatedAt"] : 0,
  };
};

/**
 * FromV1 reads the settings of Amasser 1 (chrome.storage.sync keys linkDok,
 * syncAuto, syncDok and syncTco).
 */
export const fromV1 = (v: Record<string, unknown>): Settings => {
  const s = defaults();
  // Amasser 1 stored a setting only after a change, so a gap takes its own
  // default: it copied to DoK unless the person turned that off.
  s.links.dok = bool(v["linkDok"], false);
  s.auto = bool(v["syncAuto"], false);
  s.targets.dok = bool(v["syncDok"], true);
  s.targets.tco = bool(v["syncTco"], false);
  return s;
};

/** Newer returns the settings with the later change. A tie keeps a. */
export const newer = (a: Settings, b: Settings): Settings => (b.updatedAt > a.updatedAt ? b : a);

/**
 * Sources returns the Master Vault account IDs that a target account gets:
 * the mapping, or all of them if the mapping has no entry.
 */
export const sources = (s: Settings, targetKey: string, mvIds: string[]): string[] => {
  const m = s.mapping[targetKey];
  if (m === undefined) {
    return mvIds;
  }
  return mvIds.filter((id) => m.includes(id));
};
