const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const word = /^(?:[a-z0-9_-]*|[a-z]+(?:[A-Z][a-z]+)*)$/;

// A URL path such as api/decks/<uuid>/accolades is long but holds no secret.
// Keep it only when each part is a uuid or a plain word.
const opaque = (m: string): string =>
  m.split("/").every((p) => uuid.test(p) || (p.length < 32 && word.test(p))) ? m : "[hidden]";

/**
 * Redact removes what could be a credential from a log line: bearer
 * tokens, JSON web tokens, query strings and long opaque strings. A log
 * line is for the user to copy, so it must never hold a token.
 */
export const redact = (text: string): string =>
  text
    .replace(/Bearer\s+\S+/gi, "Bearer [hidden]")
    .replace(/\b(?:C-)?[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}\b/gi, "[code]")
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[hidden]")
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1?[hidden]")
    .replace(
      /\b(token|auth|key|secret|password|session)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
      "$1$2[hidden]",
    )
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, opaque);
