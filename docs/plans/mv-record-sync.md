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
