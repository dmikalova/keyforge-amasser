import { AuthError, HttpError } from "./http.ts";
import type { Site } from "./types.ts";

export type LogLevel = "info" | "warn" | "error";

/**
 * ErrorKind is the class of an error. An error report sends the kind, not the
 * message, because a message of a site can hold personal data.
 */
export type ErrorKind = "auth" | "rate-limit" | "http" | "network" | "import" | "other";

/** LogFields are the parts of a log line that a filter or a report reads. */
export interface LogFields {
  level?: LogLevel;
  /** The start time of the sync of the line, or 0 for a line outside a sync. */
  run?: number;
  site?: Site;
  account?: string;
  /** The step of the sync, such as library, import, notes or http. */
  step?: string;
  deck?: string;
  kind?: ErrorKind;
  method?: string;
  /** The host and path of a request, with each ID as :id. */
  route?: string;
  /** The HTTP status, or 0 when the request got no answer. */
  status?: number;
  ms?: number;
  /** The calls of a request that was retried. */
  tries?: number;
}

const hosts: [RegExp, Site][] = [
  [/(^|\.)keyforgegame\.com$/, "mv"],
  [/(^|\.)decksofkeyforge\.com$/, "dok"],
  [/(^|\.)thecrucible\.online$/, "tco"],
  [/(^|\.)keyforge\.cards$/, "kfc"],
];

/** SiteOf returns the site of a URL, or undefined for another host. */
export const siteOf = (url: string): Site | undefined => {
  try {
    const host = new URL(url).host;
    return hosts.find(([re]) => re.test(host))?.[1];
  } catch {
    return undefined;
  }
};

/** CodePart is a deck code or a clone code in a URL path: it goes only to MV. */
export const codePart = /^(?:C-)?[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}$/i;

const idPart =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+|[0-9a-f]{24,}|(?:C-)?[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5})$/i;

/**
 * Route returns the host and the path of a URL with each ID as :id, so
 * routes group and hold no user or deck ID. The query can hold a token, so
 * it goes.
 */
export const route = (url: string): string => {
  try {
    const u = new URL(url);
    const path = u.pathname
      .split("/")
      .map((p) => (idPart.test(p) ? ":id" : p))
      .join("/");
    return u.host + path;
  } catch {
    return "?";
  }
};

/** ErrorFields returns the kind, the status and the route of an error. */
export const errorFields = (e: unknown): LogFields => {
  if (e instanceof AuthError) {
    return { kind: "auth", status: e.status, route: route(e.url) };
  }
  if (e instanceof HttpError) {
    return {
      kind: e.status === 429 ? "rate-limit" : "http",
      status: e.status,
      route: route(e.url),
      ...(e.tries > 1 && e.ms !== null ? { tries: e.tries, ms: e.ms } : {}),
    };
  }
  if (e instanceof TypeError) {
    return { kind: "network" };
  }
  return { kind: "other" };
};
