# The board

`/board` is the same store as [the list](using.md), cut by **theme** and
ordered by when *you* last touched each one. The list answers "what is
waiting on me" — the oldest wait first, flat. The board answers the other
question a person with a dozen fronts open has: "where was I, and what
state is each one in".

![The board: one band per theme, each a sentence of its name and its state word, with your last touch, the efforts in flight, what is waiting, and the nearest date](images/board.png)

`GET /api/themes` is the board for a program; `/api/themes/<name>` is one
card with every row of its theme ([API](api.md#the-board)).

## Themes

A theme is a name several things share: a repository, the company in the
CRM it is built for, a calendar, the worktrees cut from it.

- Each source already says which project an item belongs to
  ([architecture](architecture.md#source)); a source may say something
  different for the board with `theme`. The theme is the project's **last
  path segment, lowercased** — `acme/widgets` is `widgets` — so a
  repository and a worktree project of the same name meet with nothing
  configured.
- The `themes` block of the [preferences file](configuration.md#the-preferences-file)
  folds projects into a name of yours. A pattern is a glob over the
  project; `source:` in front confines it to one source (`efforts:` is the
  task page). The first match in file order wins, so a narrow entry goes
  above a wide one:

  ```json
  "themes": {
    "acme":  ["acme/*", "crm:Acme Corp", "efforts:widgets"],
    "leads": ["crm:*"]
  }
  ```

- An item whose source names no project — a ledger queue row — is on the
  **unsorted** card. Nothing is guessed.

## A card

A card is one band across the page, and every band has the same columns,
so any one of them can be read down the board. Headings between the bands
say where they fall in the order: by touch, *in the last day* down to *not
in thirty days*; by the clock, *already past* down to *no date*; by state,
the word.

| Part | What it says |
|---|---|
| **the word** | the theme's state, from the rules below, set after its name in the word's colour; its sentence is beneath it |
| **last touch** | the latest thing *you* did there in the last thirty days: an action in triage, an event at the far end whose actor is you, a commit in one of its worktrees, an agent of yours working. Somebody else's reply is not a touch, and neither is an idle agent in a tab you left open |
| **the clock** | the nearest date among its open items — a meeting's start, a task's due date, a ledger nudge — red inside two days or once past. No date is said as "no date on anything here" |
| **in flight** | the efforts from the [task page](#efforts), newest first: the worktree, its state, what is loose (`uncommitted`, `unpushed`, `quiet`), its agents, the pull request, the preview, and the handoff's next line. Finished and shelved efforts are a count |
| **waiting** | the open items by tier, and the first three in the list's own order. **All rows** opens the card to every row, with Done, Snooze, Later and an ask's choices |

### The word

Rules, first that fits — the tier's idea applied to a theme. Nothing is
stored and nothing is an opinion; the sentence says which rule fired.

| Word | When |
|---|---|
| **needs you** | an open P0 |
| **parked** | you parked it, and its date has not passed |
| **needs you** | an agent is blocked on you, or there is an open P1 |
| **running** | an agent is working |
| **in motion** | you touched it in the last 48 hours |
| **waiting on others** | a pull request is open and nothing is asked of you |
| **drifting** | an effort has work only this box holds, or has gone quiet — each named with its own age. The word grows heavier as it ages |
| **idle** | something is open, snoozed or sitting in a tab, and nothing above is true |
| **stable** | nothing open, nothing uncommitted |

Parked and stable themes have their own shelves beneath the rest.

## Order

Your last touch, newest first — the opposite of the list on purpose: when
you are jumping between fronts, the one you just left is the one you are
most likely going back to. The order menu (`o`) also sorts by the clock or
by state; it is a preference, kept in `localStorage`. The state counts in
the masthead narrow to one word; `/` finds a theme by name; `/board?open=<name>`
is a link to one card, opened.

**Keyboard:** `j`/`k` move, Enter opens a card, `p` parks or unparks it,
`o` changes the order, `/` finds, Esc closes or clears, `r` reloads, `t`
switches the colour scheme.

## Parking

**Park** says you set a theme down on purpose — for a day, a week, or
until you take it back — so it stops reading as one you forgot. It is the
one thing said about a theme rather than an item, and it is a fact about
what you did: a row in `theme_actions`, read back as the word. No item
changes state, nothing is re-ranked, and what interrupts you is unchanged.
A park is not a mute: an open P0 still reads **needs you**.

```bash
curl -X POST localhost:3300/api/themes/widgets/act -H 'content-type: application/json' -d '{"action":"park","until":"7d"}'
```

## Efforts

Triage knows what is waiting on you; it does not know what you have in
flight. `TRIAGE_NERVE_URL` names a task page that does — a box's own
page of worktrees, their pull requests, handoffs and agents, answering
`GET /api/state` — and the board draws its tasks as efforts beside the
items. Like the [ledger](sources/ledger.md), this is box-specific: it
reads one document shape, mapped in `lib/nerve-api.js`.

It is **not a source**. An effort is not an item, has no verdict, never
interrupts, and is never stored: the page is read when the board is, with
a twenty-second cache and a four-second timeout. Without it the board is
items only and says so; when it does not answer, the cards keep the last
read and the page says the efforts are stale.

| Variable | Default | |
|---|---|---|
| `TRIAGE_NERVE_URL` | unset | where this process reads the task page, e.g. `http://127.0.0.1:3200` — https unless it is loopback, and a redirect is not followed. Unset or `off`: items only. Under `TRIAGE_DEMO=1` the canned page from `test/` is used instead |
| `TRIAGE_NERVE_PAGE` | the URL above | where *you* open it — the link on an effort — when that is a public name in front of a loopback port |
