# Master Vault casual record and notes sync (T-322, extension side)

The server side is in `keyforge-decks/docs/plans/mv-record-sync.md`. The server keeps the
data and **decides**; the extension reads MV, sends what MV has, and does what the answer says.

## What the extension reads and sends

- **Settings**: `GET /api/amasser/sync` gives `{conflictMode: mv|kfc|keep, syncNotes}` (default
  `keep`, `false`). Read at the start of each record sync, and again before any note call
  (slice 2). The dialog is on decks.keyforge.cards; the extension never writes them.
- **Scores**: from the MV list (`GET /api/users/v2/<id>/decks/`), `casual_wins` and
  `casual_losses` of each deck. Only those (`wins`/`losses` are organized play). A deck gets
  an item only if both are whole numbers from 0 to 1,000,000. The list shape is not
  confirmed by a capture: a run where no item of the pages read had the field records
  `unavailable` and sends nothing. No per-deck MV call is ever made for scores.
- **Send**: `PUT /api/amasser/scores` in batches of 200, `source: "mv"`. Every deck that was
  read goes each run (the server decides, and kf.c may have changed in `kfc` mode). Results:
  `ok`/`same` nothing; `push` writes the returned numbers to MV; `kept` is counted as a
  conflict; `unknown` is marked (`POST /api/amasser/mine`) and sent once more; `invalid` is
  counted and skipped.
- **Write to MV**: `POST /api/users/v2/<user>/decks/<deck>/casual_scores/` `{wins, losses}`
  (absolute, so it is idempotent) with `authorization` and `x-authorization: Token <token>`.
  One call each 5 s (the MV pace), doubled on a 429 (three tries, then the rest waits for the
  next run), at most 50 writes a run, a 401 or 403 signs the MV account out.
- `GET /api/amasser/scores` is not used: a record of kf.c for a deck that the run did not
  read would be written over a value of MV that we have not seen. A deck that MV lists with
  0/0 is sent, and the server answers `push` in `kfc` and `keep` mode.

## Which decks are read

The sync already reads the newest pages of the list (it stops at the first page with no new
deck). Their scores are used for free. Older decks are reached by a **cursor**: each run
reads at most 8 more pages (200 decks), from the page stored for the account
(`record.cursor.<mv id>`), at the normal page pace, and wraps to page 1 at the end of the
list. A big collection is covered over several runs and MV is never walked in one run.

## Where it runs

After the targets of the sync (the decks are marked as mine by then), before the DoK notes
step. It needs a connected keyforge.cards account and the keyforge.cards target on; a run
for a single account (`only`) skips it. A failure of the record sync is a logged error of the
run, not a stop. Nothing personal is logged: counts only, no deck names, notes or tokens.

## Status

`record.status` in the extension storage: time, mode, counts (ok, same, pushed, kept,
unknown, invalid, deferred), decks read, `unavailable`, and the error text (redacted).
Slice 3 exposes it (`MV_SYNC_STATUS`, capability `mv-record-sync`).

## Slices

1. Scores (this note, settings read, list fields, PUT scores, write back to MV).
2. Notes, opt in (`syncNotes`): one MV call for each deck at the MV pace with a cursor,
   `PUT /api/amasser/notes/mv`, write back, before the DoK notes sync.
3. Status message, capability, release notes line.

## Notes (slice 2)

Opt in on keyforge.cards (`syncNotes`, off by default). The record step reads the switch at the
start of the run; the note step reads it again before its first note call, and a switch that is
off (or a `403 notes_off`, which is not a sign-out of kf.c) ends the step with no MV note call.

- **Which decks:** the decks the extension knows for each MV account, from a cursor
  (`notes.cursor.<mv id>`, an index that wraps), at most 30 a run (`noteReads`). One MV call each
  (`GET /api/decks/v2/<uuid>/?links=cards,notes,accolades`, notes at `_linked.notes`), one call
  each 5 s, the wait doubled on a 429 (three tries, then the rest waits for the next run and the
  cursor stays at the deck that was not read).
- **Send:** `PUT /api/amasser/notes/mv`, `{deckId, note}` for each deck read, an empty text for a
  deck without a note, the newest note if MV has several. A note over 5000 characters is never
  sent (`invalid`). Batches of 200. `unknown` is marked mine and asked once more.
- **Write back:** `push` writes the text of kf.c: `POST /api/users/v2/<user id>/decks/<uuid>/notes/` `{text}`
  (201) if MV has no note, `PUT .../notes/<id>/` (200) if it has one. Never a DELETE. The same pace, 429 rule
  and cap (50 writes) as the scores. The URLs are user-scoped (confirmed by a HAR); the read stays
  the single-deck call.
- **Privacy:** the note text lives in the call only. No hash, no text in the log or the status;
  counts only (`record.notes`).
- **Order:** the record step, then this step, then the DoK notes step, so an MV note reaches DoK
  in the same run through the note of kf.c.

## Status surface (slice 3)

`MV_SYNC_STATUS` (allowed from the settings page like the other page requests) returns
`{record, notes, lines}`: the stored `record.status` and `record.notes` (counts and fixed texts
only) and `lines` in plain words. When the list had no casual field the first line says "Scores
unavailable: Master Vault did not give the casual wins and losses in its deck list, so no scores
were sent or changed on either site." A failed record sync replaces an old good status with an
error text, so the page never shows a stale success. Capability: `mv-record-sync`.

## After the review

- **Several MV accounts:** scores are kept by account and deck. A deck that more than one MV
  account lists (by the stored decks of every account, so across runs, and by this run's lists)
  is skipped for the scores and the notes, because its owner is not sure. It is counted
  (`shared`) and said in the status.
- **Values from the server** are checked like the list (whole number 0..1,000,000) before an
  MV write; a bad one is `invalid`.
- **The walk cursor** ends at the last page from the list count; a 404 beyond page 1 is the end;
  the cursor is saved when a page fails, and a page that fails in three runs is passed.
- **Status:** every skip (no kf.c, target off, no MV access, no MV account), an off switch and a
  failed step writes a status with a reason, and the lines show the time of the run.
- **Load:** a scan-triggered sync never starts the record walk or the MV note step; a background
  sync runs each at most once an hour (its own period); the button and a settings change always
  run them. All the MV calls of the record walk, the note reads and the writes take their turn at
  the one pace (`src/mvpace.ts`) that the scan queue and the import share: one call each 5 s,
  doubled on a 429 up to 2 min, back to 5 s after a good call.
