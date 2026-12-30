# Prepared notes

An interrupt about a pull request says who opened it and quotes the first
prose of its description. With a command configured, triage lets that command look first, and
the message leads with what it found:

> **Move ports without the overlap**
> acme/widgets · bob opened a pull request
> **Likely: merge** — Fixes the overlap and nothing else.
> CI is green and the new test fails without the change.
> Checked: diff · CI · review threads

**It is optional, and triage is whole without it.** Triage calls no model:
the command may be one, a linter, or ten lines of shell. With none
configured, every message is what it always was. What a command answers is
drawn on the message and the page; the tier, the rank and the state never
read it.

## What is prepared

A pull request is prepared when all of these hold; otherwise the usual
message goes out at once:

- the message [interrupts](interrupts.md), and one of the things the rules
  saw is somebody asking for a review (`new_pull_request`,
  `review_requested`). It need not be the verdict: a pull request whose
  description names you is a mention first, and is prepared all the same;
- the project is in `TRIAGE_PREPARE_PROJECTS`;
- **the author has landed work there before.** GitHub says so on the pull
  request (`CONTRIBUTOR`, or a collaborator, member or owner). Nothing a
  first-time contributor or a bot wrote is ever handed to the command.
  GitLab does not say, so nothing on GitLab is prepared yet;
- it is not a draft — and marking one ready later does not prepare it;
- the day's allowance is not spent.

## When you hear

The message waits for the notes, `TRIAGE_PREPARE_HOLD_MIN` at most. If the
command fails, the usual message goes at once with a line saying why. If it
is late, the usual message goes and the notes follow in a second one (or, in
the Slack app within the [coalesce window](interrupts.md), on the same one).
Anything else about the pull request that would interrupt meanwhile waits
too, and is told in that one message. The
quiet window still applies, so what arrives at night is ready by morning.

New commits queue another look once they have stopped for half an hour,
three runs per pull request in all. You are told only when the likely
action has changed; the page always has the newest.

One command runs at a time. A restart in the middle runs it again,
twice at most.

## The command

One executable, no arguments, no shell. It gets a request on stdin:

```json
{
  "item": { "key": "acme/widgets#12", "source": "github", "kind": "pull", "project": "acme/widgets", "number": 12,
            "title": "…", "url": "https://…", "author": "bob", "head": "4f2c…" },
  "previous": { "head": "91ab…", "action": "merge", "headline": "…" }
}
```

(`previous` is null on a first run) and prints one JSON object:

| Field | |
|---|---|
| `headline` | required: one sentence, 200 characters |
| `action` | what you will probably do, in a word or three: `merge`, `ask a question` |
| `why` | a sentence or two |
| `checked` | up to six short strings: what was actually looked at |
| `notes` | the long version, shown as text on `/prepared.html?item=<id>` |
| `draft` | a reply you could send, with a button to copy it |

Longer values are cut. A non-zero exit, a timeout or anything that is not
that object is a failure, and the message says which; for a non-zero exit it
quotes the last line of stderr.

It runs as you, with `PATH`, `HOME`, your user name and shell, the locale and
time zone, `TMPDIR` and the `XDG_*` variables, and **nothing else of triage's environment** — no token, no webhook. What it
may do with your own logins, and with a stranger's text and code, is up to
the command: see [SECURITY.md](../SECURITY.md#the-command-that-prepares-notes).

The smallest one that works:

```sh
#!/bin/sh
url=$(jq -r .item.url)
gh pr view "$url" --json additions,deletions,changedFiles \
  --jq '{headline: "\(.changedFiles) files, +\(.additions) −\(.deletions)"}'
```

## Configuration

| Variable | Default | |
|---|---|---|
| `TRIAGE_PREPARE_COMMAND` | — | the full path of the program. Unset is off |
| `TRIAGE_PREPARE_PROJECTS` | — | `owner/name`, comma-separated. Required with the command |
| `TRIAGE_PREPARE_HOLD_MIN` | `20` | how long a message may wait. `0` never waits: the notes always follow |
| `TRIAGE_PREPARE_TIMEOUT_MIN` | `45` | when the command, and everything it started, is stopped. A day (`1440`) at most, as for the wait |
| `TRIAGE_PREPARE_PER_DAY` | `10` | runs in any 24 hours, a run repeated after a restart included |
| `TRIAGE_URL` | — | where the page is published. With it, the message links to the notes |
