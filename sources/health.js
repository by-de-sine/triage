// health — triage watching itself. Every other source reads a far end; this
// one reads `source_runs`, the record the runner keeps of each poll, and
// turns "a source has not been read for half an hour" into an item — a P0,
// on the interrupt set — because a list that has quietly stopped reading
// one of its inputs is worse than no list: it still looks like one.
//
// Decided 2026-12-03, after the GitHub source failed one request at boot on
// 2026-11-26 and was off for a week with nothing saying so (plan §17).
//
// It is state, like the ledger: the set of sources that are down right now.
// `poll` writes one item per source in it, with one event per outage (keyed
// by when the source was last read, so it interrupts once and not once a
// minute); `reconcile` hands the runner the same set, and a source that is
// read again leaves it and its item is resolved. Reads nothing off the box
// and writes nothing: `runs()` and `sources()` come in through `ctx`.
//
// A source is down when its last run failed and it has not been read whole
// for `downMs`, or when no run of it has been recorded at all for that long
// plus its own interval — the runner itself has stopped calling it. Before
// the first success of this process the clock starts at `startedAt`, so a
// restart does not alarm on the outage it was the fix for.
const MIN = 60_000;

/** The sources that are down now: `[{ name, since, minutes, error }]`. */
export function down({ runs = {}, sources = [], downMs = 30 * MIN, startedAt = null, now = new Date() }) {
  const t = now.getTime();
  const boot = Date.parse(startedAt) || t;
  const out = [];
  for (const { name, every = MIN } of sources) {
    const r = runs[name];
    const since = Math.max(Date.parse(r?.ok_at) || 0, boot);
    const silent = !r || t - Math.max(Date.parse(r.at) || 0, boot) > downMs + every;
    if (!(r && !r.ok) && !silent) continue;
    if (t - since <= downMs) continue;
    out.push({ name, since: new Date(since).toISOString(), minutes: Math.round((t - since) / MIN), error: r && !r.ok ? r.error || 'the last read failed' : 'no read has been attempted' });
  }
  return out;
}

export const keyOf = (name) => `source:${name}`;

export default {
  name: 'health',
  every: MIN,
  describe: 'triage itself: a source that has not been read for the down window is an item, and an interrupt',
  // The wait is the cost: every hour it is down is an hour of that source
  // nobody is being told about.
  time: () => 'waiting',

  poll(ctx) {
    const batches = down({ ...ctx, runs: ctx.runs?.() || {}, sources: ctx.sources?.() || [] }).map((d) => ({
      item: { source: 'health', key: keyOf(d.name), kind: 'health', title: `triage is not reading ${d.name}`, url: ctx.url || null, actors: [], my_role: 'owner', last_activity: d.since, last_seen: ctx.now?.toISOString?.() || d.since, data: { source: d.name, since: d.since, error: d.error } },
      events: [{ key: `health:down:${d.name}:${d.since}`, ts: d.since, kind: 'down', actor: null, body: d.error, url: null, data: { source: d.name, minutes: d.minutes, error: d.error } }],
    }));
    return { batches, status: batches.length ? `${batches.length} down` : 'every source is being read' };
  },

  /** The set of sources that are down, whole — it is computed, not fetched,
   *  so it is always complete. A source that recovers leaves it. */
  reconcile(ctx) {
    return { keys: down({ ...ctx, runs: ctx.runs?.() || {}, sources: ctx.sources?.() || [] }).map((d) => keyOf(d.name)), complete: true };
  },
};
