// runner.js — the loop that runs every source. The contract:
//
//   export default {
//     name: 'github',
//     every: 60_000,                 // default interval; poll() may return its own
//     describe: 'what it reads',
//     async poll(ctx) {},           // -> { batches: [{item, events}], cursor, every?, status? }
//     due(ctx) {},                  // optional -> { batches } — the clock's half
//     describeCursor(state) {},     // optional -> what /api/sources should show
//     reconcile(ctx) {},            // optional -> { keys, complete, governs? } | null: the current set, for a state-shaped source (plan §12.2);
//                                   //   `governs(item)` says which of the source's items the set speaks for (default: all); null means nothing to reconcile this run
//     settled(item, ctx) {},        // optional -> a reason or null: this item has stopped needing you (plan §17) — pure, like a rule
//     recheck(ctx) {},              // optional -> { batches, checked? }: the far end's present word on `ctx.items`, which its feed may never mention again (plan §17)
//     vouch(item) {},               // optional -> a reason or null: this item's author has landed work before, so it may be prepared (plan §19)
//     whoami(ctx) {},               // optional -> who you are there; the runner retries it until it answers
//   }
//
// ctx = { api, cursor, me, now, log, ...extras } — the source owns its
// cursor: it gets the one it returned last time and hands back the next.
// The runner stores the cursor, feeds the batches through the pipeline,
// records the run (ok, error, ms) and schedules the next poll at whatever
// interval the source asked for. Sources never write.
//
// `due` is for what a poll cannot discover: something that becomes true
// because time passed, not because the far end changed — a meeting fifteen
// minutes away. It gets the source's own open items and `now`, returns
// batches like a poll, and runs **before** the poll in its own try, exactly
// as `wake` does for snoozes: the alarm for a meeting already in the store
// must not depend on the API answering. Its events are keyed, so running it
// every minute emits each one once. The runner names no source, here or
// anywhere: a source that has no `due` simply has no clock half.
//
// **Grooming (plan §17).** Three things move an item with nobody pressing,
// beside `wake` and `reconcile`: `expire` closes news that has faded to
// nothing, on the clock; `settled` closes what a source says is finished or
// answered, on every batch; and `recheck` is what makes `settled` true of
// items the feed has gone quiet about — every `recheckEveryMs` the source
// is handed its top-ranked open items and the ones longest unchecked, asks
// the far end about each directly, and what it returns goes through the
// pipeline like a poll. The top of the list is therefore never older than
// one recheck interval, and the whole of it is swept in turn.
import { ingest, wake, reconcile, expire, moved } from './pipeline.js';

export class Runner {
  constructor(store, sources, { user, identity = {}, rules, deliver = null, rank = null, extras = {}, whoami = {}, groom = {}, now = () => new Date(), log = () => {}, onRun = () => {} } = {}) {
    this.store = store;
    // Who "you" are on each source — the GitHub login on GitHub, the GitLab
    // username on GitLab — resolved once at boot by each source's `whoami`
    // (plan §16, G1). `user` is the one person the items belong to; `me`
    // is what a rule compares an actor to, and a source without an entry
    // here is handed the person.
    this.identity = identity;
    // A source whose identity did not resolve at boot — the far end was
    // down for that one request — is registered anyway and asked again
    // before each poll, here. Until it answers the run is a recorded
    // failure, so the outage shows wherever source health does, rather than
    // the source being silently off until somebody restarts the process
    // (2026-11-26: a week without one source, from one failed call at boot).
    this.whoami = whoami;    // { [source name]: async () => identity }
    // { expireBelow, recheckEveryMs, recheckTop, recheckSweep } — plan §17.
    this.groom = { expireBelow: 0, recheckEveryMs: 0, recheckTop: 20, recheckSweep: 20, ...groom };
    this.rechecked = new Map();   // source name -> when it was last rechecked
    this.rank = rank;          // M5: the ranker, so every verdict lands with a rank on it
    this.sources = new Map(sources.map((s) => [s.name, s]));
    this.user = user;
    this.rules = rules;      // { [source name]: rules[] }
    this.deliver = deliver;
    this.extras = extras;    // { [source name]: ctx extras, e.g. { api } }
    this.now = now;   // the clock every run reads, so `due` is testable
    this.log = log;
    this.onRun = onRun;
    this.timers = new Map();
    this.inflight = new Map();
    this.every = new Map();
  }

  start() {
    let i = 0;
    for (const s of this.sources.values()) {
      this.every.set(s.name, s.every);
      const t = setTimeout(() => this.#tick(s.name), 1000 * i++);
      this.timers.set(s.name, t);
    }
  }
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }

  #tick(name) {
    this.run(name).catch((e) => this.log(`${name}: ${e && e.stack || e}`)).finally(() => {
      if (!this.timers.has(name)) return;
      this.timers.set(name, setTimeout(() => this.#tick(name), this.every.get(name)));
    });
  }

  /** Who you are on one source: its own identity, else the person. */
  me(name) { return this.identity[name] ?? this.user; }

  /** Run one source now; concurrent calls share the run. */
  run(name) {
    const s = this.sources.get(name);
    if (!s) return Promise.reject(new Error(`no source named ${name}`));
    if (this.inflight.has(name)) return this.inflight.get(name);
    const p = this.#runOnce(s).finally(() => this.inflight.delete(name));
    this.inflight.set(name, p);
    return p;
  }

  async #runOnce(s) {
    const t0 = Date.now();
    const now = this.now();
    // Snoozes wake on the clock, not on GitHub answering: their own try, first.
    let woke = [];
    try { woke = await wake(this.store, { deliver: this.deliver, rank: this.rank, now, log: (m) => this.log(`wake: ${m}`) }); }
    catch (e) { this.log(`wake: ${e && e.stack || e}`); }
    // News that has faded out leaves on the clock too (plan §17).
    try { for (const item of expire(this.store, { user: this.user, below: this.groom.expireBelow }, { rank: this.rank, now, log: this.log })) await moved(this.deliver, item, false, this.log); }
    catch (e) { this.log(`expire: ${e && e.stack || e}`); }
    if (this.whoami[s.name] && this.identity[s.name] == null) {
      try {
        this.identity[s.name] = await this.whoami[s.name]();
        this.log(`${s.name}: you are ${this.identity[s.name]} (resolved after boot)`);
      } catch (e) {
        const error = `cannot resolve who you are: ${String(e && e.message || e)}`;
        this.store.recordRun(s.name, { ok: false, error, ms: Date.now() - t0 });
        this.log(`${s.name}: ${error}`);
        return { ok: false, error, woke };
      }
    }
    // The source's own clock half, for the same reason and in the same way.
    let due = null;
    try { due = await this.#due(s, now); }
    catch (e) { this.log(`${s.name}: due — ${e && e.stack || e}`); }
    let r;
    try {
      r = await s.poll({ ...(this.extras[s.name] || {}), cursor: this.store.cursor(s.name), me: this.me(s.name), now, log: (m) => this.log(`${s.name}: ${m}`) });
    } catch (e) {
      const error = String(e && e.message || e);
      this.store.recordRun(s.name, { ok: false, error, ms: Date.now() - t0 });
      this.log(`${s.name}: ${error}`);
      return { ok: false, error, woke, due };
    }
    let result;
    try {
      result = await ingest(this.store, { user: this.user, source: s.name, batches: r.batches || [] }, { rules: this.rules[s.name] || [], me: this.me(s.name), deliver: this.deliver, rank: this.rank, settled: s.settled || null, now, log: (m) => this.log(`${s.name}: ${m}`) });
      if (r.cursor !== undefined) this.store.setCursor(s.name, r.cursor);
      result.woke = woke;
    } catch (e) {
      const error = `ingest: ${String(e && e.message || e)}`;
      this.store.recordRun(s.name, { ok: false, error, ms: Date.now() - t0 });
      this.log(`${s.name}: ${error}`);
      return { ok: false, error };
    }
    // The state half (plan §12.2): after the poll has stored what is there,
    // the source says what the whole set *is*, and what has left it is
    // resolved. Its own try — a failure here is logged, not a failed poll.
    if (s.reconcile) {
      try {
        const set = await s.reconcile({ ...(this.extras[s.name] || {}), cursor: this.store.cursor(s.name), me: this.me(s.name), now, log: (m) => this.log(`${s.name}: ${m}`) });
        // null: the source has a state half but it is not configured (or has
        // not read yet) — nothing to say, so nothing is logged a minute.
        if (set) {
          result.reconciled = reconcile(this.store, { user: this.user, source: s.name, keys: set.keys || [], complete: !!set.complete, governs: typeof set.governs === 'function' ? set.governs : null }, { rank: this.rank, now, log: (m) => this.log(`${s.name}: ${m}`) });
          if (!set.complete) this.log(`${s.name}: reconcile skipped — incomplete read${set.error ? ` (${set.error})` : ''}`);
          // G5: what reconcile closed or reopened moved with nobody pressing,
          // so whatever shows it follows. reconcile stays synchronous and
          // knows nothing of what shows an item; this is where it is said.
          for (const key of [...result.reconciled.resolved, ...result.reconciled.reopened]) await moved(this.deliver, this.store.itemByKey(this.user, s.name, key), false, (m) => this.log(`${s.name}: ${m}`));
        }
      } catch (e) { this.log(`${s.name}: reconcile — ${e && e.stack || e}`); }
    }
    // The far end's present word on what the feed has gone quiet about. Its
    // own try, after the poll, so a failure here is logged, not a failed run.
    try { result.rechecked = await this.#recheck(s, now); }
    catch (e) { this.log(`${s.name}: recheck — ${e && e.stack || e}`); }
    if (r.every) this.every.set(s.name, r.every);
    const ms = Date.now() - t0;
    this.store.recordRun(s.name, { ok: true, ms, at: now.toISOString() });
    const summary = { ok: true, ms, status: r.status || null, ...result, due };
    if (r.batches?.length || result.decisions.length || result.woke.length || due?.decisions.length) this.log(`${s.name}: ${r.status || ''} — ${result.items} items, ${result.events} new events, ${result.decisions.length + (due?.decisions.length || 0)} decisions, ${result.delivered + (due?.delivered || 0)} delivered, ${result.woke.length} woke (${ms} ms)`);
    this.onRun(s.name, summary);
    return summary;
  }

  /** The source's clock half, if it has one: its own open items and `now`
   *  in, batches out, through the same pipeline as a poll. */
  async #due(s, now) {
    if (!s.due) return null;
    const items = this.store.items({ user: this.user, source: s.name, state: 'open', limit: 1000 });
    const log = (m) => this.log(`${s.name}: ${m}`);
    const r = await s.due({ ...(this.extras[s.name] || {}), items, cursor: this.store.cursor(s.name), me: this.me(s.name), now, log });
    if (!r?.batches?.length) return null;
    return ingest(this.store, { user: this.user, source: s.name, batches: r.batches }, { rules: this.rules[s.name] || [], me: this.me(s.name), deliver: this.deliver, rank: this.rank, settled: s.settled || null, now, log });
  }

  /** Which of a source's open items to ask the far end about now: the
   *  `recheckTop` highest-ranked, because the top of the list is what gets
   *  read and must not be stale, then the `recheckSweep` longest unchecked,
   *  so everything is reached in turn. Nothing checked inside the interval
   *  is asked again. */
  recheckable(name, now = this.now()) {
    const { recheckEveryMs: every, recheckTop: top, recheckSweep: sweep } = this.groom;
    const fresh = (i) => i.checked_at && now - Date.parse(i.checked_at) < every;
    const open = this.store.sourceItems({ user: this.user, source: name }).filter((i) => i.state === 'open' && !fresh(i));
    const ranked = this.rank ? this.rank.order(open, now) : open;
    const picked = new Map(ranked.slice(0, Math.max(0, top)).map((i) => [i.id, i]));
    const oldest = open.slice().sort((a, b) => (Date.parse(a.checked_at) || 0) - (Date.parse(b.checked_at) || 0));
    for (const i of oldest) { if (picked.size >= Math.max(0, top) + Math.max(0, sweep)) break; picked.set(i.id, i); }
    return [...picked.values()];
  }

  async #recheck(s, now) {
    const every = this.groom.recheckEveryMs;
    if (!s.recheck || !(every > 0)) return null;
    if (now - (this.rechecked.get(s.name) || 0) < every) return null;
    this.rechecked.set(s.name, now.getTime());
    const items = this.recheckable(s.name, now);
    if (!items.length) return { asked: 0, settled: [] };
    const log = (m) => this.log(`${s.name}: ${m}`);
    const r = await s.recheck({ ...(this.extras[s.name] || {}), items, me: this.me(s.name), now, log });
    const byKey = new Map(items.map((i) => [i.key, i]));
    const checked = r?.checked || (r?.batches || []).map((b) => b.item.key);
    for (const key of checked) if (byKey.has(key)) this.store.setChecked(byKey.get(key).id, now.toISOString());
    const out = await ingest(this.store, { user: this.user, source: s.name, batches: r?.batches || [] }, { rules: this.rules[s.name] || [], me: this.me(s.name), deliver: this.deliver, rank: this.rank, settled: s.settled || null, now, log });
    this.log(`${s.name}: rechecked ${checked.length} of ${items.length} — ${out.events} new events, ${out.settled.length} resolved`);
    return { asked: items.length, checked: checked.length, events: out.events, settled: out.settled, decisions: out.decisions };
  }

  describe() {
    const runs = this.store.runs();
    const cursors = this.store.cursors();
    // What a cursor looks like is the source's business, not the runner's:
    // a source that wants /api/sources to show something other than its raw
    // state says so with describeCursor.
    return [...this.sources.values()].map((s) => {
      const state = cursors[s.name]?.state ?? null;
      return { name: s.name, describe: s.describe || '', every: this.every.get(s.name) || s.every, ...(runs[s.name] || {}),
        cursor: state && s.describeCursor ? s.describeCursor(state) : state, cursor_ts: cursors[s.name]?.ts || null };
    });
  }
}
