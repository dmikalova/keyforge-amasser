import { sleep } from "./http.ts";

/**
 * ChunkedSleep makes a sleep that keeps the service worker alive: a timer alone does not, so
 * the wait is in steps of `chunk` ms with an extension API call (`ping`) after each step. The
 * sleep ends at once, with the abort reason, when its signal aborts.
 */
export const chunkedSleep =
  (ping: () => Promise<unknown>, chunk = 20_000) =>
  async (ms: number, signal?: AbortSignal): Promise<void> => {
    for (let left = ms; left > 0; left -= chunk) {
      await sleep(Math.min(left, chunk), signal);
      await ping();
    }
  };
