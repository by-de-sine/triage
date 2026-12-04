# Grooming

The list is meant to hold **what needs you**, so items have to leave it
without you pressing anything. Five things move an item on their own; the
first two were always there.

| What | When it acts | What it does | Who the action row names |
|---|---|---|---|
| **wake** | a snooze ends | back to open | `system` |
| **reconcile** | a state-shaped source reads its whole set | closes what has left the set, reopens what came back ([architecture](architecture.md#source)) | `source:<name>` |
| **settled** | every batch a source returns | closes an item the source says has stopped needing you | `source:<name>` |
| **expire** | every run, on the clock | closes news that has faded out | `system` |
| **recheck** | every `TRIAGE_RECHECK_EVERY_MIN` | asks the far end directly about open items its feed has gone quiet on, so `settled` can be true of them | — |

None of them is you: the reports count all three closures as *resolved
elsewhere*, and the ranker learns no preference from them.

## Settled

A source may declare `settled(item, { me, history })`, which returns a
reason or null. Both forges use the same reading of a thread
(`lib/forge.js`):

- **It is finished** — merged, closed, or no longer there — and nobody but
  you has spoken since it finished. A question asked under a merged pull
  request keeps it, until you answer.
- **You spoke last.** Once you have replied or reviewed, the wait is
  theirs. A bot commenting after you changes nothing. A pull request on
  which your review is still requested is the exception: a comment is not
  the review that was asked for.

A settled item is not reopened by the events that settled it: "your pull
request was merged" no longer brings back something you had closed. New
activity from a person reopens it as before. An issue held by the open set
(`TRIAGE_ISSUES`) is left to reconcile.

## Expire

Each source says which [time curve](ranking.md#the-rank) an item follows.
`fading` is the source saying nobody is waiting — a bot's comment, a
release, a merge of yours, a CRM note. Once such an item's time term is
under `TRIAGE_EXPIRE_BELOW` it is closed with an `expired` action. At the
default (0.01, with a twelve-hour half-life) that is a little over three
days. Items on any other curve never expire: they are somebody waiting, or
a fact that is still true. Nor does an item that *was* somebody waiting at
any point since it was last opened, even when its latest verdict is news —
a bot commenting under an unanswered question does not make the question
expire. That item leaves when it is settled. A pull request on which your review is
still requested follows `waiting` whatever its last verdict, so it does not
expire either.

## Recheck

A feed only mentions a thread when something on it notifies you, and your
own merge or your own reply never does. So a source may declare
`recheck(ctx)`: the runner hands it the `TRIAGE_RECHECK_TOP` highest-ranked
of its open items and the `TRIAGE_RECHECK_SWEEP` longest unchecked, it
asks the far end about each, and what it returns goes through the pipeline
like a poll. The top of the list is therefore never staler than one
interval, and everything else is reached in turn. GitHub implements it
([github](sources/github.md#recheck)).

## A source that stops being read

`sources/health.js` watches the runner's own record of each poll. A source
whose reads have failed for `TRIAGE_SOURCE_DOWN_MIN`, or that has not been
attempted at all for that long, becomes an item — `triage is not reading
github` — with the rule `source_down`: a P0, and an
[interrupt](interrupts.md) by default. It fires once per outage and is
resolved when the source is read again. The CRM is not watched this way
because it raises its own alarm (`crm_unread`).

A forge that cannot say who you are at boot is no longer switched off until
the next restart. It registers anyway, the question is asked again before
every poll, and each miss is a failed run — which is what the health source
sees.

## Configuration

| Variable | Default | |
|---|---|---|
| `TRIAGE_EXPIRE_BELOW` | `0.01` | the `fading` time term under which news leaves. `0` disables expiry |
| `TRIAGE_RECHECK_EVERY_MIN` | `15` | how often a source that can is asked about its open items. `0` disables it |
| `TRIAGE_RECHECK_TOP` · `TRIAGE_RECHECK_SWEEP` | `20` · `20` | how many per pass: the top of the list, then the longest unchecked |
| `TRIAGE_SOURCE_DOWN_MIN` | `30` | how long a source may go unread before that is a P0. `0` turns the health source off |
