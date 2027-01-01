/**
 * The Master Vault account that a scan registers to: the one that the
 * browser is signed in to, whose token engineMvToken() gives. The answer
 * holds the ID and the name, never the token.
 */
export interface ScanAccount {
  id: string;
  name: string;
}

export interface ScanAccountDeps {
  /** The token that a scan would use, or null without access or a sign-in. */
  token(): Promise<string | null>;
  /** The stored Master Vault accounts. */
  accounts(): Promise<{ id: string; username: string; token: string; signedOut: boolean }[]>;
  /** One call to MV, for a token that no stored account has. */
  whoami(token: string): Promise<{ id: string; username: string }>;
}

const clean = (id: unknown, name: unknown): ScanAccount | null =>
  typeof id === "string" &&
  id !== "" &&
  id.length <= 64 &&
  typeof name === "string" &&
  name !== "" &&
  name.length <= 120
    ? { id, name }
    : null;

/** A cache of the answers of whoami by token, so that the polled state makes no MV call each time. */
export const scanAccountReader = (d: ScanAccountDeps): (() => Promise<ScanAccount | null>) => {
  let seen: { token: string; account: ScanAccount | null } | null = null;
  return async () => {
    const token = await d.token();
    if (token === null) {
      return null;
    }
    const stored = (await d.accounts()).find((a) => a.token === token && !a.signedOut);
    if (stored !== undefined) {
      return clean(stored.id, stored.username);
    }
    if (seen?.token === token) {
      return seen.account;
    }
    let account: ScanAccount | null = null;
    try {
      const u = await d.whoami(token);
      account = clean(u.id, u.username);
    } catch {
      // Do not cache a failure: the next state asks again.
      return null;
    }
    seen = { token, account };
    return account;
  };
};
