# 0002: The location deck detail

Status: accepted (2026-12-17).

## Context

The user keeps the decks in boxes. Each letter is a column of boxes. Each
box has a number and a fixed size. The user wants Amasser to give each
scanned deck the next free slot, and to find a deck by its slot.

The Archivist (by jtrussell) did this with a free-text label and a position
counter. jtrussell asked the user to add its features to keyforge.cards
(kf.c).

kf.c has custom deck details (keyforge-decks `internal/tracking/fields.go`).
A detail is a number or one line of text of at most 32 characters. A person
has at most 12 details. The search reads a detail as `my.<name>`. A text
detail cannot keep a slot and a status apart.

## Decision

**Add a detail kind `location`. Its value on a deck is a list of copies.
Each copy has a slot, a status, an optional code hash, a clone flag and a
history. A layout in the Amasser settings makes the slots.**

### The kind

- A person has at most one `location` detail. Its default label is
  "Location". It counts toward the limit of 12 details.
- The value of a deck is a list of copies: the original and its clones.
- A copy has:
  - `slot`: a slot of the layout (`B215`), or free text (from an Archivist
    label without a box mapping, ADR 0004).
  - `status`: `pending`, `owned`, `claimed`, `invalid`, `error` or `clone`
    (ADR 0001).
  - `codeHash`: optional and hidden. ADR 0001 tells how it is made.
  - `clone`: true or false.
  - `history`: a list of (time, slot, status).
- A clone that is not linked to a deck is a copy without a deck. The Amasser
  sync page lists these clones with Link and Refile buttons.
- Two copies can have the same slot. kf.c does not check this. If the user
  finds a deck in the slot, the user refiles the new deck.

Store the copies in their own table, for example `deck_copies (user_id,
copy_id, deck_id null, slot, status, code_hash null, clone, updated_at)`
and `deck_copy_history`. The `location` detail is a view of the copies of
a deck.

### Search and display

- `my.location=B215` matches a deck with a copy in that slot.
- `my.location:B2` matches a deck with a copy in box B2. `my.location:B`
  matches column B.
- `my.location.status=claimed` matches a deck with a copy in that status.
- The deck page shows each copy: "B215 · claimed", "D312 · clone".
- The search tiles show the slot only.
- `owned` is the normal state, so the page does not show it.

Check that `deckindex.CustomFieldName` accepts the `.status` part. If not,
change the parser so that it does.

### The layout

The user writes the layout as text in the settings on
amasser.keyforge.cards/settings. The page shows a live preview of the boxes
and the slots. The layout syncs to the kf.c account with the other Amasser
settings.

```
# boxes   capacity  flags
A1-A2     60        reserved
B1-B2     100
B3        60        reserved
B4        100
C1-C5     100
D1-D6     100
E1-E6     100
```

- One line has a box or a box range, a capacity and optional flags.
- A box ID is letters and a number. `D1-D6` is the boxes D1 to D6.
- A `#` starts a comment.
- A slot is the box ID and the position, with leading zeros to the width
  of the capacity (at least 2 digits). Positions start at 0. Box A1 has
  the slots A100 to A159. Box B2 has the slots B200 to B299.
- The fill order is the order of the lines.
- The flag `reserved` keeps a box out of the automatic fill.

The layout above is an example. The syntax must work for any letters,
numbers and capacities.

### Fill rules

- **Append** (default): take the slot after the last slot that Amasser
  filled. Do not go back to gaps. If the box is full, go to the next box in
  the fill order, and skip the reserved boxes. After the last box, make a
  new box: the same letters, the next number, and the capacity of the last
  line (E6 → E7). Show the banner "Started new box E7".
- **Fill gaps** (a switch): take the lowest free slot in the fill order.
  Skip the reserved boxes.
- **Reserved box** (a picker): the user picks a reserved box. Amasser
  appends in that box. If the box is full, show an error.
- The device picks the slot from its local copy of the data, also when it
  is offline.

### Clones

- When the user scans a clone that has no link, the screen asks: "Clone:
  scan the original, search by name, or skip".
- Scan the original: the code of the original gives the deck (the hash map
  or `GET /api/decks/codes/{CODE}/`). The clone becomes a copy of that deck.
  This does not register the original again.
- Search by name: use the kf.c search.
- Skip: file the clone as a copy without a deck.

## Consequences

- Slots can collide when two devices file at the same time. The user fixes
  this with a refile.
- A new kind changes the detail form, the search parser and the deck page in
  keyforge-decks.
- The layout lives in the Amasser settings, not in keyforge-decks. The
  extension, the app and the scan page read it from there.

## Amendment 2026-12-30: the structured layout (version 2)

The text layout above is hard to read and cannot say that one box holds
60 decks while its neighbours hold 100, that a range of positions is
blocked, or that a label has a prefix. Replace it with a structured layout.
The text format stays readable: Amasser converts it to the structured form.

### Slot names

A slot is `prefix + primary + sep + secondary + position + suffix`.

- `prefix` and `suffix` are optional, 0 to 8 characters of `A-Z 0-9 . _ -`.
- `primary` is an index that counts up: letters (`A`..`E`) or numbers
  (`1`..`9`), with an optional minimum width ("leading zeros").
- `secondary` is an optional number index (`1`..`6`), with an optional
  minimum width. `A` and `1` make the box `A1`; `07` with width 2 makes `A07`.
- `sep` (amendment 2027-01-02) is an optional separator between the primary and
  the secondary index, 0 to 3 characters of `A-Z 0-9 . _ -`, empty by
  default. `A`, `-`, `1` make the box `A-1`. It needs a secondary index. A layout
  without `sep` is read as before.
- `position` starts at 0, with leading zeros to the width of
  `capacity - 1` and at least 2 digits (the rule of the text format). Box
  `A1` with capacity 60 has the slots `A100` to `A159`. A box with capacity
  100 has `A200` to `A299`.
- A box ID is `prefix + primary + sep + secondary + suffix`: `A1`, `X-B3`, `A-2`.
  A slot of the box is its ID with the position before the suffix.
- A box is one primary and one secondary of a group. A group makes every
  primary with every secondary (`A..B` with `1..2` makes A1, A2, B1, B2).

### The JSON

The layout is stored as one JSON text in the Amasser scan settings, and
syncs to kf.c with them. It has a version (`v`: 2) so that a later change
can read an old one.

```json
{
  "v": 2,
  "groups": [
    {
      "prefix": "",
      "primary": { "kind": "letters", "from": "A", "to": "A" },
      "secondary": { "from": 1, "to": 2, "leadingZeros": 0 },
      "sep": "",
      "suffix": "",
      "capacity": 100,
      "perBox": { "A1": 60 },
      "reserved": false
    }
  ],
  "blocked": [{ "box": "A2", "from": 90, "to": 99 }]
}
```

- `primary`: `{kind: "letters", from, to}` (1 to 8 capital letters, the same
  length on both ends; `A`..`E`, `AA`..`AZ`) or
  `{kind: "numbers", from, to, leadingZeros?}`. The `kind` may be left out when
  `from` and `to` say it: two strings are letters, two numbers are numbers.
- `secondary`: optional `{from, to, leadingZeros?}`. `leadingZeros` is the
  minimum width, 0 or missing for none.
- `sep`: optional string, 0 to 3 of `A-Z 0-9 . _ -`, between primary and secondary.
  Box IDs in `perBox` and `blocked` include it (`A-1`).
- `capacity`: the decks of a box, 1 to 10 000.
- `perBox`: optional `{boxId: capacity}`. The capacity of one box differs
  from the group (sleeved decks take more room).
- `reserved`: the group is not in the automatic fill (as the text flag).
- `blocked`: positions that Amasser never gives: `{box, from, to}`, both
  ends included.
- Limits: at most 1000 boxes, 200 groups, 1000 `perBox` and 1000 `blocked`
  entries. No two boxes may have the same slot name (`B1` with capacity
  1000 and `B10` with capacity 100 both have `B1050`).

### Old text

The text format keeps working. Each line becomes a group: the letters are a
one-letter-range primary (`AB` is a primary `AB`), the number range is the
secondary, the capacity and the `reserved` flag are the group's. `A1-A2 60
reserved` becomes a group `A`, `1..2`, capacity 60, reserved. The result is
the same boxes and the same slots as before. An Amasser setting that holds
text is read as text, and one that holds JSON with `"v": 2` as the structure.

### Taken slots

kf.c keeps the taken positions of each box as sorted ranges
(`{"A1": [[0, 14], [16, 59]]}`) and changes them when a copy is written.
A slot that a trade frees is removed from its range. The picker takes this
map as an input (`taken`), next to the set of slots that the device knows.
In append mode (the default) the picker goes on after the last slot it
filled and ignores gaps. In fill-gaps mode it takes the lowest free
position, and skips blocked positions in both modes.

### A slot that a person wrote (amendment 2027-01-02)

A Location is a text. When a person edits it, or Archivist imports it, it can
be `c1 24`, `C1-24` or `C1_24`. To tell that the slot is taken, the scanner
reads a text that is not an exact slot in one form: capitals, without spaces,
dashes, underscores and dots. The digits stay as written: there is no
arithmetic (`C1 5` is not `C105`), and the position has its full width. A text
that gives more than one box or position is ignored, as free text is. The
exact slots, and the slots of a new box after the last one (E7), read as
before.

## Amendment 2027-01-02: prefixes, empty ends, overlap (scan round 3)

- The `prefix` is any Unicode text, up to 16 code points, stored as typed: no upper case,
  no trim. Only control characters, bidi controls and zero-width characters are removed,
  except U+200D and U+FE0F, which emoji need. The import accepts the same characters
  (it still refuses U+200B, U+200C, U+200E, U+200F, U+2028 and U+2029). The `suffix` is no
  longer offered, but a stored one is read as before. `sep` keeps `A-Z 0-9 . _ -`.
- A person's text is matched with a simple case folding of each code point, independent of
  the locale. The stored text never changes. Punctuation and spaces between the parts of
  a slot are free.
- An empty end of a range is filled: letters go to `Z` (as many letters as the start),
  numbers to the next multiple of 10 above the start (4 gives 10, 32 gives 40, 156 gives
  160). The secondary index does the same. A given end is not changed.
- Groups must not overlap. Two groups overlap when they make the same prefix, sep and
  padding and their primary and secondary ranges meet: "Group 1 and group 2 overlap at
  A1-A5". Prefixes that differ only in case count as the same. The check of the same box
  ID stays.
- `boxSummary(layout)` returns `{ boxes, slots, groups: [{ first, last, perBox }] }` (the
  first two and the last two box IDs of each group), or null for a layout with errors.
