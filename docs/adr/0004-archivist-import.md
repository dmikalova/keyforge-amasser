# 0004: Import The Archivist scans

Status: accepted (2026-12-17).

## Context

The Archivist (github.com/jtrussell/the-archivist) records where each deck
is kept. jtrussell asked the user to add its features to keyforge.cards
(kf.c). Its users need a way to move their data.

The Archivist exports one CSV (`archivist-scans-YYYY-MM-DD.csv`):

```
scanned_at,label,position,deck_name,deck_id,deck_code,deck_uuid,mv_id,set_id,is_clone,name_source
```

- One row is one scan. The rows are oldest first. The file holds the full
  history.
- `deck_id` is the UUID for a URL scan, else the code. A clone keeps its
  `C-` code.
- `deck_code` is set for a code scan. `deck_uuid` is set for a URL scan.
- `mv_id` is set when The Archivist linked the deck (or a clone) to an MV
  deck.
- A field with `"`, `,` or a line break is in double quotes, with `""`
  for a quote. Lines end with `\r\n`.
- The export has no notes and no removals.

## Decision

**The import runs on the device (the extension or the app), because the
rows hold deck codes. kf.c gets only UUIDs, code hashes, slots and
history.**

### Steps

1. Read the CSV.
2. Show a mapping table: each Archivist label to a box of the layout
   (ADR 0002), or to "keep as text". A mapped row gets the slot box +
   position with leading zeros. An unmapped row gets the slot
   "label / position". Show a preview of the slots before the import.
3. For each `deck_id`, find the deck UUID:
   - Use `mv_id`, then `deck_uuid`.
   - For a row with only a code, call `GET /api/decks/codes/{CODE}/` at the
     MV pace (ADR 0001).
   - For a clone, make the code hash. If `mv_id` is set, link the clone to
     that deck. Else make a copy without a deck.
4. Compute the code hash of each code (ADR 0001).
5. Write the rows as copy history in time order. The last row of a
   `deck_id` is its current slot.
6. A switch "Mark these decks as mine" is on by default.

The import does not register decks in MV.

### Credit

- Add The Archivist and jtrussell to the kf.c credits page.

## Consequences

- A clone that The Archivist did not link becomes a copy without a deck.
  The user can link it later (ADR 0002).
- Notes and removals do not come across until The Archivist exports them.
  The user asked jtrussell to add them.
- If The Archivist changes its columns, the import breaks. Keep a test with
  the header above.

## Amendment 2027-01-02: a copy with the code hash

A row that has a deck code also gets a copy on kf.c
(`PUT /api/amasser/copies/{hash}`): the hash of the code (the same hash as a
scan), the deck ID, the status `owned` (`clone` for a clone) and the Location
text as the slot. A later scan of that code is known by the hash without Master
Vault. The job stores the hash, never the code; a row with only a deck ID has
no copy.

- The text goes first (`PUT /locations`), then the copy, so that only decks that
  kf.c has get a copy. The copy writes the same text again (the main text is
  the slots of the main copies of the deck: one copy gives the same text).
- A clone with a code is written by its copy only: kf.c gives a copy its own
  clone ordinal and writes the clone text. A text at the ordinal of the file as
  well would be there twice. A clone without a code goes by `PUT /locations`.
- The copies are a favour. Their requests are at least a second apart and have
  their own cap (1500 per job). After 3 failures, a 429 three times, or the cap,
  the job stops making copies, finishes the texts, and says that some decks
  were not saved for a quick lookup (a clone then goes by the text route). A
  lost sign-in still stops the job.
- The job reads the copies of kf.c once. A row gets no copy when the same hash
  is a copy already (its history and name stay), or when the deck has a main
  main copy under another ID (a `deck:` copy, slotted or not): a second main copy makes
  kf.c write both slots as the text ("A105, Shelf 3") over the imported one. A
  clone whose hash is a copy is skipped and listed. A clone of a deck that has
  other clone copies still gets its copy; kf.c gives it a free ordinal.

### Marking a deck as mine (2027-01-02)

A deck that kf.c answers `unknown` for is marked as mine (`POST /api/amasser/mine`), and
its text is sent again after 1, 2 and 3 minutes. Only an ID that the lookup of the row's
code gave, or the ID of a row that has no code, is marked. A row that has both an ID and a
code is not marked, because the file may contradict itself (a wrong ID would add an
unrelated deck): it is listed as skipped at once. Each mine request counts against the cap
of requests, and a 429 waits for Retry-After (at most three times).
