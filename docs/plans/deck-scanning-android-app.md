# Plan: deck scanning, locations and the Android app

Status: approved by the user for phase 1, tasks 1 and 2 first (2026-12-30).

## Decisions of 2026-12-30 (they change the plan below)

- **Desktop first.** Phase 1 proves scanning in the extension (tasks 1 to 10,
  and 11 to 12). Phase 2, the Android app (tasks 13 to 17), starts only after
  the user has confirmed the desktop scan in real use.
- **One built-in Location field.** A deck has a built-in field, by default
  called "Location". The user can rename it in the settings. It holds the
  list of copies of ADR 0002 (slot, status, hidden code hash, clone flag,
  history). The slot is editable by hand and The Archivist import fills it. A
  second entry links a clone. This is ADR 0002 as written; the change is only
  that it is a built-in field and not a detail kind, so it does not count
  toward the limit of 12 details.
- **Built-in fields have an eye toggle** in the settings: notes (shown),
  tags (shown), wins/losses/rate (hidden), location (hidden). The user's own
  details stay arbitrary fields. The scan page and the Location field appear
  for a person who turns scanning on; hidden is the default so a person
  without the extension sees no change.
- **Wins/losses sync with MV** in this plan (new tasks 3b and 3c).
- **Capability gating.** The extension sends `capabilities` in its `HELLO`
  message (for example `["scan", "locations"]`), next to the version. A kf.c
  page shows a new option only if the capability is there, so an old
  extension never shows an option that it cannot use. The Location field
  stays hidden without `locations`.
- **Merge policy.** keyforge-amasser tasks merge directly to `main` after
  the checks and a review pass. Other repos follow their own rules. A
  version bump (tasks 10 and 17) waits for the user's go.
- **The Location data on kf.c is the user's decision.** A slot is a label for
  a box, not an address, so it needs no privacy policy update. It is private
  to the owner, like notes and tags. The code never goes to kf.c.
- **Location tracking is a switch on each scan.** With it off, a scan only
  registers the deck. With it on, the engine looks up the code hash in the
  deck data of kf.c. If the deck is found and has no slot for this user, it
  adds the next free slot (for example C124). If the deck already has a slot,
  the scan shows that slot and changes nothing. A clone code (`C-`) asks the
  user to link it to the original deck, and then the deck shows two
  locations: the original and the clone.
- **The code hash stays private (decided 2026-12-30, as ADR 0001).** A shared
  hash-to-deck table cannot be checked on the server: the server has the hash
  and not the code, so one account could point a hash at a wrong deck and
  another user's scan would mark that deck. The Archivist avoids this by
  verifying each asserted MV ID against MV on the server; we cannot. So the
  hash is part of the private copy of the owner (ADR 0002).
  `GET /api/amasser/hashes/{hash}` answers `{deckId}` or 404 from the
  caller's own copies only. The copies routes are `GET /api/amasser/copies`
  and `PUT` and `DELETE /api/amasser/copies/{copyId}` (task 3; a delete
  joins two copies of one deck). A known owned copy skips MV. The UUID of a
  409 comes from the hash route, else from the MV codes route
  `GET /api/decks/codes/{CODE}/`, which the Archivist calls with no token
  and no sign-in, so the call does not tie a deck to an account. (To be
  confirmed in the real scan of task 10.)
- **The scan options are not in `Settings` yet.** The queue reads them from
  a `settings()` dependency. They join the synced settings in task 7, when
  kf.c accepts the new fields.

Sources: the Notion page "Amasser — deck scanning, locations and the Android
app" and ADRs 0001 to 0005 in `docs/adr/`. If this plan and an ADR do not
agree, the ADR wins, except where a decision below changes the ADR. A PR
that makes such a change also updates the ADR.

## Spec

### Objective

The user scans a pile of decks on desktop or on an Android phone. Amasser
registers each deck in Master Vault (MV) at a safe pace, marks it as mine on
keyforge.cards (kf.c), and files it in a slot of the user's boxes. Users of
The Archivist can import their scans.

### What is already done

- ADRs 0001 to 0005 are accepted.
- Publish automation for the extension: `scripts/release.ts` (`vp run
  release`), `.github/workflows/publish.yaml` (check, pack, `ext-v*`
  release, Chrome Web Store through WIF, AMO), `secrets/amasser.sops.json`
  and the `amasser-publish` service account in the infrastructure repo.
- Not done: `release:app`, the Android job, `store/`, the keystore.

### Hard rules (from AGENTS.md and ADR 0001)

- A deck code goes only to MV. kf.c gets `hex(sha256("amasser-code-v1:" +
  CODE))`, never the code. No code in logs, error reports or the sync log.
- Tokens stay in the extension or the app storage.
- MV calls from the queue: one each 5 s; on a 429 double the wait up to
  2 min; back to 5 s after a success. Log each 429 (without the code).
- No popup or tab without a user action.
- No change to infrastructure, secrets or store credentials without the
  user's approval. Task 16 (phase 2) asks for it again when it starts.

### Interfaces

MV client (`src/sites/mv.ts`):

```ts
type RegisterResult =
  | { kind: "owned"; deckId: string | null } // 201 has the UUID, a 409 does not
  | { kind: "claimed" }
  | { kind: "invalid"; status: number } // 400, 404
  | { kind: "error"; status: number | null; retryAfterMs: number | null }; // 429, 5xx, network
register(token, code, signal): Promise<RegisterResult>      // POST /api/decks/v2/
deckIdForCode(token, code, signal): Promise<string | null>  // GET /api/decks/codes/{CODE}/
```

Code module (`src/scan/code.ts`): `parseScan(text)` returns
`{ kind: "code", code } | { kind: "clone", code } | { kind: "deck", deckId }
| { kind: "unknown" }`, and `codeHash(code)` with WebCrypto.

Layout module (`src/scan/layout.ts`): the structured layout of ADR 0002
(amendment 2026-12-30, JSON `v: 2`: groups with prefix, primary, secondary,
suffix, capacity, per-box capacity and blocked ranges). `parseLayout(text)`
reads the old text or the JSON and returns boxes or line errors;
`textToLayout(text)` converts the old text to the JSON form;
`nextSlot(layout, filled, mode)` with mode `append`, `fillGaps` or
`{ reserved: box }`; `filled.taken` holds the taken position ranges of each box.

Engine contract (`src/engine/api.ts`), the same on desktop and in the app:

```ts
interface ScanEngine {
  scan(
    text: string,
    opts: { mode: "add" | "refile"; fileAway: boolean; reservedBox?: string },
  ): Promise<ScanItem>;
  queue(): Promise<ScanItem[]>;
  retry(id: string): Promise<void>;
  retryAll(): Promise<void>;
  dismissAll(): Promise<void>; // every item that is not waiting or running
  // Edit the location of an item; "" clears it (capability scan-edit-location).
  setLocation(
    id: string,
    text: string,
  ): Promise<{ ok: true; slot: string | null } | { ok: false; error: string }>;
  status(): Promise<QueueStatus>; // left, eta, banner text
  linkClone(copyId: string, to: { code: string } | { deckId: string }): Promise<void>;
  onChange(cb: (s: QueueStatus) => void): () => void;
}
```

### Feedback batch of 2027-01-02

- **Item fields** the page can use: `id`, `status` (`queued`, `working`, `owned`,
  `claimed`, `invalid`, `error`, `clone`, `filed`, `waiting`), `stage`, `slot`
  (the Location text), `name`, `deckId`, `message`, and `scannedAt` (ms).
- **Claimed by another user** is no error. The deck gets a slot, its deck ID and
  name from the public codes route, and a copy on kf.c; kf.c writes the text from
  the copy (no `PUT /locations`: the deck is not the person's). The status stays
  `claimed`.
- **The name**: when an answer has none, the public codes route is asked once for each
  scan after the filing, at the MV pace. A failure changes nothing else.
- **A repeat scan** of a code that has an item (add mode) moves that item to the end of
  the list with a new `scannedAt`; status and slot stay; it runs again only if it was an
  error. A refile makes a new item.
- **`SCAN_SET_LOCATION` `{id, text}`** (capability `scan-edit-location`) answers
  `{ok: true, slot}` or `{ok: false, error}`. The text is trimmed, at most 32 characters,
  without control, zero-width or bidi characters; an empty text clears it. An owned
  deck is written by `PUT /locations`; when Decks does not have it yet, or kf.c does
  not answer, the item is `waiting` and the waiting loop writes the text of the copy.
  The copy is sent too (kf.c writes a clone text or the text of a claimed deck from
  it). A text that the layout reads as a slot (`c1 24`) counts as taken.

### A new deck is done when Decks has it (T-294)

The Location of a deck is a text field on kf.c. The slot mechanism of Amasser
only makes the label; kf.c has no notion of a slot. A scanned new deck is
"fully done" when all of this is true:

1. MV registered the code (201, or 409 "already in your collection").
2. The slot label was made and stored on the copy. Stage `registered`, then
   `labelled` (kf.c got the copy, and the label is its Location text).
3. kf.c claimed the deck as mine (`POST /api/amasser/mine`). kf.c queues the
   load of a deck that it does not know.
4. Decks has loaded the deck and has the Location text. The item has stage
   `importing` (internally status `waiting`; a claimed deck keeps status
   `claimed`) and an empty message. The queue polls
   `PUT /api/amasser/locations` with `{items:[{deckId,location}]}`: the result
   `unknown` means that kf.c has no such claimed deck yet; `ok` ends the wait.
   Only the oldest waiting item is polled, one deck in a request. The first poll
   is 5 s after kf.c accepted the deck, then the gap grows by 1.3 up to 60 s, 27
   polls in all (about 20 min). The next poll time and the count are stored with
   the item, so that a worker restart goes on. When an item ends, the next oldest
   starts at once with a new gap. After the last poll the item is an `error`
   ("Decks has not loaded this deck, or this account cannot claim it. Retry
   later") with stage `importing`, and Retry waits again.
5. Status `owned`, stage `done`.

A poll sends ONE deck (the older rule, one request with all the decks that are due, is
gone), because the site limits the requests of an IP (20 a second, 2000 an hour, then a ban after
repeated denials; 600 a minute for the route). A 429 is not a poll: the whole waiting
loop waits for Retry-After (at least 30 s, doubling, at most 10 min), and after 6
denials in a row it stops until the next scan, Retry or restart. The result
`invalid` ends the item as an error. The import writes 100 decks a request and
follows the same rule for a 429.

A server without the locations route (404) gives `unsupported`: the copy route
already wrote the label, so the item is done at once. A scan with File away off
writes no label and does not wait. The wait never blocks the MV loop. The
items and the status carry no code: the status has `waiting`, the count of the
items that wait for Decks, next to `left`, `retryable` and `dismissable`. A
waiting item is not dismissable.

A `ScanItem` never holds the code after the page gets it: it holds the
hash prefix for display, the status, the slot and the deck name.

kf.c routes (keyforge-decks, all for the signed-in user only):

- `GET /api/amasser/copies?hash=…` → the copy with that hash, or 404.
- `GET /api/amasser/copies` → all copies of the user (for the local hash
  map and the slot picker).
- `POST /api/amasser/copies` → create or update copies with history.
- `GET /api/amasser/copies?unlinked=1` → clones without a deck.

### The taken slots come from the texts (T-294)

kf.c keeps the Location as plain text, so the texts are the source of the taken
slots. The queue reads `GET /api/amasser/locations` (500 decks a page, at most 40
pages, main texts and clone texts), keeps the result for the run, and reads it again
after a sync or a delete. A text that the layout can split (`splitSlot`, also a slot
of a new box) counts as in use, merged with the slots of the local copies; free text
is ignored. A failed read uses the local copies only and never blocks a scan. On a
404 (an old server) the queue reads `/api/amasser/taken` as before and still sends
`box` and `pos`; once the texts route works it stops sending them.

### The Archivist import (T-45)

The Archivist ([the-archivist](https://jtrussell.me/the-archivist/), by
jtrussell) exports a CSV of its scans. Amasser reads it with its own parser
(`src/import/archivist.ts`); it copies none of the Archivist code (its
repository has no licence file). Thanks to jtrussell for the format.

- Columns: `scanned_at,label,position,deck_name,deck_id,deck_code,deck_uuid,mv_id,set_id,is_clone,name_source`.
  UTF-8, CRLF or LF, RFC 4180 quotes, a header, one row per scan, oldest first.
  The last row of a deck wins. Limits: 5 MB, 50 000 rows, 200 characters a cell.
  A bad file gives an error with the line number.
- The Location text is the label and the position joined as given, with a
  separator that the page picks (`none`, `space` (default), `dash`): "C1 24".
  There is no slot arithmetic and no mapping of numbers.
- A deck is known by `mv_id`, else `deck_uuid`. A row with only a code is
  resolved with the public codes route, one call each 5 s through the pace of
  the scan queue, with the 429 backoff. The code is dropped from the storage
  when the deck is found, and never logged or returned.
- A clone is written to the clone field of its original when the row has the
  original's ID; else it is skipped and listed.
- Only decks that kf.c already knows get the text (`PUT /api/amasser/locations`,
  result `unknown` means skip). Nothing is registered. A server without the
  route (404) leaves the texts staged on the device: state `needs-newer`.
- Bridge (capability `import-archivist`): `IMPORT_ARCHIVIST_PARSE` and
  `IMPORT_ARCHIVIST_START` take `{text, separator?}`. PARSE answers
  `{ok, preview:{rows, decks, clones, byCode, unusable, first:[{label, position,
  deckName, location}] x5}}` or `{ok:false, error:{line, message}}`. START
  answers the same error or `{ok:true, status}`. `IMPORT_ARCHIVIST_STATUS` and
  `IMPORT_ARCHIVIST_CANCEL` answer the status: `{state: none|running|done|
  cancelled|needs-newer|error, total, applied, pending, skipped, skippedList:
  [{name, location, reason}], message}`. The job is stored after each step and
  goes on after a worker restart.

### Success criteria

- A desktop scan of 20 new decks registers them, marks them as mine and
  files them in order, with no MV call faster than each 5 s.
- `my.location=B215`, `my.location:B2` and `my.location.status=claimed`
  find the right decks on decks.keyforge.cards.
- An Archivist CSV import puts each deck in the mapped slot with its history.
- The Android app scans and registers a deck without a desktop browser.
- A version bump of `app/package.json` on main publishes a signed APK as an
  `app-v*` GitHub release.

### Not in scope

- iOS, the full DoK and TCO sync in the app, the Google Play upload
  (version 2, or after the user's first manual Play upload).
- The message to jtrussell (the user sends it).

### Checks per repo

- keyforge-amasser: `vp check` and `vp test` (lefthook runs them too).
- keyforge.cards: the lefthook checks, `mage templ`, and `mage ui:check`;
  check changed pages in headless Chromium.
- keyforge-decks: the lefthook checks, `mage templ`, and the Go tests.
- infrastructure: the lefthook checks.

## Child tasks, in merge order (phase 1: tasks 1 to 12)

Each child task is one PR with a conventional-commit title.

### 1. keyforge-amasser — Add the MV register client, the scan code parser and the code hash

- Ships this plan file and the capability list (`capabilities` in `HELLO`, `src/content-amasser.ts`).
- `Mv.register` and `Mv.deckIdForCode`. Take the codes route from The
  Archivist source (github.com/jtrussell/the-archivist). Send
  `X-Authorization: Token` on the register call (the HAR).
- `src/scan/code.ts`: the four QR forms, uppercase, the code regex, the
  3 s repeat filter, `codeHash`.

Acceptance:

- Tests cover 201 (UUID), 409 "already in your collection" (`owned`), 409
  "claimed by another user" (`claimed`), 400 and 404 (`invalid`), 429 with
  and without `Retry-After`, 5xx, a network error, an unknown 409 text
  (`error`).
- Tests cover each QR form, a lowercase code, a clone, a deck URL, junk.
- `codeHash("48G8C-4W793-7VMQH")` matches a fixed vector.
- No code text in a thrown error message or a log line (test).
- `vp check` and `vp test` pass.

### 2. keyforge-amasser — Add the box layout parser and the slot picker

- `src/scan/layout.ts` as in ADR 0002: ranges, capacity, `reserved`, `#`
  comments, slot width, append, fill gaps, reserved box, new box after the
  last (E6 → E7).

Acceptance:

- Tests: the ADR example layout gives A100–A159 and B200–B299; append skips
  reserved boxes; fill gaps picks the lowest free slot; a full reserved box
  gives an error; the last box full makes E7 with the last capacity; bad
  lines give an error with the line number; other letters and capacities
  (for example `Z9 7`) work.
- `vp check` and `vp test` pass.

### 3. keyforge-decks — Add deck copies and the location detail kind

- Tables `deck_copies` and `deck_copy_history` (migration), the
  `location` kind (one for each person, counts to the limit of 12), the
  `/api/amasser/copies` routes above.
- A hash lookup only returns copies of the caller.

Acceptance:

- Migration up and down run in tests.
- A route test shows user B cannot see a copy of user A with the same hash.
- A second `location` detail for one person is refused.
- Writing a copy appends a history row; the last row is the current slot.
- The repo checks and Go tests pass.

### 3b. keyforge-decks — Add the built-in field toggles and the rename

- Settings with an eye toggle for notes, tags, wins/losses/rate and
  location (defaults: shown, shown, hidden, hidden) and a name for the
  Location field. The deck page and the tiles follow the toggles.

Acceptance:

- A test for the defaults and for a saved toggle and name; a hidden field is
  not on the deck page.
- `mage ui:check` passes; the settings dialog is checked in headless
  Chromium at phone and desktop widths.
- The repo checks pass.

### 3c. keyforge-amasser + keyforge-decks — Sync wins and losses with MV

- Read the MV win and loss counts of a deck in the sync (take the route from
  the MV HAR or The Archivist source) and write them to kf.c; the rate is
  computed. A route in keyforge-decks stores them for the owner only. Gate it
  with the capability `record`.

Acceptance:

- Sync tests with fakes in keyforge-amasser; a route test in keyforge-decks
  that user B cannot read the record of user A.
- `vp check`, `vp test`, and the keyforge-decks checks pass.

### 4. keyforge-decks — Add the location search terms and show copies

- `my.location=`, `my.location:` (box and column prefix),
  `my.location.status=`; fix `deckindex.CustomFieldName` if it refuses
  `.status`.
- The deck page shows each copy ("B215 · claimed", "D312 · clone"; not
  `owned`). Search tiles show the slot.

Acceptance:

- Parser and search tests for each term, with two copies in one slot.
- `mage ui:check` passes; the deck page and a tile are checked in headless
  Chromium at phone and desktop widths.
- The repo checks pass.

### 5. keyforge-amasser — Add the scan queue to the engine

- `Kfc` methods for the copies routes. `src/scan/queue.ts`: the queue
  steps of ADR 0001, statuses, pace and back-off, the local hash map, Add
  and Refile modes, File away, slot picks from the local data, clones, KV
  persistence so the queue survives a service worker restart.
- No `chrome.*` in the queue: it takes `Fetch`, `KV` and a clock.
- Layout and scan options go in `Settings` (synced to kf.c with the other
  settings).

Acceptance:

- Tests with fakes: a known `owned` hash skips MV; a 409 fetches the UUID
  at the same pace; `claimed`, `invalid` and `error` are still filed;
  Add keeps an existing slot ("Already filed at B215"); Refile frees the
  old slot; File away off files nothing; 429 doubles the wait to 2 min and
  resets after a success; MV calls are at least 5 s apart; a restart
  resumes the queue.
- A test asserts no request to a kf.c URL holds the code.
- `vp check` and `vp test` pass.

### 6. keyforge-amasser — Add the engine interface and the scan bridge messages

- `src/engine/api.ts` (the contract), the desktop engine in `bg.ts`, new
  messages (`SCAN`, `SCAN_QUEUE`, `SCAN_RETRY`, `SCAN_RETRY_ALL`, `SCAN_DISMISS_ALL`,
  `SCAN_STATUS`, `CLONE_LINK`, `CLONE_REFILE`, `CLONES_UNLINKED`) and the
  `SCAN_CHANGED` push through `content-amasser.ts`.
- Send `capabilities` in `HELLO` (`scan`, `locations`, `record`); `scan`
  only while MV access is granted.
- Build `dist/engine.js`: the engine as an ES module without `chrome.*`,
  for the app (phase 2; may wait).
- Skip MV without site access, and say so in the scan status.

Acceptance:

- Tests for the message handlers; answers to the page never hold a token
  or a code.
- The unpacked build loads in Chromium, and a fake page on the bridge gets
  a `SCAN_STATUS` answer.
- `vp check` and `vp test` pass.

### 7. keyforge.cards — Add the box layout setting with a live preview

- A structured layout editor on amasser.keyforge.cards/settings (rows with
  prefix, primary, secondary, suffix, leading zeros, capacity, per-box
  capacity and blocked ranges) with a live preview of the boxes and slot
  ranges, and errors. It stores the JSON `v: 2` of ADR 0002. The rules are
  the ones of task 2 (a small JS port in `js/amasser.js`, with the user's
  layout as a shared test case). An old text layout is shown converted.

Acceptance:

- `mage ui:check` passes; the settings page is checked in headless
  Chromium; the preview updates as the user types; an error names the line.
- Keyboard and screen reader labels pass the UI check.
- The repo checks pass.

### 8. keyforge.cards — Add the scan page at amasser.keyforge.cards/scan

- The camera (BarcodeDetector, with a JS QR fallback), a code field (a USB
  scanner types in it), the queue list, the banner, the slot in large text,
  Add / Refile, File away, reserved box picker, Mute, sounds and vibration,
  the clone prompt (scan the original, search by name, skip).
- The page uses only the `engine` object (from the bridge on desktop).
- Without the extension, the page explains how to install it.

Acceptance:

- `mage ui:check` passes; the page is checked in headless Chromium at phone
  and desktop widths with a fake engine; typing a code and Enter queues it.
- The camera starts only after a click.
- The page never sends a code to a kf.c URL (network check in Chromium).
- The repo checks pass.

### 9. keyforge.cards — List unlinked clones on the sync page

- A list of clones without a deck, with Link and Refile buttons, through
  the engine.

Acceptance:

- `mage ui:check` passes; the list is checked in headless Chromium with a
  fake engine.
- The repo checks pass.

### 10. keyforge-amasser — Release Amasser 2.5.0 with desktop scanning

- README feature list, then `vp run release 2.5.0`. The merge publishes.

Acceptance:

- The user did one real scan with the unpacked build: a new deck (201) and
  a known deck (409) both end `owned`, and the codes route gave the UUID.
  The PR body records the result.
- `vp check` and `vp test` pass.

### 11. keyforge-amasser — Add The Archivist CSV import to the engine

- `src/scan/archivist.ts`: the CSV parser (quotes, `""`, `\r\n`), the
  header check, the UUID order (`mv_id`, `deck_uuid`, then the codes route
  at the MV pace), clones, the hash, history in time order, "Mark these
  decks as mine" (on by default). No MV register calls.
- Engine messages `IMPORT_PREVIEW` and `IMPORT_RUN`.

Acceptance:

- A test on the exact header; a changed header gives a clear error.
- Tests: quoted fields, a clone with and without `mv_id`, an unmapped label
  gives "label / position", the last row is the current slot.
- A test asserts the request to kf.c holds hashes and UUIDs, no code.
- `vp check` and `vp test` pass.

### 12. keyforge.cards — Add the Archivist import page and the credit

- File pick, the label-to-box mapping table, the slot preview, the run
  with progress. Add The Archivist and jtrussell to the credits page.

Acceptance:

- `mage ui:check` passes; the page is checked in headless Chromium with a
  fake engine and a sample CSV; the file is read only in the browser (no
  upload in the network log).
- The repo checks pass.

## Phase 2: the Android app (starts after the user confirms desktop scanning)

### 13. keyforge-amasser — Add the Capacitor Android shell

- `app/` as in ADR 0003: `package.json`, `capacitor.config.ts` with
  `server.url` amasser.keyforge.cards, `vite.config.ts` with the alias to
  `../src`, `src/fetch.ts` (`CapacitorHttp`), `src/kv.ts`
  (`@capacitor/preferences`), `android/` in git.
- The engine bundle ships in the APK and is injected into
  amasser.keyforge.cards pages only, as `window.amasserEngine` (decision 2).
- `vp run release:app <version>` sets the version and makes the commit.
- `publish.yaml`: an Android job that builds a debug APK on pull requests
  that change `app/` (artifact only, no release).

Acceptance:

- The CI job builds the APK; the user installs it and reports that the
  scan page loads and finds the engine.
- `versionCode` is `major * 10000 + minor * 100 + patch` (test).
- `release:app` refuses an older version (test).
- `vp check` and `vp test` pass.

### 14. keyforge-amasser — Add the app sign-ins and the queue notification

- MV sign-in WebView and `auth` cookie read from `CookieManager`; kf.c
  sign-in WebView and `POST /api/extension/token`.
- The foreground service "Amasser: syncing 12 of 20", or the fallback
  notification if the user's screen-off test fails.

Acceptance:

- The user reports on a phone: MV sign-in works; a scan registers a deck;
  the queue goes on with the screen off (or the fallback shows).
- Tokens are only in native storage; no token in a WebView log.
- `vp check` and `vp test` pass.

### 15. keyforge.cards — Cache the scan page offline

- A service worker for `/scan` and its assets. Scans queue offline and send
  when the network returns.

Acceptance:

- In headless Chromium with the network off, `/scan` loads from the cache.
- `mage ui:check` and the repo checks pass.

### 16. infrastructure — Add the Android keystore keys to the amasser secret

- Add `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` to `secrets/amasser.sops.json`
  with the value `unset`. The user makes the keystore, keeps a backup
  outside GitHub, and fills the values with `sops`.

Acceptance:

- The sops file decrypts in CI and syncs to the `amasser` Secret Manager
  secret; no real secret value is in the PR.
- The repo checks pass.

### 17. keyforge-amasser — Sign the APK in CI and publish app releases

- The Android release job in `publish.yaml`: on a version change of
  `app/package.json`, Java 21, Android SDK, `npx cap sync android`,
  `./gradlew assembleRelease bundleRelease`, sign from the secret (stop
  with a clear error on `unset`), `app-vX.Y.Z` release with the APK,
  Discord post. Add `store/` with listing text and screenshots.

Acceptance:

- The job runs on `workflow_dispatch` on a branch build and fails with the
  `unset` message before the user fills the keystore.
- After the user fills it, a release commit makes an `app-v*` release with
  a signed APK (`apksigner verify` in the job).
- svu ignores `app-v*` tags (checked in the PR).
- `vp check` and `vp test` pass.

## Risks

- MV may change the 409 texts: the status becomes `error`, and a test holds
  the two known texts.
- `GET /api/decks/codes/{CODE}/` and the register header are not verified;
  the user verifies them in task 10.
- The MV register rate limit is unknown; the 5 s pace and back-off are the
  guard.
- The phone tests (WebView MV sign-in, screen-off JS) need the user's phone.
- Slot collisions between two devices; the user refiles.

### Decks of other users are marked as mine (2027-01-02)

kf.c keeps a Location only for the decks in the collection of the person. A deck that
MV says another user owns (`claimed`), and a deck of a URL, is marked as mine
(`POST /api/amasser/mine`, once for each deck and login) like an owned one, and goes
through the same stages (registered, labelled, waiting for Decks, done). The status
stays `claimed` and the message "Claimed by another user". The Archivist import marks
a deck that kf.c answers `unknown` for, and asks again after 1, 2 and 3 minutes before
it lists the deck as skipped.

### Scan round 3 (2027-01-02): the Archivist settings

The options of a scan (`mode`, `fileAway`, `reservedBox`) are replaced by stored
settings `{ layout, enabled, rescan, fill }`:

- `enabled` (default off for a new person): off registers, claims, names and marks the
  deck as mine, but gives no slot and never touches a location. A store from before the
  switch has no `enabled`: it is on when it has a layout, so that nobody stops getting
  slots. An old page that saves `{layout, fillGaps}` turns it on the same way.
- `rescan`: `keep` (default) leaves the slot of a deck that has one; `assign` gives a
  rescan a new slot.
- `fill`: `lowest` (default) takes the lowest empty slot, `last` the slot after the
  highest slot in use or taken (holes a person made stay empty). The old `fillGaps` is
  `lowest` when true, `last` when false, and `SCAN_SETTINGS` still answers `fillGaps`.
- While an old page is in use its per-scan options still count for that scan:
  `fileAway: false` gives no slot, `reservedBox` files into that box, `mode: "refile"`
  takes a new slot. The settings are read when the scan is placed (also after a restart);
  when they cannot be read nothing is filed, and `SCAN_ASSIGN` gives the slot later.
- State: `scanFillExamples {lowest, last}`, `scanNoSlots`, `scanBacklog`. Message
  `SCAN_ASSIGN` (capability `scan-assign`) gives a slot to the items that lack one; off
  answers `{ok:false,error:'Archivist is off'}`. Capability `scan-archivist`.
- A claimed deck that is not marked as mine gets no wait on `SCAN_ASSIGN` (Decks would
  not know it).
- The name of a deck comes from the MV register answer, the public codes route, a name
  route of kf.c (not there yet) or `GET /api/decks/v2/<id>/` with the MV login, and is
  tried again later a limited number of times.
