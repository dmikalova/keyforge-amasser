import type { ErrorKind, LogFields } from "./log.ts";
import type { Site } from "./types.ts";

/** ReportError is one error of a sync, without its text. */
export interface ReportError {
  site?: Site;
  /** The account as "account 1", "account 2": the name stays in the extension. */
  account?: string;
  step?: string;
  kind?: ErrorKind;
  status?: number;
  route?: string;
  deck?: string;
  /** The time of the request in ms, with all its tries. */
  ms?: number;
  /** The calls of the request, when it was retried. */
  tries?: number;
}

/**
 * ErrorReport is what Amasser sends to keyforge.cards when the person turns
 * on error reports. It holds only these fields: never a token, an account
 * name, a note or the text of a message from a site.
 */
export interface ErrorReport {
  version: string;
  browser: "chrome" | "firefox";
  errors: ReportError[];
}

/** The most errors in one report. */
export const maxReportErrors = 20;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** BuildReport makes the report of the errors of one sync. */
export const buildReport = (
  errors: LogFields[],
  version: string,
  browser: ErrorReport["browser"],
): ErrorReport => {
  const names = new Map<string, string>();
  const alias = (name: string): string => {
    let a = names.get(name);
    if (a === undefined) {
      a = `account ${names.size + 1}`;
      names.set(name, a);
    }
    return a;
  };
  return {
    version,
    browser,
    errors: errors.slice(0, maxReportErrors).map((e) => {
      const out: ReportError = {};
      if (e.site !== undefined) out.site = e.site;
      if (e.account !== undefined) out.account = alias(e.account);
      if (e.step !== undefined) out.step = e.step;
      if (e.kind !== undefined) out.kind = e.kind;
      if (e.status !== undefined) out.status = e.status;
      if (e.route !== undefined) out.route = e.route;
      if (e.ms !== undefined) out.ms = Math.min(Math.max(Math.round(e.ms), 0), 600_000);
      if (e.tries !== undefined) out.tries = Math.min(Math.max(Math.round(e.tries), 1), 99);
      // A deck ID is public deck data. Anything else in the field is dropped.
      if (e.deck !== undefined && uuid.test(e.deck)) out.deck = e.deck;
      return out;
    }),
  };
};
