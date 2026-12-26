// triage — the board page (plan §18). Reads /api/themes and /healthz and
// draws one band per theme: what state it is in and why, when you last
// touched it, what is in flight there, what is waiting there, and the
// nearest date. The list is for getting things off your plate; this is for
// finding your place again.
//
// The server decides everything a card says — the word, its sentence, the
// order by touch — and the page only arranges: three shelves (live, parked,
// stable), an order you can change, a find box. A card opens in place to
// every row of its theme, where the list's own actions work; parking is the
// one thing that is said about a theme rather than an item.
const $ = (s, el = document) => el.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const link = (text, href, cls) => { const a = el('a', cls, text); a.href = href; a.target = '_blank'; a.rel = 'noopener'; return a; };
const STATE_ORDER = ['needs you', 'running', 'in motion', 'drifting', 'waiting on others', 'idle', 'parked', 'stable'];
const DAY = 86_400_000;

function ago(iso) {
  if (!iso) return 'not in thirty days';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
function when(c) {
  const d = new Date(c.at);
  const date = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  return c.day ? date : `${date} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

let toastTimer;
function toast(text, bad = false) {
  let t = $('.toast'); if (!t) { t = el('div', 'toast'); document.body.append(t); }
  t.textContent = text; t.classList.toggle('bad', bad);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), 5000);
}

// What the page remembers: the order (a preference), which card is open and
// where the cursor is (by name, so a reload or a re-sort keeps your place).
const pref = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch {} return null; };
let sort = new URLSearchParams(location.search).get('order') || pref('triage.board.order') || 'touch';
let only = null;          // a word from the masthead tiles, or null
let opened = new URLSearchParams(location.search).get('open') || null;   // the theme whose rows are shown; `?open=name` is a link to one
let current = opened;     // the theme under the keyboard's cursor
let board = null;
let generation = 0;

// Where a band falls on the order's own axis — the headings between them.
const groups = {
  touch: (t) => { const d = t.touched ? Date.now() - Date.parse(t.touched) : Infinity; return d < DAY ? 'in the last day' : d < 7 * DAY ? 'this week' : d < 30 * DAY ? 'this month' : 'not in thirty days'; },
  clock: (t) => (!t.clock ? 'no date' : t.clock.overdue ? 'already past' : t.clock.soon ? 'inside two days' : 'later'),
  state: (t) => t.word,
};
const sorters = {
  touch: () => 0,   // the server's order
  clock: (a, b) => (a.clock ? Date.parse(a.clock.at) : Infinity) - (b.clock ? Date.parse(b.clock.at) : Infinity),
  state: (a, b) => STATE_ORDER.indexOf(a.word) - STATE_ORDER.indexOf(b.word),
};

async function act(node, path, body, done) {
  node.classList.add('busy');
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, by: 'web' }) });
    const answer = await r.json();
    if (!r.ok) throw new Error(answer.error || r.statusText);
    toast(done(answer), /^not marked/.test(answer.marked || ''));
    await load();
  } catch (e) {
    toast(`${body.action} failed: ${e.message}`, true);
  } finally {
    // A refresh that fails leaves this card on the page; it must not stay
    // dimmed. One that succeeds has replaced it, and this touches nothing.
    node.classList.remove('busy');
  }
}
const park = (node, t, until) => act(node, `/api/themes/${encodeURIComponent(t.name)}/act`, { action: 'park', until }, (a) => `${t.name}: parked${a.until ? ` until ${new Date(a.until).toLocaleDateString([], { month: 'short', day: 'numeric' })}` : ''}`);
const unpark = (node, t) => act(node, `/api/themes/${encodeURIComponent(t.name)}/act`, { action: 'unpark' }, () => `${t.name}: back on the board`);

function effort(e) {
  const li = el('li', 'effort');
  const line = el('div', 'line');
  line.append(el('b', null, e.name));
  if (e.word) line.append(el('span', 'flag', e.word));
  for (const f of e.loose || []) line.append(el('span', 'flag loose', f));
  for (const a of e.agents || []) { const s = el('span', `flag agent ${a.status || ''}`, `agent ${a.status || '?'}`); if (a.title) s.title = a.title; line.append(s); }
  if (e.pr?.url) { const a = link(`#${e.pr.number ?? 'pr'}`, e.pr.url); a.title = e.pr.title || 'the pull request'; line.append(a); }
  if (e.preview) line.append(link('preview', e.preview));
  if (e.url) { const a = link('task', e.url); a.title = 'the task page'; line.append(a); }
  li.append(line);
  if (e.next) { const next = el('div', 'next'); next.append(el('span', 'k', 'next: '), e.next); li.append(next); }
  return li;
}

/** One row of the open card — the list's row in miniature, with the three
 *  actions that make sense from here. Anything finer is the list's. */
function row(i, node) {
  const li = el('li', 'row');
  li.append(el('span', `word ${i.tier || 'P3'}`, i.tier || '—'));
  const what = el('div', 'what');
  const title = el('div', 'title');
  const a = i.url ? link(i.title, i.url) : el('span', 'plain', i.title);
  if (!i.url && i.context) a.title = i.context;
  title.append(a, el('span', 'repo', i.kind === 'todo' && i.owner ? i.owner : i.repo || i.source));
  const why = el('div', 'why');
  if (i.reason) why.append(el('span', null, i.reason));
  why.append(el('span', 'age', ago(i.last_activity)));
  what.append(title, why);
  const acts = el('div', 'acts');
  const button = (label, action, until) => { const b = el('button', action, label); b.type = 'button'; b.onclick = () => act(node, `/api/items/${i.id}/act`, { action, until }, (r) => `${i.title.slice(0, 48)}: ${action}${r.marked ? ` — ${r.marked}` : ''}`); return b; };
  if (i.kind === 'question') { const q = el('a', 'open primary', 'Answer questions'); q.href = `/question.html?id=${i.id}`; acts.append(q); }
  else if (i.choices?.length) for (const c of i.choices) { const b = el('button', 'choice', `${c.key}) ${c.label}`); b.type = 'button'; b.onclick = () => act(node, `/api/items/${i.id}/act`, { action: 'answer', choice: c.key }, () => `${i.title.slice(0, 48)}: answered ${c.key}) ${c.label}`); acts.append(b); }
  else if (i.state === 'open') acts.append(button('Done', 'done'));
  if (i.state === 'open') acts.append(button('Snooze 1d', 'snooze', '1d'), button('Later', 'later'));
  else acts.append(button('Reopen', 'open'));
  li.append(what, acts);
  return li;
}

function card(t) {
  const node = el('article', 'card'); node.dataset.word = t.word; node.dataset.name = t.name; node.theme = t;
  node.tabIndex = -1;
  // Your last touch leads the band: it is the order the board is in.
  const rail = el('div', 'rail', t.touched ? ago(t.touched) : '30 d+');
  rail.title = t.touched ? `your last touch: ${new Date(t.touched).toLocaleString()}` : 'nothing of yours here in thirty days';
  // The theme as a sentence: its name, then its word.
  const lead = el('div', 'lead');
  const say = el('h3', 'say');
  const name = el('button', 'name', t.name); name.type = 'button'; name.title = 'every row of this theme (enter)';
  name.onclick = () => { opened = opened === t.name ? null : t.name; current = t.name; draw(); };
  const state = el('span', 'state', t.word); state.dataset.word = t.word; state.title = t.why;
  // The weight is the age of the oldest loose effort, not of the theme: the
  // theme may have been touched yesterday in another worktree.
  const oldest = Math.min(...t.efforts.filter((e) => e.loose?.length && e.touched).map((e) => Date.parse(e.touched)));
  if (t.word === 'drifting' && Number.isFinite(oldest)) state.style.fontWeight = String(300 + Math.min(350, Math.round((Date.now() - oldest) / DAY / 30 * 350)));
  say.append(name, ' ', state);
  lead.append(say, el('p', 'because', t.why));

  const c = t.clock;
  const clock = el('p', `clock ${c ? (c.overdue ? 'overdue' : c.soon ? 'soon' : '') : 'none'}`, c ? `${c.kind === 'starts' ? 'starts' : c.overdue ? 'was due' : 'due'} ${when(c)}` : 'no date on anything here');
  if (c) clock.title = c.title;
  lead.append(clock);

  const parks = el('div', 'parks');
  if (t.parked) { const b = el('button', 'primary', 'Unpark'); b.type = 'button'; b.onclick = () => unpark(node, t); parks.append(b); }
  else for (const [label, until] of [['Park 1d', '1d'], ['Park 7d', '7d'], ['Park', null]]) { const b = el('button', null, label); b.type = 'button'; b.title = until ? `off the board for ${until}` : 'off the board until you take it back'; b.onclick = () => park(node, t, until); parks.append(b); }
  lead.append(parks);
  node.append(rail, lead);

  const sessions = t.sessions || [];
  if (t.efforts.length || sessions.length || t.finished) {
    const part = el('div', 'part flight');
    const label = el('div', 'label', 'in flight');
    if (t.finished) label.append(el('span', null, `${t.finished} finished or shelved`));
    part.append(label);
    const ul = el('ul');
    for (const e of t.efforts) ul.append(effort(e));
    for (const s of sessions) { const li = el('li', 'effort'); const line = el('div', 'line'); line.append(el('b', null, 'main checkout'), el('span', `flag agent ${s.status || ''}`, `agent ${s.status || '?'}`)); li.append(line); if (s.title) li.append(el('div', 'next', s.title)); ul.append(li); }
    if (ul.children.length) part.append(ul);
    node.append(part);
  }

  if (t.open.total || t.snoozed || t.later) {
    const part = el('div', 'part waiting');
    const label = el('div', 'label', 'waiting');
    const tiers = el('span', 'tiers');
    for (const p of ['P0', 'P1', 'P2', 'P3']) if (t.open[p]) tiers.append(el('span', p, `${t.open[p]} ${p}`));
    label.append(tiers);
    if (t.snoozed) label.append(el('span', null, `${t.snoozed} snoozed`));
    if (t.later) label.append(el('span', null, `${t.later} later`));
    part.append(label);
    if (opened === t.name) {
      const rows = el('ul', 'rows');
      rows.append(el('li', 'empty', 'loading…'));
      part.append(rows);
      detail(t, rows, node);
    } else if (t.top.length) {
      const ul = el('ul', 'lines');
      for (const i of t.top) { const li = el('li'); li.append(el('span', `word ${i.tier || 'P3'}`, i.tier || '—'), i.url ? link(i.title, i.url) : el('span', null, i.title)); li.lastChild.title = i.reason || i.title; ul.append(li); }
      part.append(ul);
    }
    const more = t.open.total - t.top.length;
    const b = el('button', 'more', opened === t.name ? 'Close' : more > 0 ? `All rows, ${more} more` : 'All rows'); b.type = 'button'; b.onclick = name.onclick;
    part.append(b);
    node.append(part);
  }

  if (opened === t.name) node.classList.add('open');
  return node;
}

/** Every row of one theme, fetched when its card is opened. */
async function detail(t, rows, node) {
  try {
    const r = await fetch(`/api/themes/${encodeURIComponent(t.name)}`);
    const body = await r.json();
    if (!r.ok) throw new Error(body.error || r.statusText);
    rows.replaceChildren();
    const items = body.theme.items || { open: [], snoozed: [], later: [] };
    for (const [key, label] of [['open', null], ['snoozed', 'snoozed'], ['later', 'later']]) {
      if (label && items[key].length) { const h = el('li'); h.append(el('h3', null, label)); rows.append(h); }
      for (const i of items[key]) rows.append(row(i, node));
    }
    if (!rows.children.length) rows.append(el('li', 'empty', 'nothing open here'));
  } catch (e) { rows.replaceChildren(el('li', 'empty', `could not read this theme: ${e.message}`)); }
}

function draw() {
  if (!board) return;
  const q = $('#q').value.trim().toLowerCase();
  let themes = board.themes.filter((t) => (!q || t.name.toLowerCase().includes(q)) && (!only || t.word === only));
  if (Object.hasOwn(sorters, sort) && sort !== 'touch') themes = [...themes].sort(sorters[sort]);
  const shelves = { live: [], parked: [], stable: [] };
  for (const t of themes) shelves[t.word === 'parked' ? 'parked' : t.word === 'stable' ? 'stable' : 'live'].push(t);
  for (const [id, list] of Object.entries(shelves)) {
    const sec = $(`#${id}`), grid = $('.cards', sec);
    const kids = [];
    let last = null;
    for (const t of list) {
      const g = id === 'live' ? groups[Object.hasOwn(groups, sort) ? sort : 'touch'](t) : null;
      if (g && g !== last) kids.push(el('h2', null, g));
      last = g;
      kids.push(card(t));
    }
    grid.replaceChildren(...kids);
    if (id !== 'live') sec.hidden = !list.length;
    else if (!list.length) grid.append(el('p', 'empty', q || only ? 'no theme matches' : 'nothing in flight and nothing waiting'));
  }
  $('.controls').classList.toggle('narrowed', !!(q || only));
  place();
}

function place(focus = false) {
  const cards = [...document.querySelectorAll('.card')];
  for (const c of cards) c.classList.toggle('current', c.dataset.name === current);
  const cur = cards.find((c) => c.dataset.name === current);
  if (cur && focus) cur.scrollIntoView({ block: 'nearest' });
  return cards;
}
function move(step) {
  const cards = place();
  if (!cards.length) return;
  const i = cards.findIndex((c) => c.dataset.name === current);
  current = cards[Math.min(cards.length - 1, Math.max(0, i < 0 ? 0 : i + step))].dataset.name;
  place(true);
}

async function load() {
  const gen = ++generation;
  try {
    const [b, health] = await Promise.all([fetch('/api/themes').then((r) => r.json()), fetch('/healthz').then((r) => r.json())]);
    if (gen !== generation) return;
    if (b.error) throw new Error(b.error);
    board = b;
    // A link to a theme that has left the board opens nothing — and must
    // not hold the page still as an open card does.
    if (opened && !b.themes.some((t) => t.name === opened)) opened = null;
    const glance = $('#glance');
    glance.replaceChildren();
    for (const w of STATE_ORDER) {
      const n = b.counts[w] || 0;
      if (!n) continue;
      const tile = el('button', `tile ${w === 'needs you' ? 'p0' : w === 'drifting' ? 'p1' : ''}`); tile.type = 'button';
      tile.setAttribute('aria-pressed', String(only === w));
      tile.title = only === w ? 'show every theme' : `only themes that are ${w}`;
      tile.append(el('b', null, String(n)), ` ${w}`);
      tile.onclick = () => { only = only === w ? null : w; load(); };
      glance.append(tile);
    }
    const open = b.themes.reduce((n, t) => n + t.open.total, 0), efforts = b.themes.reduce((n, t) => n + t.efforts.length, 0);
    const summary = $('#summary');
    summary.replaceChildren(`${b.themes.length} themes, ${open} open${b.context ? `, ${efforts} in flight` : ''}`);
    // What the cards cannot show, said once: no task page named, or one
    // that did not answer — a card with no efforts must not read as "none".
    if (!b.context) summary.append(', ', el('span', 'context-off', 'items only: no task page is configured'));
    else if (!b.context.ok) summary.append(', ', el('span', 'context-off bad', `efforts ${b.context.stale ? 'stale' : 'missing'}: the task page did not answer (${b.context.error})`));
    $('#dot').className = `dot ${health.failing?.length || (b.context && !b.context.ok) ? 'bad' : 'ok'}`;
    const observed = $('#observed');
    observed.replaceChildren(`${health.user} · read ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`);
    if (health.failing?.length) { const a = el('a', 'failing', `${health.failing.join(', ')} failing`); a.href = '/api/sources'; observed.append(' · ', a); }
    draw();
  } catch (e) {
    if (gen !== generation) return;
    $('#dot').className = 'dot bad';
    $('#observed').textContent = `cannot reach the service: ${e.message}`;
  }
}

// Own properties only: `?order=__proto__` is not an order.
$('#sort').value = Object.hasOwn(sorters, sort) ? sort : (sort = 'touch');
$('#sort').onchange = (e) => { sort = e.target.value; pref('triage.board.order', sort); draw(); };
$('#q').oninput = draw;
$('#clear').onclick = () => { $('#q').value = ''; only = null; load(); };
$('#theme').onclick = () => {
  const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  pref('triage.theme', next);
};
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const typing = e.target.matches?.('input, select, textarea');
  if (e.key === 'Escape') { if (typing) e.target.blur(); if (opened) { opened = null; draw(); } else if ($('#q').value || only) $('#clear').click(); return; }
  if (typing) return;
  const cur = [...document.querySelectorAll('.card')].find((c) => c.dataset.name === current);
  if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); move(1); }
  else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
  else if (e.key === 'Enter' && cur && !e.target.closest?.('button, a')) { e.preventDefault(); $('.name', cur).click(); }
  else if (e.key === 'p' && cur) (cur.theme.parked ? unpark : park)(cur, cur.theme, null);
  else if (e.key === 'o') { const s = $('#sort'); s.selectedIndex = (s.selectedIndex + 1) % s.options.length; s.onchange({ target: s }); }
  else if (e.key === '/') { e.preventDefault(); $('#q').focus(); }
  else if (e.key === 'r') load();
  else if (e.key === 't') $('#theme').click();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
setInterval(() => { if (!document.hidden && !opened) load(); }, 60_000);
load();
