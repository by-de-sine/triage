// github — the notifications inbox, plus the comment diff the inbox cannot
// give you. Polls /notifications honouring Last-Modified (304 is free) and
// X-Poll-Interval (the API says how often). For each thread that moved
// since the cursor last saw it: the subject (issue or PR), and for those,
// the comments, review comments and reviews since the item was last seen.
// Emits normalised events; never writes tiers. Owns its cursor.
//
// **And a second mode, since plan §12.3 item 2: open issues as state.** The
// inbox is a feed of activity on threads you are subscribed to, and it
// carries almost no issues — GitHub does not notify you about your own,
// and an issue filed and never commented on is not activity (§12.1). So
// for the repositories `TRIAGE_ISSUES` names, the source also reads the
// whole *open set* every few minutes, upserts each issue as an item with
// `data.mode = 'open'`, and hands the runner that set to `reconcile`
// against (§12.2): an issue closed on GitHub leaves the set and is
// resolved here, attributed to the source; one reopened comes back. The
// set governs only the items its own mode ingested — a pull request from
// the inbox is not "gone" for being absent from a set it was never in —
// and the ingestion mode is recorded on the item for that reason.
//
// **And a recheck, since plan §17.** The inbox only speaks of a thread when
// something on it notifies you, and your own merge or your own reply never
// does — so an item can sit at the top of the list for months saying
// "someone is waiting on you" about a thread you closed that afternoon.
// `recheck` is handed open items by the runner, asks GitHub about each one
// directly (one subject call; the comment lists only when it has moved),
// and returns them as batches; `settled` then says which have stopped
// needing you.
//
// Cursor: { last_modified, threads: { [thread id]: { updated_at, seen, key } },
//           issues: { read_at, repos, open: [key], complete, error } }.
// A thread whose updated_at has not moved costs nothing; one that has costs
// one subject call and, for issues and PRs, up to three list calls. The
// open set costs one list call per repository per page, once per cadence.
import { isBot, nextLink, sameLogin } from '../lib/util.js';
import { threadTime, threadSettled, sameRepos } from '../lib/forge.js';

const KINDS = { PullRequest: 'pull', Issue: 'issue', Commit: 'commit', Release: 'release', Discussion: 'discussion', CheckSuite: 'checks', RepositoryInvitation: 'invitation', SecurityAlert: 'alert' };
const ROLE_BY_REASON = { author: 'authored', mention: 'mentioned', team_mention: 'mentioned', review_requested: 'review_requested', assign: 'assigned', comment: 'commented', state_change: 'subscribed', subscribed: 'subscribed', manual: 'subscribed', ci_activity: 'subscribed', invitation: 'subscribed', security_alert: 'subscribed' };
const VOUCHED = { CONTRIBUTOR: 'has landed work here before', COLLABORATOR: 'is a collaborator', MEMBER: 'is a member of the organization', OWNER: 'owns the repository' };
const CURSOR_TTL_MS = 30 * 86_400_000;
const MAX_PAGES = 20; // 1,000 threads; a safety cap, not a design limit
const ISSUE_PAGES = 10; // 1,000 open issues per repository; the same kind of cap
/** A recheck is housekeeping: it stops well before the inbox would. */
const RECHECK_FLOOR = 500;
const lower = (s) => String(s || '').toLowerCase();

export function itemKey(n) {
  const num = /\/(\d+)$/.exec(n.subject?.url || '');
  if (num && (n.subject.type === 'PullRequest' || n.subject.type === 'Issue')) return `${n.repository.full_name}#${num[1]}`;
  return `${n.repository.full_name}@${String(n.subject.type).toLowerCase()}:${(n.subject.url || n.id).split('/').pop()}`;
}

function htmlUrl(n, webBase = 'https://github.com') {
  const base = n.repository?.html_url || `${webBase}/${n.repository?.full_name}`;
  const tail = (n.subject?.url || '').split('/').slice(-2).join('/'); // "pulls/12" or "commits/sha"
  if (!tail) return base;
  return `${base}/${tail.replace(/^pulls\//, 'pull/').replace(/^commits\//, 'commit/')}`;
}

export default {
  name: 'github',
  every: 60_000,
  describe: 'GET /notifications (unread) with If-Modified-Since; per moved thread the subject, then comments, review comments and reviews since last seen',

  /** M5: how time changes what one of these is worth (plan §11.4 item 2).
   *  The source declares the shape and lib/rank.js applies it, the way the
   *  source already declares its own cursor and its own clock.
   *
   *  **Which curve depends on what the thread is, and the rules are what
   *  know that** — so the match set comes in with the item. A reply waiting
   *  on you gets *more* urgent as it sits, because the wait is the cost. A
   *  pull request of yours that merged two months ago is **news**, and news
   *  goes stale: nobody is waiting, and the only thing ageing does to it is
   *  make it less worth reading. Running the whole backlog through the
   *  first curve put 34 "your pull was merged" rows at the top of the list
   *  and nothing else anywhere near it, which is a bad list even when every
   *  row in it is scored correctly (plan §11.4 item 6). */
  time: threadTime,

  /** Plan §17: when one of these has stopped needing you — merged, closed
   *  or gone, or you spoke last. The reading is the thread's, so both
   *  forges share it (lib/forge.js). */
  settled: threadSettled,

  /** Plan §17: GitHub's present word on items the inbox may never mention
   *  again. One subject call each; a thread that has not moved since it was
   *  last read costs nothing more. A thread that is no longer there (404,
   *  410) comes back with the state `gone`, which `settled` reads as
   *  finished — an item nobody can open is not waiting on anybody. Stops
   *  early, leaving the rest unchecked for the next pass, when the token's
   *  hourly allowance runs low: the inbox needs it more. */
  async recheck({ api, items = [], me, log = () => {} }) {
    const batches = [], checked = [];
    for (const item of items) {
      if (item.kind !== 'pull' && item.kind !== 'issue') { checked.push(item.key); continue; }
      if (api.rate.remaining != null && api.rate.remaining < RECHECK_FLOOR) { log(`rate limit low (${api.rate.remaining}); recheck stops at ${checked.length} of ${items.length}`); break; }
      try { batches.push(await rethread(api, item, me)); }
      catch (e) { log(`${item.key}: recheck — ${e.message}`); }
      // Checked even when it failed: one thread that always errors must not
      // hold its place at the front of every sweep.
      checked.push(item.key);
    }
    return { batches, checked };
  },

  /** Plan §14.3: what a "project" is here, for the scoped layers of what
   *  interrupts you and of what a project is worth. A repository, which is
   *  the unit you already think in and the one `TRIAGE_ISSUES` and
   *  `TRIAGE_RANK_PREFER` already name. Delivery asks the source rather
   *  than reading `item.repo` itself, because a source whose projects are
   *  not repositories must not have to pretend they are. */
  project: (item) => item.repo || null,

  /** Plan §19: why this author's work may be looked at before you ask, or
   *  null. GitHub says what an author is to the repository on the pull
   *  request itself; `CONTRIBUTOR` is somebody with a commit already on it,
   *  the line GitHub draws for running a fork's checks without approval. */
  vouch(item) {
    const { author, association } = item.data || {};
    if (!author || isBot(author)) return null;
    return VOUCHED[association] ? `${author} ${VOUCHED[association]}` : null;
  },

  /** Who the items belong to on GitHub: `GITHUB_USER`, else `GET /user`,
   *  resolved once at boot (server.js) and handed to every rule as `me`. */
  async whoami({ api, user = null }) { return user || (await api.get('/user')).body.login; },

  /** What Done does on GitHub: the thread is marked read, so the two
   *  inboxes agree. A mark that fails — no thread id, a token without the
   *  scope, GitHub down — is a sentence on the action row, never a thrown
   *  error: the local state changes either way (lib/actions.js). */
  async mark(item, { api }) {
    const id = item.data?.thread_id;
    if (!id) return 'not marked read: no thread id on the item';
    if (!api) return 'not marked read: no GitHub client';
    try { await api.request('PATCH', `/notifications/threads/${id}`); return 'marked read'; }
    catch (e) {
      const why = e.status === 403 || e.status === 404 ? `${e.message} — the token needs the notifications scope (a classic token's repo scope carries it)` : e.message;
      return `not marked read: ${why}`;
    }
  },

  /** Two halves, the state half first so the feed half knows which issues
   *  the open set governs.
   *  @returns {Promise<{batches: Array<{item, events}>, cursor, every, status}>} */
  async poll(ctx) {
    const { cursor, issues = null, now = new Date(), log = () => {} } = ctx;
    const prev = cursor || { last_modified: null, threads: {} };
    const repos = issues?.repos || [];
    const st = repos.length ? await openIssues({ ...ctx, prev, repos, everyMs: issues.everyMs ?? 5 * 60_000, now, log }) : null;
    // What the set governs, for the feed half: the set just read *and* the
    // one before it. An issue that left the set on this very read may have
    // its closing notification in this very inbox, and if the inbox wrote
    // it without the mode, reconcile — which runs after — would not speak
    // for it, and it would sit open with a closed state on it.
    const governed = new Set(st ? [...(prev.issues?.open || []), ...(st.cursor.open || [])] : []);
    const fd = await inbox({ ...ctx, prev, governed, now, log });
    // The issues half of the cursor survives a 304 on the inbox, and is
    // dropped when the mode is off — a set nobody reads must not be
    // reconciled against later.
    const next = { ...fd.cursor, ...(st ? { issues: st.cursor } : {}) };
    return { batches: [...(st?.batches || []), ...fd.batches], cursor: next, every: fd.every, status: st ? `${fd.status}; ${st.status}` : fd.status };
  },

  /** The current open set, for the runner to resolve against (plan §12.2),
   *  and which items it speaks for. From the cursor, not the network: the
   *  set is exactly what the last read ingested. `null` when the mode is
   *  off or nothing has been read yet — there is nothing to say. */
  reconcile({ cursor, issues = null }) {
    const repos = issues?.repos || [];
    const st = cursor?.issues;
    if (!repos.length || !st) return null;
    const watched = new Set(repos.map(lower));
    const same = sameRepos(st.repos, repos);
    return {
      keys: st.open || [],
      complete: !!st.complete && same,
      error: same ? st.error || null : 'the repository list changed since the last read',
      governs: (item) => item.kind === 'issue' && item.data?.mode === 'open' && watched.has(lower(item.repo)),
    };
  },

  /** What /api/sources shows: the conditional stamp and how many threads are
   *  remembered, not the whole per-thread map; and the open set's size. */
  describeCursor(state) {
    if (!state || typeof state !== 'object') return state;
    const out = { last_modified: state.last_modified || null, threads: Object.keys(state.threads || {}).length };
    if (state.issues) out.issues = { repos: (state.issues.repos || []).length, open: (state.issues.open || []).length, complete: !!state.issues.complete, read_at: state.issues.read_at || null };
    return out;
  },
};


/** The feed half: the inbox, as it always was. `governed` is the open set
 *  the state half just read, so an issue the inbox brings that is in it
 *  is written in the state mode's shape and stays under its authority. */
async function inbox({ api, prev, me, now, log, all = false, governed = new Set() }) {
  const threads = { ...(prev.threads || {}) };
  const nowIso = now.toISOString();
  // per_page is capped at 50 on this endpoint; follow rel="next" so an
  // inbox past that is read whole. Only the first page is conditional.
  const res = await api.get(`/notifications?all=${all}&participating=false&per_page=50`, { ifModifiedSince: prev.last_modified || undefined });
  const every = Math.max(30, parseInt(res.headers.get('x-poll-interval') || '60', 10)) * 1000;
  if (res.status === 304) return { batches: [], cursor: { last_modified: prev.last_modified, threads: prev.threads || {} }, every, status: 'not modified' };
  const list = Array.isArray(res.body) ? [...res.body] : [];
  let next = nextLink(res.headers.get('link'));
  for (let i = 0; next && i < MAX_PAGES; i++) {
    const page = await api.get(next);
    if (Array.isArray(page.body)) list.push(...page.body);
    next = nextLink(page.headers.get('link'));
  }
  // A scan cut short by the cap must not advance Last-Modified, or the
  // threads it never reached would be skipped by the next 304.
  let complete = !next;
  if (!complete) log(`inbox exceeds ${MAX_PAGES * 50} threads; read the first ${list.length}, Last-Modified not advanced`);
  const batches = [];
  let fetched = 0, skipped = 0;
  for (const n of list) {
    const known = threads[n.id];
    if (known && known.updated_at === n.updated_at && !known.review_request_next) { skipped++; threads[n.id] = { ...known, seen: nowIso }; continue; }
    if (api.rate.remaining != null && api.rate.remaining < 50) { complete = false; log(`rate limit low (${api.rate.remaining}); leaving ${n.repository.full_name} for the next poll`); continue; }
    try {
      const reviewRequestsSince = known && Object.hasOwn(known, 'review_requests_since') ? known.review_requests_since : known?.updated_at || null;
      const { reviewRequestNext, ...b } = await thread(api, n, known, me, governed, reviewRequestsSince);
      batches.push(b);
      if (reviewRequestNext) complete = false;
      threads[n.id] = { updated_at: reviewRequestNext ? known?.updated_at || null : n.updated_at, seen: nowIso, key: b.item.key, review_requests_since: reviewRequestsSince, ...(reviewRequestNext ? { review_request_next: reviewRequestNext } : {}) };
      fetched++;
    } catch (e) {
      complete = false;
      log(`${n.repository.full_name} ${n.subject.type} ${n.subject.title}: ${e.message}`);
    }
  }
  if (complete) for (const [id, t] of Object.entries(threads)) if (now - Date.parse(t.seen || 0) > CURSOR_TTL_MS) delete threads[id];
  const lm = res.headers.get('last-modified');
  return { batches, cursor: { last_modified: complete ? (lm || prev.last_modified) : prev.last_modified, threads }, every, status: `${list.length} unread, ${fetched} read, ${skipped} unchanged` };
}

/** The state half: the open issues of every watched repository, whole, once
 *  per cadence. Between reads the cursor's set stands. A repository that
 *  cannot be read whole — a failed call, or more pages than the cap — makes
 *  the set incomplete, and an incomplete set resolves nothing (§12.2); what
 *  *was* read is still ingested. Returns `{ batches, cursor, status }`. */
async function openIssues({ api, prev, repos, everyMs, me, now, log }) {
  const was = prev.issues || null;
  const nowIso = now.toISOString();
  const due = !was || !sameRepos(was.repos, repos) || now - Date.parse(was.read_at || 0) >= everyMs;
  if (!due) return { batches: [], cursor: was, status: `open set of ${repos.length} repo${repos.length === 1 ? '' : 's'} not due` };
  // The inbox remembers the thread behind a key; the state half writes it
  // onto the item so Done can still mark the thread read (lib/actions.js).
  const byKey = new Map();
  for (const [id, t] of Object.entries(prev.threads || {})) if (t.key) byKey.set(t.key, id);
  const seen = new Set(was?.open || []);
  const batches = [], open = [];
  let complete = true, error = null, failed = 0;
  for (const repo of repos) {
    if (api.rate.remaining != null && api.rate.remaining < 50) { complete = false; error = error || `rate limit low (${api.rate.remaining}); ${repo} not read`; log(error); continue; }
    try {
      const { list, whole } = await api.listPages(`/repos/${repo}/issues`, { pages: ISSUE_PAGES, params: { state: 'open', sort: 'updated', direction: 'asc' } });
      if (!whole) { complete = false; error = error || `${repo} has more than ${ISSUE_PAGES * 100} open issues; read the first ${list.length}`; log(error); }
      for (const s of list) {
        if (s.pull_request) continue;   // the issues endpoint lists pull requests too
        const b = openIssue(repo, s, me, { thread_id: null, first: false, nowIso });
        b.item.data = { ...b.item.data, ...(byKey.get(b.item.key) ? { thread_id: byKey.get(b.item.key) } : {}) };
        if (!seen.has(b.item.key)) b.events.unshift({ key: `github:opened:${b.item.key}`, ts: s.created_at, kind: 'opened', actor: b.item.data.author, body: s.body || '', url: s.html_url, data: {} });
        batches.push(b);
        open.push(b.item.key);
      }
    } catch (e) {
      complete = false; failed++; error = error || `${repo}: ${e.message}`;
      log(`${repo}: open issues — ${e.message}`);
    }
  }
  return {
    batches,
    cursor: { read_at: nowIso, repos: [...repos], open, complete, error },
    status: `${open.length} open issue${open.length === 1 ? '' : 's'} in ${repos.length - failed} of ${repos.length} repo${repos.length === 1 ? '' : 's'}${complete ? '' : ' (incomplete)'}`,
  };
}

/** One open issue, as the state mode writes it: the item carries what the
 *  state rules read (`assignees`, `author`, `state`) and the mode; the
 *  events are `opened` on first sight (the same key the inbox would use, so
 *  the two never double it) and one `open` per `updated_at` — a change on
 *  GitHub re-tiers it, an unchanged issue emits nothing new. */
function openIssue(configured, s, me, { thread_id, first, nowIso }) {
  // The repository as GitHub spells it, not as the .env did: `items` is
  // unique on the key exactly, and the inbox keys on `repository.full_name`,
  // so `acme/widgets#4` and `Acme/widgets#4` would be two rows.
  const repo = /\/repos\/([^/]+\/[^/]+)$/.exec(s.repository_url || '')?.[1] || configured;
  const key = `${repo}#${s.number}`;
  const author = s.user?.login || null;
  const assignees = (s.assignees || []).map((u) => u.login).filter(Boolean);
  const data = issueData(s, { mode: 'open', ...(thread_id ? { thread_id } : {}) });
  const item = { source: 'github', key, kind: 'issue', title: s.title, url: s.html_url, repo, actors: [...new Set([author, ...assignees].filter(Boolean))],
    my_role: sameLogin(author, me) ? 'authored' : assignees.some((a) => sameLogin(a, me)) ? 'assigned' : null, last_activity: s.updated_at, last_seen: nowIso, data };
  const events = [];
  if (first) events.push({ key: `github:opened:${key}`, ts: s.created_at, kind: 'opened', actor: author, body: s.body || '', url: s.html_url, data: {} });
  events.push({ key: `github:open:${key}:${s.updated_at}`, ts: s.updated_at, kind: 'open', actor: null, body: null, url: s.html_url, data: { assignees, labels: data.labels, comments: s.comments ?? null } });
  return { item, events };
}

/** The fields both halves write for an issue or pull request, from the same
 *  API shape, so whichever half wrote last the item still says what the
 *  rules need. `upsertItem` replaces `data` whole; that is why. */
function issueData(s, extra = {}) {
  return {
    type: s.pull_request ? 'PullRequest' : 'Issue', number: s.number, state: s.merged || s.merged_at ? 'merged' : s.state, closed_at: s.merged_at || s.closed_at || null, author: s.user?.login || null, draft: !!s.draft,
    assignees: (s.assignees || []).map((u) => u.login).filter(Boolean), labels: (s.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean),
    // A pull request's newest commit, and what its author is to the repository.
    ...(s.head?.sha ? { head: s.head.sha } : {}), ...(s.author_association ? { association: s.author_association } : {}),
    ...extra,
  };
}

/** Whether your review is requested on this pull request right now. GitHub
 *  takes you off `requested_reviewers` when you submit one, so this is the
 *  far end's own answer to "is somebody still waiting on my review" — what
 *  keeps `settled` from reading a comment of yours as the answer. Absent
 *  rather than false, so an item that was never asked carries nothing. */
const awaiting = (s, me) => ((s.requested_reviewers || []).some((u) => sameLogin(u.login, me)) ? { awaiting_review: true } : {});

/** One thread -> {item, events}. `known` is the cursor's memory of it;
 *  `governed` is the open set the state half speaks for. */
async function thread(api, n, known, me, governed = new Set(), reviewRequestsSince = null) {
  const kind = KINDS[n.subject.type] || String(n.subject.type).toLowerCase();
  const key = itemKey(n);
  const since = known?.updated_at || null;
  const events = [];
  const item = { source: 'github', key, kind, title: n.subject.title, url: htmlUrl(n, api.webBase), repo: n.repository.full_name, actors: [], my_role: ROLE_BY_REASON[n.reason] || 'subscribed', last_activity: n.updated_at, last_seen: n.updated_at, data: { reason: n.reason, thread_id: n.id, type: n.subject.type } };
  // The notification itself is an event: it is what the inbox knows, and it
  // is the one thing guaranteed fresh on every thread that moved.
  events.push({ key: `github:notif:${n.id}:${n.updated_at}`, ts: n.updated_at, kind: 'notification', actor: null, body: null, url: item.url, data: { reason: n.reason } });

  if (kind !== 'pull' && kind !== 'issue') return { item, events };
  const s = (await api.get(n.subject.url)).body;
  const num = s.number;
  const author = s.user?.login || null;
  item.title = s.title || item.title;
  item.url = s.html_url || item.url;
  // The same fields the state half writes, plus what only the inbox knows;
  // and the mode, when the open set governs this issue, so an inbox write
  // does not take it out from under reconcile.
  item.data = issueData(s, { reason: n.reason, thread_id: n.id, ...(kind === 'issue' && governed.has(key) ? { mode: 'open' } : {}), ...awaiting(s, me) });
  if (sameLogin(author, me)) item.my_role = 'authored';
  const actors = new Set(author ? [author] : []);
  if (!since) events.push({ key: `github:opened:${item.repo}#${num}`, ts: s.created_at, kind: 'opened', actor: author, body: s.body || '', url: s.html_url, data: {} });
  if (s.merged_at && (!since || s.merged_at > since)) events.push({ key: `github:merged:${item.repo}#${num}`, ts: s.merged_at, kind: 'state', actor: s.merged_by?.login || null, body: 'merged', url: s.html_url, data: { state: 'merged' } });
  else if (s.closed_at && s.state === 'closed' && (!since || s.closed_at > since)) events.push({ key: `github:closed:${item.repo}#${num}:${s.closed_at}`, ts: s.closed_at, kind: 'state', actor: null, body: 'closed', url: s.html_url, data: { state: 'closed' } });
  let reviewRequestNext = null;
  if (kind === 'pull' && (s.requested_reviewers || []).some((u) => sameLogin(u.login, me))) {
    reviewRequestNext = known?.review_request_next || `/repos/${item.repo}/issues/${num}/events?per_page=100`;
    for (let page = 0; reviewRequestNext && page < MAX_PAGES; page++) {
      const requests = await api.get(reviewRequestNext);
      for (const r of requests.body || []) {
        if (r.event !== 'review_requested' || !sameLogin(r.requested_reviewer?.login, me)) continue;
        if (reviewRequestsSince && r.created_at <= reviewRequestsSince) continue;
        const requester = r.review_requester?.login || r.actor?.login || null;
        actors.add(requester);
        events.push({ key: `github:review_request:${r.id}`, ts: r.created_at, kind: 'review_request', actor: requester, body: null, url: s.html_url, data: { id: r.id, by_bot: isBot(requester) } });
      }
      reviewRequestNext = nextLink(requests.headers.get('link'));
    }
  }
  await talk(api, item.repo, num, kind, since, actors, events);
  item.actors = [...actors].filter(Boolean);
  const latest = events.reduce((m, e) => (e.ts > m ? e.ts : m), n.updated_at);
  item.last_activity = latest;
  return { item, events, reviewRequestNext };
}

/** What was said on a thread since `since`: comments, and for a pull
 *  request its review comments and reviews. Appended to `events` under the
 *  keys every reader of a thread uses, so the inbox and a recheck never
 *  double one. */
async function talk(api, repo, num, kind, since, actors, events) {
  const repoPath = `/repos/${repo}`;
  const comments = await api.list(`${repoPath}/issues/${num}/comments`, { params: { since } });
  for (const c of comments) {
    actors.add(c.user?.login);
    events.push({ key: `github:comment:${c.id}`, ts: c.created_at, kind: 'comment', actor: c.user?.login || null, body: c.body || '', url: c.html_url, data: { id: c.id, edited: c.updated_at !== c.created_at } });
  }
  if (kind !== 'pull') return;
  const rcs = await api.list(`${repoPath}/pulls/${num}/comments`, { params: { since } });
  for (const c of rcs) {
    actors.add(c.user?.login);
    events.push({ key: `github:review_comment:${c.id}`, ts: c.created_at, kind: 'review_comment', actor: c.user?.login || null, body: c.body || '', url: c.html_url, data: { id: c.id, in_reply_to_id: c.in_reply_to_id || null, path: c.path || null } });
  }
  const reviews = await api.list(`${repoPath}/pulls/${num}/reviews`);
  for (const r of reviews) {
    if (!r.submitted_at || (since && r.submitted_at <= since)) continue;
    if (r.state === 'COMMENTED' && !(r.body || '').trim()) continue; // the shell around inline comments
    actors.add(r.user?.login);
    events.push({ key: `github:review:${r.id}`, ts: r.submitted_at, kind: 'review', actor: r.user?.login || null, body: r.body || '', url: r.html_url, data: { id: r.id, state: r.state } });
  }
}

/** One stored item, re-read from GitHub -> {item, events}. The item is the
 *  stored one with its far-end fields refreshed — `upsertItem` replaces
 *  `data` whole, so what only the inbox knew (the thread id, the reason,
 *  the mode) is carried over. Events are whatever happened since the item's
 *  last activity, under the inbox's own keys. */
async function rethread(api, stored, me) {
  const m = /^(.+)#(\d+)$/.exec(stored.key);
  if (!m) return { item: stored, events: [] };
  const [, repo, num] = m;
  const base = { source: 'github', key: stored.key, kind: stored.kind, title: stored.title, url: stored.url, repo: stored.repo || repo, actors: stored.actors || [], my_role: stored.my_role, last_activity: stored.last_activity, last_seen: stored.last_seen };
  let s;
  try { s = (await api.get(`/repos/${repo}/${stored.kind === 'pull' ? 'pulls' : 'issues'}/${num}`)).body; }
  catch (e) {
    if (e.status !== 404 && e.status !== 410) throw e;
    return { item: { ...base, data: { ...stored.data, state: 'gone' } }, events: [] };
  }
  // `read_through` is how far this thread has been read, which is not the
  // same as when it last had activity: a retitle moves `updated_at` and is
  // nobody speaking, so it must advance the watermark — or every later pass
  // re-reads three lists — without making the item look newer than it is.
  const { awaiting_review: _was, ...kept } = stored.data || {};
  const item = { ...base, title: s.title || stored.title, url: s.html_url || stored.url, data: { ...kept, ...issueData(s), ...awaiting(s, me), read_through: s.updated_at || stored.data?.read_through || null } };
  const since = [stored.last_activity, stored.data?.read_through].filter(Boolean).sort().at(-1) || null;
  const events = [];
  if (s.merged_at) events.push({ key: `github:merged:${repo}#${num}`, ts: s.merged_at, kind: 'state', actor: s.merged_by?.login || null, body: 'merged', url: s.html_url, data: { state: 'merged' } });
  else if (s.closed_at && s.state === 'closed') events.push({ key: `github:closed:${repo}#${num}:${s.closed_at}`, ts: s.closed_at, kind: 'state', actor: null, body: 'closed', url: s.html_url, data: { state: 'closed' } });
  // Unmoved since it was last read: the subject call was the whole cost.
  if (since && s.updated_at && s.updated_at <= since) return { item, events };
  const actors = new Set(item.actors);
  await talk(api, repo, num, stored.kind, since, actors, events);
  item.actors = [...actors].filter(Boolean);
  item.last_activity = events.reduce((a, e) => (e.ts > a ? e.ts : a), stored.last_activity || s.updated_at);
  return { item, events };
}
