// The board (plan §18): the store cut by theme. What a theme is called, the
// word a card carries and the sentence that earned it, when you last
// touched it, the nearest date, the efforts beside the items, and parking.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Store } from '../lib/store.js';
import { board, namer, defaultTheme, UNSORTED, WORDS } from '../lib/themes.js';
import { NerveApi, effortsOf } from '../lib/nerve-api.js';
import { createThemeActor } from '../lib/actions.js';
import { createApp } from '../lib/api.js';
import { loadPrefs, loadConfig } from '../lib/config.js';
import ledger from '../sources/ledger.js';
import questions from '../sources/questions.js';
import { demoNerve, nerveState } from './fake-nerve.js';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ME = 'alice';
const NOW = new Date('2026-12-20T18:00:00Z');
const ago = (h) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const themeOf = { github: (i) => i.repo, crm: (i) => i.data?.project || null, ledger: ledger.theme };

/** An item in the store at a tier and a state, as a poll would leave it. */
function put(store, { source = 'github', key, repo = null, tier = 'P2', state = 'open', title = key, data = {}, kind = 'issue' }) {
  const { item } = store.upsertItem({ user: ME, source, key, kind, title, repo, data, last_activity: ago(100) }, ago(100));
  store.setTier(item.id, tier, 1, ago(100));
  if (state !== 'open') store.setState(item.id, state, null, ago(100));
  return item;
}
const card = (b, name) => b.themes.find((t) => t.name === name);
const view = (store, opts = {}) => board(store, { user: ME, themeOf, now: NOW, ...opts });

test('a theme is the last segment of a project, lowercased, unless the preferences fold it', () => {
  assert.equal(defaultTheme('acme/widgets'), 'widgets');
  assert.equal(defaultTheme('Acme Corp'), 'acme corp');
  assert.equal(defaultTheme(''), null);
  const name = namer({ acme: ['acme/*', 'crm:Acme Corp', 'efforts:widgets'], leads: ['crm:*'] }, ['github', 'crm']);
  assert.equal(name('github', 'acme/widgets'), 'acme');
  assert.equal(name('github', 'ACME/Site'), 'acme', 'a glob ignores case, as a login does');
  assert.equal(name('crm', 'Acme Corp'), 'acme', 'first match wins, so the narrow entry sits above the wide one');
  assert.equal(name('crm', 'Globex'), 'leads');
  assert.equal(name('efforts', 'widgets'), 'acme');
  assert.equal(name('efforts', 'site'), 'site', 'a pattern confined to one source leaves the others alone');
  assert.equal(name('github', 'other/thing'), 'thing');
  assert.equal(name('github', null), null, 'no project is no theme — the board says unsorted');
  // A prefix that is not a source is part of the pattern, not a scope.
  assert.equal(namer({ t: ['todo:x'] }, ['github'])('github', 'todo:x'), 't');
});

test('each word is a rule with its sentence, first that fits', async () => {
  const store = new Store();
  put(store, { key: 'a/now#1', repo: 'a/now', tier: 'P0', title: 'Reply to carol' });
  put(store, { key: 'a/mine#1', repo: 'a/mine', tier: 'P1', title: 'Your pull moved' });
  put(store, { key: 'a/quiet#1', repo: 'a/quiet', tier: 'P3' });
  const touched = put(store, { key: 'a/busy#1', repo: 'a/busy', tier: 'P2' });
  store.addAction({ item_id: touched.id, action: 'seen', by: 'web' }, ago(3));
  const done = put(store, { key: 'a/shipped#1', repo: 'a/shipped', state: 'done' });
  store.addAction({ item_id: done.id, action: 'done', by: 'web' }, ago(24 * 5));
  const b = view(store, { context: await demoNerve({ now: () => NOW }).efforts() });
  assert.deepEqual([card(b, 'now').word, card(b, 'now').why], ['needs you', '1 thing waiting on you now — Reply to carol']);
  assert.deepEqual([card(b, 'mine').word, card(b, 'mine').why], ['needs you', '1 thing of yours moving — Your pull moved']);
  assert.equal(card(b, 'widgets').word, 'running', 'an agent is working in one of its worktrees');
  assert.deepEqual([card(b, 'busy').word, card(b, 'busy').why], ['in motion', 'you touched it 3 h ago']);
  assert.equal(card(b, 'site').word, 'drifting');
  assert.match(card(b, 'site').why, /^pricing-copy \(unpushed, quiet, 19 d\)$/);
  assert.equal(card(b, 'quiet').word, 'idle');
  assert.match(card(b, 'quiet').why, /^1 open — nothing pressing, nothing moving$/);
  assert.deepEqual([card(b, 'shipped').word, card(b, 'shipped').why], ['stable', 'nothing open, nothing uncommitted'], 'what you finished this month is still where you were');
  assert.deepEqual(Object.keys(b.counts), WORDS);
  assert.equal(Object.values(b.counts).reduce((a, n) => a + n, 0), b.themes.length);
  store.close();
});

test('an open pull request with nothing asked of you is waiting on others; a blocked agent needs you', () => {
  const store = new Store();
  const state = nerveState({ now: () => NOW });
  // Nobody is working: the review is all that is left of widgets.
  state.projects[0].tasks[1].agents = [];
  state.projects[0].tasks[1].last_commit = ago(24 * 9);
  state.projects[0].tasks[0].last_commit = ago(24 * 9);
  state.projects[0].tasks[0].handoff.updated = ago(24 * 9).slice(0, 10);
  let b = view(store, { context: { ok: true, ...effortsOf(state) } });
  assert.deepEqual([card(b, 'widgets').word, card(b, 'widgets').why], ['waiting on others', '1 pull request open, nothing asked of you']);
  state.projects[0].tasks[1].agents = [{ status: 'blocked', title: 'needs a yes', updated: ago(1) }];
  b = view(store, { context: { ok: true, ...effortsOf(state) } });
  assert.deepEqual([card(b, 'widgets').word, card(b, 'widgets').why], ['needs you', '1 agent blocked on you']);
  store.close();
});

test('newest touch first: your actions, your events at the far end, your commits — never the system, a source, or somebody else', () => {
  const store = new Store();
  const mine = put(store, { key: 'o/mine#1', repo: 'o/mine' });
  const theirs = put(store, { key: 'o/theirs#1', repo: 'o/theirs' });
  const swept = put(store, { key: 'o/swept#1', repo: 'o/swept' });
  const old = put(store, { key: 'o/old#1', repo: 'o/old' });
  store.addEvents(mine.id, [{ key: 'e1', ts: ago(2), kind: 'comment', actor: 'Alice' }]);
  store.addEvents(theirs.id, [{ key: 'e2', ts: ago(1), kind: 'comment', actor: 'carol' }]);
  store.addAction({ item_id: swept.id, action: 'expired', by: 'system' }, ago(1));
  store.addAction({ item_id: swept.id, action: 'resolved', by: 'source:github' }, ago(1));
  store.addAction({ item_id: old.id, action: 'seen', by: 'slack' }, ago(24 * 40));
  const b = view(store, { identity: { github: ME } });
  assert.equal(card(b, 'mine').touched, ago(2), 'a login compares without case');
  assert.equal(card(b, 'theirs').touched, null);
  assert.equal(card(b, 'swept').touched, null, 'an expiry and a resolution are not yours');
  assert.equal(card(b, 'old').touched, null, 'outside the thirty days');
  assert.equal(b.themes[0].name, 'mine');
  store.close();
});

test('an idle agent left in a tab is not a touch; a finished effort dates its card and is a count, not a line', async () => {
  const store = new Store();
  const b = view(store, { context: await demoNerve({ now: () => NOW }).efforts() });
  // platform has only an idle session in its main checkout, sampled five hours ago.
  assert.equal(card(b, 'platform').touched, null);
  assert.deepEqual([card(b, 'platform').word, card(b, 'platform').why], ['idle', '1 agent session left open — nothing pressing, nothing moving']);
  assert.deepEqual(card(b, 'platform').sessions, [{ status: 'idle', title: '(fake) Platform chores', model: 'fake' }]);
  const site = card(b, 'site');
  assert.deepEqual(site.efforts.map((e) => e.name), ['pricing-copy']);
  assert.equal(site.finished, 1, 'the merged one waiting to be put away');
  assert.equal(site.touched, ago(24 * 6), 'and it is the last thing you did there');
  // An effort last worked on outside the window keeps its own age and
  // does not date the card, exactly as an old action does not.
  const old = nerveState({ now: () => NOW });
  old.projects[1].tasks[0].last_commit = ago(24 * 45); old.projects[1].tasks[0].handoff.updated = ago(24 * 45).slice(0, 10);
  old.projects[1].tasks[1].last_commit = ago(24 * 45);
  const stale = card(view(store, { context: { ok: true, ...effortsOf(old) } }), 'site');
  assert.deepEqual([stale.touched, stale.efforts[0].touched, stale.word, stale.finished], [null, ago(24 * 45), 'drifting', 1]);
  // The count of finished efforts does not depend on the order they came in.
  const pair = [{ project: 'p', name: 'shelved', state: 'finished', loose: [], shelved: true, touched: ago(24 * 45), agents: [] }, { project: 'p', name: 'merged', state: 'finished', loose: [], shelved: false, touched: ago(24), agents: [] }];
  for (const efforts of [pair, [...pair].reverse()]) assert.equal(card(view(store, { context: { ok: true, efforts, agents: [] } }), 'p').finished, 2);
  assert.equal(card(view(store, { context: { ok: true, efforts: [pair[0]], agents: [] } }), 'p'), undefined, 'old finished work alone makes no card');
  const widgets = card(b, 'widgets');
  assert.deepEqual(widgets.efforts.map((e) => [e.name, e.state, e.pr?.number ?? null, e.preview]), [['export-limit', 'active', null, null], ['stream-502', 'review', 41, 'http://widgets-stream-502.example.test']]);
  assert.equal(widgets.finished, 1, 'shelved: counted, never drawn, never a touch');
  assert.deepEqual(widgets.agents, { working: 1, blocked: 0, idle: 0, done: 0 });
  store.close();
});

test('the clock is the nearest date among what is open: an overdue one first, a start that has passed never', () => {
  const store = new Store();
  put(store, { source: 'crm', key: 't1', title: 'Send the invoice', data: { project: 'acme', due: ago(-30) } });
  put(store, { source: 'crm', key: 't2', title: 'Call them back', data: { project: 'acme', due: ago(-72) } });
  put(store, { source: 'crm', key: 'm1', title: 'Yesterday\'s meeting', data: { project: 'acme', start: ago(20) } });
  put(store, { source: 'crm', key: 't3', title: 'Renew the domain', data: { project: 'late', nudge: '2026-12-18' } });
  put(store, { source: 'crm', key: 't4', title: 'Whenever', data: { project: 'calm' } });
  const b = view(store);
  const acme = card(b, 'acme').clock;
  assert.deepEqual([acme.title, acme.kind, acme.overdue, acme.soon], ['Send the invoice', 'due', false, true]);
  const late = card(b, 'late').clock;
  assert.deepEqual([late.title, late.overdue, late.day], ['Renew the domain', true, true]);
  assert.equal(card(b, 'calm').clock, null, 'no date is said, not invented');
  store.close();
});

test('parking is a fact about a theme: it holds until its date or until taken back, and a P0 still shows through', () => {
  const store = new Store();
  const item = put(store, { key: 'o/r#1', repo: 'o/r', tier: 'P1', title: 'Yours' });
  let t = NOW;
  const actTheme = createThemeActor({ store, user: ME, now: () => t });
  assert.deepEqual(actTheme({ theme: 'r', action: 'park', until: '7d', by: 'web' }), { theme: 'r', action: 'park', until: '2026-12-27T18:00:00.000Z' });
  let c = card(view(store), 'r');
  assert.deepEqual([c.word, c.why, c.parked.until], ['parked', 'you parked it until 2026-12-27', '2026-12-27T18:00:00.000Z']);
  assert.equal(store.item(item.id).state, 'open', 'no item moved');
  // A P0 is somebody waiting now, and a park is not a mute.
  store.setTier(item.id, 'P0', 1);
  assert.equal(card(view(store), 'r').word, 'needs you');
  store.setTier(item.id, 'P1', 1);
  // Past its date the park has lapsed, with nobody pressing anything.
  assert.equal(card(view(store, { now: new Date('2026-12-28T00:00:00Z') }), 'r').word, 'needs you');
  // No date: parked until taken back.
  actTheme({ theme: 'r', action: 'park' });
  assert.equal(card(view(store, { now: new Date('2027-06-01T00:00:00Z') }), 'r').why, 'you parked it');
  t = new Date(NOW.getTime() + 1000);
  actTheme({ theme: 'r', action: 'unpark' });
  assert.equal(card(view(store), 'r').parked, null);
  assert.throws(() => actTheme({ theme: 'r', action: 'bury' }), /action must be one of park, unpark/);
  assert.throws(() => actTheme({ theme: 'r', action: 'park', until: 'yesterday' }), /until must be/);
  assert.throws(() => actTheme({ action: 'park' }), /theme \(string\) is required/);
  store.close();
});

test('what has no project is unsorted; a handoff sits with its project and a team question with its organization', () => {
  const store = new Store();
  put(store, { source: 'ledger', key: 'row:abc', kind: 'todo', title: 'Open the port' });
  put(store, { source: 'ledger', key: 'handoff:widgets--stream-502', kind: 'todo', title: 'review widgets/stream-502' });
  put(store, { source: 'mystery', key: 'm1', title: 'From a source that names no project' });
  const b = view(store);
  assert.equal(card(b, UNSORTED).open.total, 2);
  assert.equal(card(b, 'widgets').open.total, 1);
  assert.equal(questions.theme({ repo: 'acme/7' }), 'acme');
  assert.equal(ledger.theme({ key: 'row:abc' }), null);
  store.close();
});

test('a card carries its top rows in the list\'s order, and every row when asked for by name', () => {
  const store = new Store();
  for (const [n, tier] of [[1, 'P3'], [2, 'P0'], [3, 'P2'], [4, 'P1'], [5, 'P2']]) { const i = put(store, { key: `o/r#${n}`, repo: 'o/r', tier, title: `t${n}` }); store.setScore(i.id, { P0: 400, P1: 300, P2: 200, P3: 100 }[tier] + n); }
  put(store, { key: 'o/r#6', repo: 'o/r', state: 'snoozed', title: 't6' });
  put(store, { key: 'o/r#7', repo: 'o/r', state: 'later', title: 't7' });
  put(store, { key: 'o/r#8', repo: 'o/r', state: 'muted', title: 't8' });
  const c = card(view(store), 'r');
  assert.deepEqual(c.top.map((i) => i.title), ['t2', 't4', 't5']);
  assert.deepEqual([c.open, c.snoozed, c.later], [{ P0: 1, P1: 1, P2: 2, P3: 1, total: 5 }, 1, 1]);
  assert.equal(c.items, undefined, 'the board itself stays small');
  const full = card(view(store, { detail: 'r' }), 'r').items;
  assert.deepEqual([full.open.map((i) => i.title), full.snoozed.map((i) => i.title), full.later.map((i) => i.title)], [['t2', 't4', 't5', 't3', 't1'], ['t6'], ['t7']]);
  store.close();
});

test('a task page that does not answer leaves the board drawn from the store, saying so — and keeps the last good read', async () => {
  let up = true, t = 0;
  const fetch = async () => { if (!up) throw new Error('connect ECONNREFUSED'); return { ok: true, json: async () => nerveState({ now: () => NOW }) }; };
  const api = new NerveApi({ url: 'http://127.0.0.1:1/', fetch, cacheMs: 10, now: () => t });
  assert.equal(api.url, 'http://127.0.0.1:1');
  const first = await api.efforts();
  assert.equal(first.ok, true);
  assert.equal(await api.efforts(), first, 'inside the cache it is the same read');
  up = false; t = 100;
  const second = await api.efforts();
  assert.deepEqual([second.ok, second.stale, second.error, second.efforts.length], [false, true, 'connect ECONNREFUSED', first.efforts.length]);
  const store = new Store();
  put(store, { key: 'o/r#1', repo: 'o/r' });
  assert.deepEqual(view(store, { context: second }).context, { ok: false, at: first.at, error: 'connect ECONNREFUSED', stale: true });
  assert.equal(view(store).context, null, 'none configured is not the same as one that failed');
  const never = await new NerveApi({ url: 'http://x', fetch: async () => ({ ok: false, status: 502 }) }).efforts();
  assert.deepEqual([never.ok, never.error, never.efforts], [false, 'HTTP 502', []]);
  // Sessions alone are context too: kept, and marked stale.
  let agentsUp = true;
  const only = new NerveApi({ url: 'http://x', cacheMs: 0, fetch: async () => { if (!agentsUp) throw new Error('down'); return { ok: true, json: async () => ({ agents: [{ status: 'idle', where: { project: 'p', slug: null } }] }) }; } });
  await only.efforts(); agentsUp = false;
  const kept = await only.efforts();
  assert.deepEqual([kept.ok, kept.stale, kept.agents.length], [false, true, 1]);
  // Only web addresses become links.
  const odd = effortsOf({ projects: [{ name: 'p', tasks: [{ slug: 's', pr: { number: 1, url: 'javascript:alert(1)' }, stack: { up: true, url: 'data:text/html,x' } }, { slug: 'ok', pr: { url: 'https://example.test/pull/2' }, stack: { up: true, url: 'http://127.0.0.1:4000' } }] }] }).efforts;
  assert.deepEqual(odd.map((e) => [e.pr.url, e.preview]), [[null, null], ['https://example.test/pull/2', 'http://127.0.0.1:4000']]);
  // Another program's document may be missing anything.
  assert.deepEqual(effortsOf({}), { at: null, efforts: [], agents: [] });
  assert.deepEqual(effortsOf({ projects: [{ name: 'p', tasks: [{ slug: 's' }] }] }).efforts[0], { project: 'p', name: 's', state: 'active', loose: [], shelved: false, word: null, flags: [], url: null, preview: null, pr: null, next: null, handoff: null, touched: null, agents: [] });
  store.close();
});

test('the API: the board, one theme by name, and park through the one door', async () => {
  const store = new Store();
  put(store, { key: 'o/has space#1', repo: 'o/Has Space', tier: 'P1' });
  const themes = async (opts = {}) => board(store, { user: ME, themeOf, now: NOW, ...opts });
  const server = http.createServer(createApp({ store, user: ME, themes, actTheme: createThemeActor({ store, user: ME, now: () => NOW }) }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
  const post = async (p, body, headers = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  try {
    const all = await get('/api/themes');
    assert.deepEqual([all.status, all.body.themes.map((t) => t.name), all.body.context], [200, ['has space'], null]);
    const one = await get('/api/themes/has%20space');
    assert.deepEqual([one.status, one.body.theme.items.open.length], [200, 1]);
    assert.equal((await get('/api/themes/nope')).status, 404);
    assert.equal((await get('/api/themes/%E0%A4%A')).status, 404, 'a name that does not decode is no theme');
    assert.deepEqual((await post('/api/themes/has%20space/act', { action: 'park', until: '1d' })).body, { ok: true, theme: 'has space', action: 'park', until: '2026-12-21T18:00:00.000Z' });
    assert.equal((await get('/api/themes')).body.themes[0].word, 'parked');
    assert.equal(store.themeStates(ME).get('has space').by, 'api');
    assert.equal((await post('/api/themes/nope/act', { action: 'park' })).status, 404, 'a typo parks nothing, loudly');
    assert.equal((await post('/api/themes/nope/act', { action: 'unpark' })).status, 200, 'taking a park back is always allowed');
    assert.equal((await post('/api/themes/has%20space/act', { action: 'bury' })).status, 400);
    assert.equal((await post('/api/themes/has%20space/act', {})).status, 400);
    assert.equal((await post('/api/themes/has%20space/act', { action: 'unpark' }, { origin: 'http://evil.example' })).status, 403, 'a write from another origin is refused, as for an item');
    const page = await fetch(`${base}/board`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>triage · board<\/title>/);
    // Not wired up is said, not a 404.
    const bare = http.createServer(createApp({ store, user: ME }));
    await new Promise((r) => bare.listen(0, '127.0.0.1', r));
    try { assert.equal((await fetch(`http://127.0.0.1:${bare.address().port}/api/themes`)).status, 503); } finally { bare.close(); }
  } finally { server.close(); store.close(); }
});

test('configuration: themes in the preferences file are refused when malformed; the task page is off unless named', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'triage-themes-'));
  const write = (body) => { const f = path.join(dir, 'preferences.json'); writeFileSync(f, JSON.stringify(body)); return f; };
  try {
    assert.deepEqual(loadPrefs(write({ themes: { acme: ['acme/*', 'crm:Acme Corp'] } })).themes, { acme: ['acme/*', 'crm:Acme Corp'] });
    assert.deepEqual(loadPrefs(write({})).themes, {});
    assert.throws(() => loadPrefs(write({ themes: ['acme'] })), /themes must be an object/);
    assert.throws(() => loadPrefs(write({ themes: { acme: 'acme/*' } })), /themes\."acme" must be a list/);
    assert.throws(() => loadPrefs(write({ themes: { acme: [] } })), /must be a list/);
    assert.throws(() => loadPrefs(write({ themes: { acme: [''] } })), /must be a list/);
    assert.throws(() => loadPrefs(write({ themes: { 'a/b': ['x'] } })), /not a theme name/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const cfg = (e) => loadConfig({ TRIAGE_ENV: '/nonexistent/triage.env', ...e });
  assert.deepEqual(cfg({}).efforts, { mode: 'off', url: null, page: null });
  assert.deepEqual(cfg({ TRIAGE_NERVE_URL: 'off' }).efforts.mode, 'off');
  assert.deepEqual(cfg({ TRIAGE_NERVE_URL: 'http://127.0.0.1:3200/', TRIAGE_NERVE_PAGE: 'https://tasks.example.test/' }).efforts, { mode: 'on', url: 'http://127.0.0.1:3200', page: 'https://tasks.example.test' });
  assert.throws(() => cfg({ TRIAGE_NERVE_URL: 'nerve' }), /TRIAGE_NERVE_URL is not a URL/);
  assert.throws(() => cfg({ TRIAGE_NERVE_URL: 'http://127.0.0.1:3200', TRIAGE_NERVE_PAGE: 'javascript:alert(1)' }), /TRIAGE_NERVE_PAGE must be an http or https address/);
  assert.throws(() => cfg({ TRIAGE_NERVE_URL: 'file:///etc/passwd' }), /must be https/);
  assert.throws(() => cfg({ TRIAGE_NERVE_URL: 'http://tasks.example.test' }), /must be https for tasks\.example\.test/);
  assert.equal(cfg({ TRIAGE_NERVE_URL: 'https://tasks.example.test' }).efforts.mode, 'on');
  assert.equal(loadConfig({ TRIAGE_DEMO: '1', TRIAGE_NERVE_URL: 'http://127.0.0.1:3200' }).efforts.mode, 'fake', 'the demo never reads the page you named');
  assert.equal(loadConfig({ TRIAGE_DEMO: '1', TRIAGE_NERVE_URL: 'off' }).efforts.mode, 'off');
});
