// forge.js — what the forge sources share: which rules observe *news*
// rather than a person waiting (nothing there gets more urgent by sitting),
// the time curve that follows from it, and the repository-list parser.
import { isBot, sameLogin } from './util.js';

export const NEWS = new Set(['state_change_on_mine', 'release', 'own_activity', 'bot_only', 'ambient', 'new_issue']);

/** Which curve time follows for a thread: a reply waiting on you gets more
 *  urgent as it sits; a merged pull request is news and goes stale. The
 *  rules that fired are what know which it is. */
export const threadTime = (item, { rules = [] } = {}) => {
  // A review still requested of you is somebody waiting whatever the last
  // verdict was about — a recheck can learn of the request with no new
  // event to re-tier the item, and news is what expires.
  if (item.data?.awaiting_review) return 'waiting';
  return item.kind === 'release' || (rules.length && rules.every((r) => NEWS.has(r))) ? 'fading' : 'waiting';
};

const FINISHED = new Set(['merged', 'closed', 'gone']);
const ASKS = new Set(['opened', 'comment', 'review_comment', 'review', 'review_request']);
const SAID = new Set(['comment', 'review_comment', 'review']);
const latest = (events) => events.reduce((m, e) => Math.max(m, Date.parse(e.ts) || 0), 0);

/** Whether a thread has stopped needing you, and why — what a forge source
 *  declares as `settled` (plan §17). Two ways it can:
 *
 *   - **it is finished at the far end** — merged, closed, or no longer
 *     there — and nobody but you has spoken since it finished. A merged
 *     pull request is the definition of done; a question asked under one
 *     after the merge is not.
 *   - **you spoke last.** The rules call a thread yours to answer when
 *     somebody replies after you; the same reading the other way round says
 *     that once you have answered, the wait is theirs. A reply brings it
 *     back through the reopen path, so nothing is lost by letting it go.
 *
 *  An open pull request on which your review is still requested
 *  (`data.awaiting_review`, which the far end clears when you review) is
 *  never "you spoke last": a comment is not the review that was asked for.
 *
 *  An issue the state half governs is left to `reconcile` entirely: it is in
 *  the list because it is true and unfinished, not because of who spoke,
 *  and it leaves when it leaves the open set. Bots
 *  are never "somebody", exactly as in the rules. */
export function threadSettled(item, { me, history = [] } = {}) {
  if (item.kind !== 'pull' && item.kind !== 'issue') return null;
  const state = item.data?.state;
  const finished = FINISHED.has(state);
  if (item.data?.mode === 'open') return null;
  const theirs = latest(history.filter((e) => ASKS.has(e.kind) && e.actor && !sameLogin(e.actor, me) && !isBot(e.actor) && !(e.kind === 'review_request' && e.data?.by_bot)));
  const mine = latest(history.filter((e) => SAID.has(e.kind) && sameLogin(e.actor, me)));
  // Gone is final whatever was said: an item nobody can open cannot be
  // answered, so the unanswered-talk exception below is not for it.
  if (state === 'gone') return 'it is no longer there';
  if (finished) {
    const at = Date.parse(item.data?.closed_at) || latest(history.filter((e) => e.kind === 'state' && FINISHED.has(e.data?.state)));
    // Unanswered talk after the close is the one thing that keeps it. A
    // close with no time on it cannot be compared, and is taken as final.
    if (at && theirs > at && theirs > mine) return null;
    return `it was ${state}`;
  }
  // Your review is still asked for, as the far end tells it now: whoever
  // spoke last, that is somebody waiting on you.
  if (item.data?.awaiting_review) return null;
  return mine && mine >= theirs ? 'you spoke last — the wait is theirs now' : null;
}

/** `owner/name, group/sub/project` — the repositories whose open issues are
 *  read as state. A URL is accepted; a bad entry is refused at boot. */
export function parseRepos(spec, { name = 'TRIAGE_GITHUB_ISSUES', host = 'github.com', nested = host !== 'github.com' } = {}) {
  const out = [];
  for (const part of String(spec || '').split(/[,\s]+/)) {
    const r = part.trim().replace(new RegExp(`^https?://${host.replace(/\./g, '\\.')}/`), '').replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    if (!r) continue;
    // GitHub is exactly owner/name; a GitLab project path may nest groups.
    // Names are case-insensitive on both; the first spelling is kept.
    if (!(nested ? /^[\w.-]+(\/[\w.-]+)+$/ : /^[\w.-]+\/[\w.-]+$/).test(r)) throw new Error(`${name}: ${part} is not ${nested ? 'group/project' : 'owner/name'}`);
    if (!out.some((x) => x.toLowerCase() === r.toLowerCase())) out.push(r);
  }
  return out;
}

export const sameRepos = (a, b) => JSON.stringify((a || []).map((s) => s.toLowerCase()).sort()) === JSON.stringify((b || []).map((s) => s.toLowerCase()).sort());
