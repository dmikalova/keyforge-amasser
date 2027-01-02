# KeyForge Amasser Browser Extension

Part of [keyforge.cards](https://github.com/dmikalova/keyforge.cards).

An unofficial browser extension for [Chrome](https://chromewebstore.google.com/detail/nmlpikoganplgciecgaboddhndemaohl) and [Firefox](https://addons.mozilla.org/en-US/firefox/addon/keyforge-amasser/) that collects KeyForge decks from your [Master Vault](https://www.keyforgegame.com/) account and syncs them to your [Decks of KeyForge](https://decksofkeyforge.com/) or [The Crucible Online](https://thecrucible.online/) accounts, and to your [keyforge.cards](https://decks.keyforge.cards/) account.

<!-- markdownlint-disable-next-line MD033 -->
<img src="assets/screenshot-extension.png" alt="KeyForge Amasser Extension Screenshot" height="400">
<!-- markdownlint-disable-next-line MD033 -->
<img src="assets/screenshot-mv-links.png" alt="MV with DoK links" height="400">

## Features

- The deck list is stored in the extension. After the first sync, a sync reads only the new decks: it stops at the first Master Vault page with no new deck.
- The deck transfers of Master Vault show the decks that you traded away. A setting for each site removes these decks from DoK, TCO or keyforge.cards. The settings are off by default.
- Several accounts on each site. The settings page maps the Master Vault accounts to each target account. If one account signs out, the sync of the other accounts goes on, and the Sync page shows "Sign in again" for that account.
- Notes and tags sync between DoK and keyforge.cards. If only one site changed a note, its note wins. If both changed it, a setting picks the site. Tags merge as a union, and a tag that one site removed goes. DoK tags need a DoK Patreon tier.
- The casual wins and losses of your Master Vault decks sync with keyforge.cards, and you pick on keyforge.cards which site wins when they differ. Notes sync between Master Vault and keyforge.cards too, only if you turn that on. The Sync page shows the last run in plain words.
- Syncs run in the background. The toolbar button opens the Sync page on amasser.keyforge.cards; the page can be closed during a sync. A sync can be cancelled.
- Syncs can run each day, on a deck scan in Master Vault, and on a Master Vault page load at most once each 30 minutes.
- Links to DoK and keyforge.cards on the Master Vault deck pages.
- The settings are on [amasser.keyforge.cards/settings](https://amasser.keyforge.cards/settings). If you sign in to keyforge.cards, the settings sync to your account. Without a sign-in they stay in the extension.
- Includes fun, inspiring, and thought-provoking quotes to ponder while waiting for the sync to complete.
- Brilliant graphic design that is bright enough to be seen across the Crucible all the way from Hub City to the Macis Swamp.

## Known issues

MV has the following issues:

- Legacy decks are not synced - scan your legacy decks to claim ownership!
- Very rarely MV decks have invalid data and DoK or TCO will not accept them. Decks that return errors will be marked as such and skipped in future syncs. If the error is resolved then clear data in the extension and run a new sync.

TCO has the following issues:

- An import to TCO waits 5 minutes between decks because of its rate limit. 1000 decks take about 3 days.
- Decks from unsupported sets such as Menagerie will be skipped. Once the set is supported, clear data in the extension and run a new sync.

## Installation

Download the extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/nmlpikoganplgciecgaboddhndemaohl) or [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/keyforge-amasser/).

## Privacy and Permissions

- Authentication for each site uses the existing browser sessions for each site. The tokens stay in the extension. Amasser sends a token only to its own site.
- keyforge.cards gets only the deck IDs, the notes and tags (if notes sync is on), the casual wins and losses of your decks, the Master Vault notes (only if the note sync is on), the settings, and the account names and IDs of the mapping.
- The keyforge.cards sign-in is a token that the keyforge.cards account page can revoke.
- Data can be cleared by the user at any time or by uninstalling the extension.

## Code structure

- `manifest.json`: The Chrome manifest: permissions and entrypoints. The background is a service worker only. `scripts/manifest.ts` makes the Firefox manifest (`background.scripts` only) when `vp run pack` builds `firefox/`.
- `src/bg.ts`: The service worker. It routes the messages of the content scripts, opens the Sync page from the toolbar button, and starts the syncs.
- `src/sync.ts`: The sync engine: one sync at a time, one AbortController, and the order of the work.
- `src/store.ts`: The storage layout in `chrome.storage.local`, and the move from Amasser 1.
- `src/sites/`: The API clients of Master Vault, DoK, TCO and keyforge.cards.
- `src/content-*.ts`: Scripts that run within each page. They send the sign-in tokens of DoK and TCO, start syncs on Master Vault, and connect the settings page to the extension.
- `src/import/`: The import of an Archivist CSV (parser by Amasser, format by [jtrussell](https://jtrussell.me/the-archivist/)) and its stored queue.
- `test/`: Tests with an in-memory storage and a fake fetch.

## Development

The project uses [Vite+](https://viteplus.dev) and pnpm (project-standards ADR 0008).

```bash
vp install
vp run build   # bundles the scripts to dist/
vp check       # format, lint and type checks
vp test        # the tests
vp run pack    # the zips for the stores: Chrome, and Firefox (firefox/ has its own manifest)
```

Load the unpacked extension in Chrome: open `chrome://extensions`, turn on "Developer mode", click "Load unpacked", and pick this directory. After a new build, click the reload button of the extension.

To load it in Firefox from a checkout, run `vp run pack` and load `firefox/` (`about:debugging`, "This Firefox", "Load Temporary Add-on", pick `firefox/manifest.json`). Chrome loads the repo root.
