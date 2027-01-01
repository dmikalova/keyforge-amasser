export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** HttpError is an answer with a status that is not 2xx. */
export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body: unknown;
  /** The Retry-After of a 429, in ms, or null. */
  retryAfterMs: number | null = null;
  /** The calls made before this error, when the client retried; set by the client. */
  tries = 1;
  /** The time of all the tries, in ms; set by the client that retried. */
  ms: number | null = null;

  constructor(status: number, url: string, body: unknown) {
    super(`${url}: HTTP ${status}`);
    this.status = status;
    this.url = url;
    this.body = body;
    this.name = "HttpError";
  }
}

/** AuthError is a 401 or 403: the account must sign in again. */
export class AuthError extends HttpError {
  constructor(status: number, url: string, body: unknown) {
    super(status, url, body);
    this.name = "AuthError";
  }
}

const body = async (r: Response): Promise<unknown> => {
  const text = await r.text();
  if (text === "") {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

/** Call fetches url and returns the JSON body, or throws HttpError or AuthError. */
export const call = async (f: Fetch, url: string, init: RequestInit): Promise<unknown> => {
  const r = await f(url, init);
  const b = await body(r);
  if (r.status === 401 || r.status === 403) {
    throw new AuthError(r.status, url, b);
  }
  if (!r.ok) {
    const e = new HttpError(r.status, url, b);
    const v = Number(r.headers.get("retry-after"));
    if (r.status === 429 && r.headers.get("retry-after")?.trim() && Number.isFinite(v) && v >= 0) {
      e.retryAfterMs = Math.round(v * 1000);
    }
    throw e;
  }
  return b;
};

export const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export const str = (v: unknown): string =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : "";

/** Sleep waits ms, or rejects with the abort reason when the signal aborts. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
  });
