// themes.js — the board (plan §18): the same store the list reads, cut by
// theme and ordered by when *you* last touched each one.
//
// The list answers "what is waiting on me" — oldest wait first, flat. The
// board answers the other question a person with a dozen fronts open has:
// "where was I, and what state is each one in". So it inverts the list's
// two habits: it groups before it orders, and the newest touch is first.
//
// A **theme** is a name several things share: a repository, the company in
// the CRM it is built for, a calendar, the worktrees cut from it. Each
// source already says what project an item belongs to (`project`, plan
// §14.3; a source may say something different for the board with `theme`),
// and a name is made from that — the last path segment, lowercased, so
// `acme/widgets` and a worktree project called `widgets` meet without
// configuration — unless the preferences file's `themes` block folds it
// into a name of yours. What has no project is `unsorted`, said rather
// than guessed.
//
// A card's **word** is derived by rules, first that fits, each with its
// sentence — the tier's idea applied to a theme. Nothing here is stored
// and nothing is an opinion: the word is a function of the open items,
// the efforts in flight (lib/nerve-api.js, when one is configured), your
// own actions and the one thing you can say about a theme, which is that
// it is parked.
import { isMe } from './util.js';
import { brief } from './lists.js';

export const UNSORTED = 'unsorted';
/** Every word a card can carry, in the order the rules are tried. */
export const WORDS = ['needs you', 'parked', 'running', 'in motion', 'waiting on others', 'drifting', 'idle', 'stable'];
const DAY = 86_400_000;

const glob = (p) => new RegExp(`^${String(p).split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
/** The name a project gets when nothing folds it: its last path segment,
 *  lowercased. `Acme Corp` stays two words; `acme/widgets` is `widgets`. */
export const defaultTheme = (project) => String(project ?? '').split('/').pop().trim().toLowerCase() || null;

/** `(source, project) → theme name`, from the preferences file's `themes`
 *  block: `{ "name": ["acme/*", "crm:Acme Corp", "efforts:widgets"] }`. A
 *  pattern is a glob over the project; a `source:` prefix — a registered
 *  source's name, or `efforts` — confines it to that source. First match in
 *  file order wins, so a narrow entry goes above a wide one. */
export function namer(map = {}, sources = []) {
  const known = new Set([...sources, 'efforts']);
  const rules = [];
  for (const [theme, patterns] of Object.entries(map || {})) {
    for (const raw of patterns) {
      const i = raw.indexOf(':');
      const source = i > 0 && known.has(raw.slice(0, i)) ? raw.slice(0, i) : null;
      rules.push({ theme, source, re: glob(source ? raw.slice(i + 1) : raw) });
    }
  }
  return (source, project) => {
    if (project == null || project === '') return null;
    for (const r of rules) if ((!r.source || r.source === source) && r.re.test(String(project))) return r.theme;
    return defaultTheme(project);
  };
}

const later = (a, b) => (!a ? b : !b ? a : Date.parse(b) > Date.parse(a) ? b : a);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const human = (ms) => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : ms < DAY ? `${Math.round(ms / 3_600_000)} h` : `${Math.round(ms / DAY)} d`);

/** Is an effort still something of yours in flight? Not on the shelf, and
 *  either unfinished or holding something only this box has. */
const live = (e) => !e.shelved && (e.state === 'active' || e.state === 'review' || e.loose.includes('uncommitted') || e.loose.includes('unpushed'));

/** The nearest hard date among a theme's open items: a start that has not
 *  passed, or a due or nudge date whether it has or not — an overdue date
 *  is the nearest there is. Read from the fields an item's `data` already
 *  carries for the list's own lines; a bare `YYYY-MM-DD` is the end of
 *  that day, as a chore due today is not late at breakfast. */
function clockOf(items, now, soonMs) {
  let best = null;
  for (const i of items) {
    const d = i.data || {};
    for (const [kind, v] of [['starts', d.start], ['due', d.due], ['due', d.nudge]]) {
      if (!v) continue;
      const day = /^\d{4}-\d{2}-\d{2}$/.test(String(v));
      const ms = day ? new Date(`${v}T23:59:59`).getTime() : Date.parse(v);
      if (!Number.isFinite(ms) || (kind === 'starts' && ms < now)) continue;
      if (!best || ms < best.ms) best = { ms, kind, title: i.title, id: i.id, day };
    }
  }
  if (!best) return null;
  return { at: new Date(best.ms).toISOString(), kind: best.kind, title: best.title, item: best.id, day: best.day, overdue: best.ms < now, soon: best.ms - now < soonMs };
}

/** The rules, first that fits. Each answers with the word and the sentence
 *  that earned it, which is the card's hover — the same contract a rule
 *  has with a row. */
function wordOf(c, { now, motionMs }) {
  const { P0, P1 } = c.open;
  const first = (tier) => c.items.find((i) => i.tier === tier)?.title;
  if (P0) return ['needs you', `${plural(P0, 'thing')} waiting on you now — ${first('P0')}`];
  if (c.parked) return ['parked', c.parked.until ? `you parked it until ${c.parked.until.slice(0, 10)}` : 'you parked it'];
  if (c.agents.blocked) return ['needs you', `${plural(c.agents.blocked, 'agent')} blocked on you`];
  if (P1) return ['needs you', `${plural(P1, 'thing')} of yours moving — ${first('P1')}`];
  if (c.agents.working) return ['running', `${plural(c.agents.working, 'agent')} working`];
  const since = c.touched ? now - Date.parse(c.touched) : Infinity;
  if (since < motionMs) return ['in motion', `you touched it ${human(since)} ago`];
  const review = c.efforts.filter((e) => e.state === 'review').length;
  if (review) return ['waiting on others', `${plural(review, 'pull request')} open, nothing asked of you`];
  // Each loose effort with its own age: the card may have been touched
  // yesterday in another worktree, and that does not make this one fresher.
  const loose = c.efforts.filter((e) => e.loose.length);
  const age = (e) => (e.touched ? `, ${human(now - Date.parse(e.touched))}` : '');
  if (loose.length) return ['drifting', loose.slice(0, 3).map((e) => `${e.name} (${e.loose.join(', ')}${age(e)})`).join(' · ') + (loose.length > 3 ? ` · and ${loose.length - 3} more` : '')];
  // A session left open in a tab is something there, even when it is all there is.
  const sessions = c.agents.idle + c.agents.done;
  const there = [c.open.total && `${c.open.total} open`, c.snoozed && `${c.snoozed} snoozed`, c.later && `${c.later} later`, c.efforts.length && plural(c.efforts.length, 'effort'), sessions && `${plural(sessions, 'agent session')} left open`].filter(Boolean);
  if (there.length) return ['idle', `${there.join(', ')} — nothing pressing, nothing moving`];
  return ['stable', 'nothing open, nothing uncommitted'];
}

/** The board: one card per theme, newest touch first.
 *
 *  `themeOf` is `{ [source]: (item) → project }`, built at boot from the
 *  registered sources; `map` is the preferences file's `themes`; `context`
 *  is what lib/nerve-api.js answered, or null when none is configured;
 *  `identity` is who you are per source, so an event of yours counts as a
 *  touch. `detail` names one theme whose every row is wanted. */
export function board(store, { user, rank = null, themeOf = {}, map = {}, context = null, identity = {}, now = new Date(), motionMs = 2 * DAY, soonMs = 2 * DAY, windowMs = 30 * DAY, top = 3, detail = null } = {}) {
  const t = now.getTime();
  const name = namer(map, Object.keys(themeOf));
  const cards = new Map();
  const card = (n) => {
    if (!cards.has(n)) cards.set(n, { name: n, touched: null, items: [], snoozed: 0, later: 0, snoozedItems: [], laterItems: [], efforts: [], finished: 0, sessions: [] });
    return cards.get(n);
  };

  const all = store.itemsForAggregate({ user });
  const themeOfItem = new Map();
  for (const i of all) themeOfItem.set(i.id, name(i.source, themeOf[i.source]?.(i)) || UNSORTED);
  const byId = new Map(all.map((i) => [i.id, i]));

  // What is open, in the list's own order, so a card's first row is the
  // row the list would show first of that theme.
  const open = all.filter((i) => i.state === 'open');
  for (const i of rank ? rank.order(open, now) : open.sort((a, b) => b.score - a.score)) card(themeOfItem.get(i.id)).items.push(i);
  for (const i of all) {
    if (i.state === 'snoozed') { const c = card(themeOfItem.get(i.id)); c.snoozed++; c.snoozedItems.push(i); }
    if (i.state === 'later') { const c = card(themeOfItem.get(i.id)); c.later++; c.laterItems.push(i); }
  }

  // Your last touch: an action of yours, or an event at the far end whose
  // actor is you there. A theme with nothing open but a touch inside the
  // window still has a card — what you just finished is where you were.
  const since = new Date(t - windowMs).toISOString();
  const touches = store.touches({ user, since });
  for (const a of touches.actions) { const c = card(themeOfItem.get(a.item_id) || UNSORTED); c.touched = later(c.touched, a.ts); }
  for (const e of touches.events) {
    const i = byId.get(e.item_id);
    if (!i || !isMe(e.actor, identity[i.source] ?? user)) continue;
    const c = card(themeOfItem.get(i.id)); c.touched = later(c.touched, e.ts);
  }

  // The efforts in flight, when something says what they are.
  const recent = (iso) => !!iso && Date.parse(iso) >= t - windowMs;
  const efforts = (context?.efforts || []).map((e) => [name('efforts', e.project) || UNSORTED, e]);
  for (const [n, e] of efforts) {
    if (!live(e)) continue;
    const c = card(n);
    c.efforts.push(e);
    // The same window as an item's touch: an effort last worked on two
    // months ago is on its card with its own age, and does not date it.
    if (recent(e.touched)) c.touched = later(c.touched, e.touched);
  }
  for (const a of context?.agents || []) {
    const c = card(name('efforts', a.project) || UNSORTED);
    c.sessions.push(a);
    if (recent(a.touched)) c.touched = later(c.touched, a.touched);
  }

  // What is finished or shelved is a count, never a line — but an effort
  // you finished inside the window is still where you were, so it dates
  // the card (and makes one: "stable, touched today" is worth a card).
  // Two passes, so the count does not depend on the order the efforts
  // came in: first the recent ones date (and make) their cards, then every
  // finished or shelved effort is counted on whichever cards exist.
  const dated = ([, e]) => !live(e) && !e.shelved && recent(e.touched);
  for (const [n, e] of efforts.filter(dated)) { const c = card(n); c.touched = later(c.touched, e.touched); }
  for (const [n, e] of efforts) if (!live(e) && cards.has(n)) cards.get(n).finished++;

  const parked = store.themeStates(user);
  const out = [];
  for (const c of cards.values()) {
    const p = parked.get(c.name);
    c.parked = p && p.action === 'park' && (!p.until || Date.parse(p.until) > t) ? { since: p.ts, until: p.until || null } : null;
    c.open = { P0: 0, P1: 0, P2: 0, P3: 0, total: c.items.length };
    for (const i of c.items) c.open[i.tier || 'P3']++;
    c.agents = { working: 0, blocked: 0, idle: 0, done: 0 };
    for (const a of [...c.efforts.flatMap((e) => e.agents || []), ...c.sessions]) if (a.status in c.agents) c.agents[a.status]++;
    c.efforts.sort((a, b) => (Date.parse(b.touched) || 0) - (Date.parse(a.touched) || 0));
    const [word, why] = wordOf(c, { now: t, motionMs });
    const card_ = {
      name: c.name, word, why, touched: c.touched, parked: c.parked,
      clock: clockOf(c.items, t, soonMs),
      open: c.open, snoozed: c.snoozed, later: c.later,
      top: c.items.slice(0, top).map(brief),
      efforts: c.efforts, finished: c.finished, agents: c.agents,
      sessions: c.sessions.map(({ project, touched, ...s }) => s),
    };
    if (detail === c.name) card_.items = { open: c.items.map(brief), snoozed: c.snoozedItems.map(brief), later: c.laterItems.map(brief) };
    out.push(card_);
  }
  // Newest touch first; a theme nobody has touched in the window is last,
  // and among those the one with more open comes first.
  out.sort((a, b) => ((Date.parse(b.touched) || 0) - (Date.parse(a.touched) || 0)) || (b.open.total - a.open.total) || a.name.localeCompare(b.name));
  const counts = Object.fromEntries(WORDS.map((w) => [w, 0]));
  for (const c of out) counts[c.word]++;
  return {
    now: now.toISOString(), themes: out, counts,
    context: context ? { ok: !!context.ok, at: context.at || null, error: context.error || null, stale: !!context.stale } : null,
  };
}
