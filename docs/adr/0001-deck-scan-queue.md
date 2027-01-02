# 0001: Scan decks into Master Vault from Amasser

Status: accepted (2026-12-17).

## Context

The user scans new decks into Master Vault (MV) one at a time in the MV app
or on `www.keyforgegame.com`. Then Amasser syncs them to the other sites. The
user wants to scan a pile of decks fast, on desktop and on a phone, and let
Amasser register them at a safe pace.

Rules for this feature:

- The deck codes stay on the device of the user. They go only to MV.
  keyforge.cards (kf.c) never gets a deck code.
- The phone flow does not need a desktop browser that is open.

The MV register call (from a HAR of `www.keyforgegame.com`, 2026-12-16):

- `POST https://www.keyforgegame.com/api/decks/v2/`
- Headers: `X-Authorization: Token <auth cookie>`, `Accept: application/json`,
  `Content-Type: application/json`.
- Body: `{"code":"48G8C-4W793-7VMQH"}`.
- 201: `{"data":{...}}` with the deck: `id` (UUID), `name`, `expansion`,
  `cards`, `is_my_deck`.
- 409 with `"detail":"This deck is already in your collection..."`: the user
  already owns the deck.
- 409 with `"detail":"Master Vault Deck ownership of this deck is claimed by
  another user."`: another user owns the deck.
- Each call took 160 to 360 ms.

A 409 does not give the deck UUID. The Archivist gets a UUID from a code
with `GET /api/decks/codes/{CODE}/`. We did not test this route yet.

The deck QR codes have these forms:

| Form                                   | Example               | Use       |
| -------------------------------------- | --------------------- | --------- |
| Bare code (newer sets, for example DT) | `34XG8-7RFV6-H47MM`   | Register  |
| Code URL (older sets, for example AoA) | `.../deck/3H5M3-...`  | Register  |
| Clone code                             | `C-JG489-VXR3Q-RG8H6` | File only |
| Deck URL (`/deck-details/{uuid}`)      | MV and DoK links      | File only |

## Decision

**Amasser keeps a scan queue on the device. The queue registers each code
in MV at a 5 s pace, marks the deck as mine on kf.c, and files the deck in
a location (ADR 0002).**

### Parse

- Accept the four forms above. Make the code uppercase. Use the code regex
  `[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}`.
- Ignore a scan of the same code in the 3 s after the last scan of it.
- A clone code never goes to MV (MV gives 404). See ADR 0002 for clones.

### Code hash

- The device computes `codeHash = hex(sha256("amasser-code-v1:" + CODE))`.
- The hash has no salt for each user. Then the desktop and the phone get the
  same hash without a shared secret. The code space is about 30^15, so a
  hash cannot be reversed.
- kf.c stores the hash in the location copy of the deck (ADR 0002). kf.c
  never stores the code.
- The lookup is for one user only: "do you have a copy with this hash?".
  kf.c does not tell a user that another user scanned the same deck.
- The device keeps a copy of the hash map of the user, so the check works
  offline.

### Queue steps for one code

1. Look up the hash in the local map, then on kf.c.
2. If the deck is known with the status `owned`, do not call MV.
3. Else call the MV register route. Then set the status:

   | MV answer                        | Status    |
   | -------------------------------- | --------- |
   | 201                              | `owned`   |
   | 409 "already in your collection" | `owned`   |
   | 409 "claimed by another user"    | `claimed` |
   | 400 or 404                       | `invalid` |
   | 429, 5xx, network error          | `error`   |

4. If the answer has no UUID (409), get it with `GET /api/decks/codes/{CODE}/`
   at the same pace.
5. Mark the deck as mine on kf.c (`/api/amasser/mine`). Do this also for
   `claimed`: the user can make a claim against the other owner.
6. File the deck (ADR 0002), also for `claimed`, `invalid` and `error`. The
   user can file decks faster than the queue registers them. The status
   goes into the location, so the user can search for problems later.

A deck waits in the queue with the status `pending`. A clone gets the
status `clone`.

### Pace

- Send one MV call each 5 s.
- On a 429, double the wait, up to 2 min. Return to 5 s after a success.
- Write each 429 to the sync log, to find the real limit.
- Show a Retry button on each failed code, and a Retry all button.

### Scan modes

- **Add** (default): register, mark as mine, and file.
- **File away** switch (on by default): if off, the scan registers and marks
  as mine only. If the deck already has a location, show it.
- **Refile** mode: give the deck a new slot, also if it has a location. The
  old slot becomes free. The register steps still run if the deck is not
  `owned`.
- In Add mode, a deck that already has a location keeps it. The screen shows
  "Already filed at B215".

### Feedback

- The camera stays open and scans one deck after the other.
- Each result gives a short sound and a vibration. `claimed`, `invalid` and
  `clone` have a different sound. A Mute switch turns the sounds off.
- The screen shows the slot in large text, for example "→ B237".
- A large banner shows the queue state: "All 20 decks synced" or
  "Leave open to finish: 8 left, about 40 s".

### Where the queue runs

- Desktop: in the extension service worker. The scan page on
  amasser.keyforge.cards/scan sends codes to it through the `postMessage`
  bridge. The queue continues after the tab closes.
- Android: in the app (ADR 0003).
- The page talks to one `engine` interface in both cases (ADR 0003).

## Consequences

- The 409 status comes from the `detail` text. If MV changes the text, the
  status becomes `error`. Keep a test with the two texts from the HAR.
- `GET /api/decks/codes/{CODE}/` is not tested yet. Test it before the
  build depends on it.
- A deck that the user registered before this feature has no hash on kf.c.
  Its first scan calls MV, gets a 409, and then stores the hash.
- The MV web uses `X-Authorization`. The current Amasser GET calls use
  `Authorization: Token`. Use the header that the register route accepts.

## Amendment 2027-01-02: the Archivist settings and the importing stage

The scan options move to the stored settings `{ layout, enabled, rescan, fill }` (plan,
"Scan round 3"). A store without `enabled` is on when it has a layout. The stage
`waiting` is `importing`: the queue polls only the oldest waiting item, one deck a
request, 5 s after kf.c accepted it, then the gap grows by 1.3 up to 60 s, 27 polls in
all. `SCAN_ASSIGN` gives a slot to the items that lack one.
