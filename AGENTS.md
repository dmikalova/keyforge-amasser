# keyforge-amasser

Amasser is a Manifest V3 browser extension. It syncs the decks of a user
between Master Vault (MV), Decks of KeyForge (DoK), The Crucible Online (TCO)
and keyforge.cards (kf.c).

## Personal data stays in the extension

- Keep the personal data of a user in the extension storage only. Personal
  data is site tokens, session cookies, passwords, and the notes of a user.
- Do not send personal data to kf.c or to a site other than its own. For
  example, send the DoK token only to DoK.
- Send kf.c only the data that it needs to sync: the account names on each
  site, the mapping between the accounts, and the deck IDs.
- Do not write personal data to logs, error reports or analytics.
- Send an error report only if the person turned on error reports. A report
  holds only the fields of `src/report.ts`: the site, the account as
  "account 1", the step, the error kind, the HTTP status, the route without
  IDs, and the deck ID. Never send the text of an error: a site message can
  hold personal data.
- If a new feature needs personal data on the server, stop and ask the user.

## Sync behavior

- Keep each account in its own sign-in. If one account signs out, continue the
  sync of the other accounts and show "Sign in again" for that account.
- Do not open a popup or a tab without a user action.
- Use the MV deck transfers (`GET /api/decks/transfers`) to find changed
  decks. Crawl MV only for the decks that changed, at the normal MV pace.
- Keep the delete options off by default.
- Keep Master Vault, DoK and TCO as optional site access
  (`optional_host_permissions`, `src/access.ts`). Register their content
  scripts in code when the access is granted. Only a click in an extension
  page can grant access, so the Amasser page opens `grant.html`. Skip a site
  without access in the sync and warn once. Add a new site as optional
  access: a new required host makes Chrome turn Amasser off after the update.

## Development

- Use Vite+ and pnpm: `vp install`, `vp run build`, `vp check --fix`, `vp test`.
- Load the repository as an unpacked extension in Chrome to test it. `dist/`
  is the build output.
- Keep the site API clients in `src/sites/`. Take each route from the site
  source, not from a guess: DoK is github.com/Novalaina/decks-of-keyforge,
  TCO is github.com/keyteki/keyteki.
