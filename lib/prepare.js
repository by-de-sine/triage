// prepare.js — the optional upgrade point (plan §19): before an interrupt
// about a pull request goes out, a command of yours may look at it first,
// and the message leads with what it found.
//
// Triage calls no model. It decides *when* — the rule, the project, the
// author, one at a time, so many a day — runs the command it was told to,
// and keeps what came back beside the item. The command may be a model, a
// linter or ten lines of shell. With none configured nothing here is built
// and every path is exactly what it was.
//
// What comes back never reaches the tier, the rank or the state: it is
// drawn on the message and the page, and read by nothing else.
//
//   offer    delivery asks, with the message in its hand. Eligible work is
//            queued and the message waits, up to `holdMs`.
//   pump     one command at a time, in the order the messages are due.
//   finish   the waiting message goes out with the notes. If it had already
//            gone, the notes follow in one of their own; so does a later
//            run, when the likely action has changed.
//   scan     new commits on something already prepared queue another run
//            once they have stopped for `settleMs`, `maxRuns` in all.
//
// The rows are the store's, so a restart in the middle loses nothing: what
// was running is run again, and what was held is still held.
import { spawn } from 'node:child_process';
import { oneLine } from './util.js';

/** The observations that are somebody asking for a review. */
export const PREPARED_RULES = new Set(['new_pull_request', 'review_requested']);
/** Is one of them among what the rules saw? Not only the strongest: a pull
 *  request whose text names you is a mention first and a new pull request
 *  second, and it is no less a request for a review (2026-12-30: the first
 *  eligible one production met was exactly that, and went out unread). */
const asksForReview = (d) => (d.matches?.length ? d.matches : [d]).some((m) => PREPARED_RULES.has(m.rule));
const MAX_OUTPUT = 512 * 1024;
const MAX_ATTEMPTS = 3;   // a run cut off by a restart is tried again, not for ever
const DAY_MS = 86_400_000;
const lower = (s) => String(s || '').toLowerCase();

export class Preparer {
  /** `vouch` is `{ [source]: item => reason | null }`, from the sources that
   *  can say an author has landed work before. A source without one never
   *  has anything prepared. */
  constructor(store, { command, projects = [], holdMs = 20 * 60_000, timeoutMs = 45 * 60_000, perDay = 10, settleMs = 30 * 60_000, maxRuns = 3, pageUrl = null, projectOf = {}, vouch = {}, run = runCommand, now = () => new Date(), log = () => {} }) {
    Object.assign(this, { store, command, holdMs, timeoutMs, perDay, settleMs, maxRuns, pageUrl, projectOf, vouch, run, now, log });
    this.projects = new Set(projects.map(lower));
    this.deliver = null;
    this.current = null;    // the run in progress: { abort, done }
    this.stopped = false;
    this.timer = null;
  }

  start({ deliver = null, everyMs = 60_000 } = {}) {
    this.deliver = deliver;
    for (const p of this.store.preparations({ state: 'running' })) this.#interrupted(p);
    this.timer = setInterval(() => this.tick(), everyMs);
    this.timer.unref?.();
    this.pump();
  }
  /** Stop the command with the process. Its row stays `running`, which is
   *  what the next boot reads as cut off. */
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.current?.abort.abort();
    await this.current?.done;
  }

  #interrupted(p) {
    if (p.attempts < MAX_ATTEMPTS) this.store.updatePreparation(p.id, { state: 'queued' });
    else this.store.updatePreparation(p.id, { state: 'failed', error: `cut off by a restart ${p.attempts} times`, finished: this.now().toISOString() });
  }

  /** A pull request, not a draft, in a project the command runs for. */
  #allowed(item) {
    if (item.kind !== 'pull' || item.data?.draft) return false;
    const project = this.projectOf[item.source]?.(item);
    return !!project && this.projects.has(lower(project));
  }
  /** Why this item may be prepared, or null. */
  async #eligible(item) {
    if (!this.#allowed(item)) return null;
    return (await this.vouch[item.source]?.(item)) || null;
  }

  /** Delivery has a message to send. Returns the time to hold it until, or
   *  null to send it now. A failure in here is never the reason a message
   *  did not go out. */
  async offer({ item, decision }) {
    try {
      const now = this.now();
      const active = this.#active(item.id, now);
      // Something newer happened while it was being prepared: one message,
      // saying the newest thing, with the notes on it.
      if (active) { this.store.updatePreparation(active.id, { decision_id: decision.id }); return new Date(active.hold_until); }
      if (!asksForReview(decision) || this.store.preparations({ item_id: item.id }).length) return null;
      const why = await this.#eligible(item);
      if (!why) return null;
      if (this.#spent(now) + this.store.preparations({ state: 'queued' }).length >= this.perDay) { this.log(`${item.key}: not prepared — ${this.perDay} a day is the limit`); return null; }
      const until = new Date(now.getTime() + this.holdMs);
      this.store.addPreparation({ item_id: item.id, decision_id: decision.id, head: item.data?.head || null, queued: now.toISOString(), run_after: now.toISOString(), hold_until: until.toISOString() });
      this.log(`${item.key}: preparing — ${why}`);
      setImmediate(() => this.pump());
      return this.holdMs > 0 ? until : null;
    } catch (e) { this.log(`${item.key}: prepare — ${e.message}`); return null; }
  }

  #active(itemId, now) {
    return this.store.preparations({ item_id: itemId }).find((p) => (p.state === 'queued' || p.state === 'running') && p.hold_until && Date.parse(p.hold_until) > now.getTime()) || null;
  }
  /** Is a message about this item still waiting for its notes? */
  waiting(itemId, now = this.now()) { return !!this.#active(itemId, now); }
  #spent(now) { return this.store.preparationsStarted(new Date(now.getTime() - DAY_MS).toISOString()); }

  async tick() {
    try { await this.scan(); } catch (e) { this.log(`prepare: scan — ${e.message}`); }
    this.pump();
  }

  /** New commits since the last run, once they have stopped arriving. */
  async scan() {
    const now = this.now();
    for (const p of this.store.latestPreparations()) {
      const item = this.store.item(p.item_id);
      const head = item?.data?.head;
      if (item?.state !== 'open' || !head || !p.head || head === p.head || p.state === 'running') continue;
      const run_after = new Date(now.getTime() + this.settleMs).toISOString();
      if (p.state === 'queued') this.#resettle(p, item, now);
      else if (this.store.preparations({ item_id: item.id }).length < this.maxRuns && await this.#eligible(item)) {
        this.store.addPreparation({ item_id: item.id, decision_id: p.decision_id, head, queued: now.toISOString(), run_after, hold_until: null });
      }
    }
  }

  /** Commits newer than a queued run. A first run takes them as they are,
   *  its message being the thing that waits; a later one starts its quiet
   *  spell again, which is what `true` says. */
  #resettle(p, item, now) {
    const head = item.data?.head;
    if (!head || head === p.head) return false;
    const later = !p.hold_until;
    this.store.updatePreparation(p.id, { head, ...(later ? { run_after: new Date(now.getTime() + this.settleMs).toISOString() } : {}) });
    p.head = head;
    return later;
  }

  /** Start the next command, if none is running and one is due. */
  pump() {
    if (this.stopped || this.current) return;
    const now = this.now();
    for (const p of this.store.preparations({ state: 'queued' })) {
      const item = this.store.item(p.item_id);
      const drop = (error) => this.store.updatePreparation(p.id, { state: 'dropped', error, finished: now.toISOString() });
      if (item.state !== 'open') { drop(`the item was ${item.state} first`); continue; }
      // The list, or the pull request, may have changed while it was queued.
      if (!this.#allowed(item)) { drop('it is a draft now, or its project is no longer listed'); continue; }
      if (this.#resettle(p, item, now)) continue;
      if (Date.parse(p.run_after) > now.getTime()) continue;
      if (this.#spent(now) >= this.perDay) return;
      const abort = new AbortController();
      this.current = { abort, done: null };
      this.current.done = this.#run(p, item, abort.signal)
        .catch((e) => this.log(`${item.key}: prepare — ${e && e.stack || e}`))
        .finally(() => { this.current = null; setImmediate(() => this.pump()); });
      return;
    }
  }

  async #run(p, item, signal) {
    const before = this.store.preparations({ item_id: item.id }).filter((x) => x.state === 'done' && x.id < p.id).at(-1) || null;
    this.store.startPreparation(p, this.now().toISOString());
    const input = {
      item: { key: item.key, source: item.source, kind: item.kind, project: this.projectOf[item.source](item), number: item.data?.number ?? null, title: item.title, url: item.url, author: item.data?.author ?? null, head: p.head },
      previous: before ? { head: before.head, action: before.result?.action || null, headline: before.result?.headline || null } : null,
    };
    let result = null, error = null;
    try { result = parseResult(await this.run(this.command, input, { timeoutMs: this.timeoutMs, signal })); }
    catch (e) { error = oneLine(e.message, 300); }
    if (this.stopped) return;
    if (result && this.pageUrl) result.url = `${this.pageUrl}/prepared.html?item=${item.id}`;
    this.store.updatePreparation(p.id, { state: error ? 'failed' : 'done', error, result, finished: this.now().toISOString() });
    this.log(`${item.key}: ${error ? `preparing failed — ${error}` : `prepared — ${result.action || result.headline}`}`);
    // A first run is always worth telling; a later one only when it says
    // something else should happen now.
    const tell = !!result && (!before || lower(before.result?.action) !== lower(result.action));
    await this.deliver?.prepared({ itemId: item.id, preparationId: p.id, tell });
  }
}

/** What the command printed, as the fields a message and the page draw.
 *  Clipped, because it is somebody else's text on its way to Slack. */
export function parseResult(stdout) {
  let r;
  try { r = JSON.parse(stdout); } catch { throw new Error('the command did not print JSON'); }
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('the command did not print a JSON object');
  const line = (v, n) => (typeof v === 'string' && v.trim() ? oneLine(v, n) : null);
  const text = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  const out = { action: line(r.action, 40), headline: line(r.headline, 200), why: line(r.why, 600), checked: (Array.isArray(r.checked) ? r.checked : []).map((c) => line(c, 120)).filter(Boolean).slice(0, 6), notes: text(r.notes, 60_000), draft: text(r.draft, 20_000) };
  if (!out.headline) throw new Error('the command printed no headline');
  return out;
}

/** The variables a command gets: enough to find its programs and its own
 *  configuration, and none of triage's credentials. */
const PASSED = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TZ|TMPDIR|XDG_\w+)$/;

/** Run the command with the request on stdin, and resolve to its stdout.
 *  No shell, and a process group of its own, so stopping it stops what it
 *  started too. */
export function runCommand(command, input, { timeoutMs, signal, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    let out = '', err = '', why = null;
    const child = spawn(command, [], { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: Object.fromEntries(Object.entries(env).filter(([k]) => PASSED.test(k))) });
    const kill = (reason) => { why ??= reason; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => kill(`the command took longer than ${Math.round(timeoutMs / 60_000)} min`), timeoutMs);
    const onAbort = () => kill('stopped');
    signal?.addEventListener('abort', onAbort, { once: true });
    const settle = (fn) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); };
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; if (out.length > MAX_OUTPUT) kill('the command printed too much'); });
    child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-4_000); });
    child.stdin.on('error', () => {});   // a command that does not read its input is allowed not to
    child.on('error', (e) => settle(() => reject(new Error(`the command could not start: ${e.code || e.message}`))));
    child.on('close', (code) => settle(() => (why ? reject(new Error(why)) : code === 0 ? resolve(out) : reject(new Error(`the command exited ${code}${err.trim() ? `: ${err.trim().split('\n').at(-1)}` : ''}`)))));
    child.stdin.end(JSON.stringify(input));
  });
}
