// nerve-api.js — the client for a box's own task page, read as the board's
// context (plan §18). Triage knows what is waiting on you; it does not know
// what you have in flight — the worktrees, their pull requests, the agents
// sitting in them. A page that already joins those (nerve's `/api/state`
// on the box this was written for) is read here and turned into the one
// shape the board draws, an **effort**:
//
//   { project, name, state, loose, shelved, word, flags, url, preview, pr,
//     next, handoff, touched, agents: [{ status, title }] }
//
// `state` is `active`, `review`, `finished` or `empty`, and `loose` is what
// would be lost or forgotten if nobody came back — `uncommitted`,
// `unpushed`, `quiet`. Those two are all the board reasons from; `word`
// and `flags` are the far end's own vocabulary, kept for the line.
//
// and the agent sessions that sit in a project without a worktree. Nothing
// else in lib/ knows where an effort came from, and nothing here is a
// source: an effort is not an item, has no verdict and never interrupts.
// It is read when the board is, with a short cache, and a far end that is
// down leaves the board drawn from the store alone, saying so.

const latest = (...times) => { let best = null; for (const t of times) { const ms = Date.parse(t); if (Number.isFinite(ms) && (best == null || ms > best)) best = ms; } return best == null ? null : new Date(best).toISOString(); };
const STATE = { active: 'active', review: 'review', merged: 'finished', abandoned: 'finished', empty: 'empty' };
const LOOSE = { dirty: 'uncommitted', unpushed: 'unpushed', quiet: 'quiet' };
// An agent's sample time is a touch only while it is doing something: an
// idle session's status line still refreshes every minute, and a theme
// would read as touched a minute ago for as long as a tab was left open —
// the exact thing the board exists to see through.
// Only web URLs reach the board: the document is another program's, and a
// `javascript:` href would run in the page the item actions run in.
const webUrl = (u) => { try { return ['http:', 'https:'].includes(new URL(u).protocol) ? String(u) : null; } catch { return null; } };
const agentOf = (a) => ({ status: a.status || null, title: a.title || null, model: a.model || null, touched: ['working', 'blocked'].includes(a.status) ? latest(a.updated) : null });

/** nerve's state document → `{ at, efforts, agents }`. Tolerant of what is
 *  missing, because the document is another program's and may grow or
 *  shrink: a task without a handoff or a pull request is still an effort. */
export function effortsOf(state, page = null) {
  const efforts = [], agents = [];
  for (const p of state?.projects || []) {
    for (const t of p.tasks || []) {
      const flags = Array.isArray(t.attention) ? t.attention : [];
      const sessions = (t.agents || []).map(agentOf);
      efforts.push({
        project: t.project || p.name, name: t.slug || t.branch || '?',
        state: STATE[t.lifecycle] || 'active', loose: flags.map((f) => LOOSE[f]).filter(Boolean),
        shelved: !!t.shelved || flags.includes('shelved'), word: t.lifecycle || null, flags,
        url: page, preview: t.stack?.up ? webUrl(t.stack?.url) : null,
        pr: t.pr ? { number: t.pr.number ?? null, url: webUrl(t.pr.url), title: t.pr.title || null, state: t.pr.state || null, draft: !!t.pr.draft } : null,
        next: t.handoff?.next || null, handoff: t.handoff?.state || null,
        // Yours, not the far end's: the last commit, the handoff's own date
        // and an agent's last sample. A review comment on the pull request
        // is somebody else's touch, and triage already holds it as an event.
        touched: latest(t.last_commit, t.handoff?.updated, ...sessions.map((s) => s.touched)),
        agents: sessions.map(({ touched, ...s }) => s),
      });
    }
  }
  // A session in a project's main checkout belongs to the theme and to no
  // effort — the chief-of-staff seat, a quick fix nobody cut a worktree for.
  for (const a of state?.agents || []) {
    if (a.where?.project && !a.where.slug) agents.push({ project: a.where.project, ...agentOf(a) });
  }
  return { at: state?.generated || null, efforts, agents };
}

export class NerveApi {
  /** `url` is the page's base (`http://127.0.0.1:3200`); `page` is where a
   *  person opens it, when that differs from where this process reads it. */
  constructor({ url, page = null, fetch = globalThis.fetch, timeoutMs = 4000, cacheMs = 20_000, now = () => Date.now() }) {
    this.url = String(url).replace(/\/+$/, '');
    this.page = page || this.url;
    this.fetch = fetch; this.timeoutMs = timeoutMs; this.cacheMs = cacheMs; this.now = now;
    this.cached = null;
  }
  get host() { try { return new URL(this.url).host; } catch { return this.url; } }

  /** `{ ok, at, efforts, agents, error }`. Never throws: the board is drawn
   *  either way, and a failed read keeps the last good one, marked stale. */
  async efforts() {
    if (this.cached && this.now() - this.cached.read < this.cacheMs) return this.cached.value;
    let value;
    try {
      const r = await this.fetch(`${this.url}/api/state`, { signal: AbortSignal.timeout(this.timeoutMs), headers: { accept: 'application/json' }, redirect: 'error' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      value = { ok: true, error: null, ...effortsOf(await r.json(), this.page) };
    } catch (e) {
      const last = this.cached?.value;
      value = { ok: false, error: String(e.message || e), at: last?.at || null, efforts: last?.efforts || [], agents: last?.agents || [], stale: !!(last?.efforts?.length || last?.agents?.length) };
    }
    this.cached = { read: this.now(), value };
    return value;
  }
}
