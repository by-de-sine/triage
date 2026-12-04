// Grooming (plan §17): what moves an item with nobody pressing. An item
// leaves when its source says it has stopped needing you (`settled`), when
// it is news that has faded out (`expire`), and the far end is asked
// directly about what its feed has gone quiet on (`recheck`). And triage
// watches its own sources: one that stops being read is a P0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../lib/store.js';
import { Runner } from '../lib/runner.js';
import { Ranker } from '../lib/rank.js';
import { ingest, expire } from '../lib/pipeline.js';
import { threadSettled, threadTime } from '../lib/forge.js';
import rules from '../rules/thread.js';
import github from '../sources/github.js';
import health, { down } from '../sources/health.js';
import healthRules from '../rules/health.js';
import { interrupts, INTERRUPTS } from '../deliver/interrupts.js';
import { fakeApi, pull, comment } from './fake-github.js';

const ME = 'alice';
const T0 = new Date('2026-09-10T00:00:00Z');
const ev = (key, kind, actor, ts, over = {}) => ({ key, kind, actor, ts, body: '', data: {}, ...over });
const batch = (events, over = {}) => ({ item: { key: 'o/r#1', kind: 'pull', title: 'T', url: 'u', repo: 'o/r', actors: [], my_role: 'commented', last_activity: '2026-09-01T02:00:00Z', last_seen: '2026-09-01T02:00:00Z', data: { state: 'open' }, ...over }, events });
const opts = (over = {}) => ({ rules, me: ME, settled: threadSettled, rank: new Ranker({ shapes: { github: threadTime }, now: () => T0 }), now: T0, ...over });
/** ann replied after alice did: the P0 that used to sit at the top for ever. */
const waiting = () => [ev('c1', 'comment', ME, '2026-09-01T01:00:00Z'), ev('c2', 'comment', 'ann', '2026-09-01T02:00:00Z')];

test('settled: finished unless somebody spoke after it finished; answered when you spoke last; bots are nobody', () => {
  const item = (data = {}, over = {}) => ({ kind: 'pull', data: { state: 'open', ...data }, ...over });
  const s = (i, history) => threadSettled(i, { me: ME, history });
  assert.equal(s(item(), waiting()), null, 'ann is waiting on you');
  assert.match(s(item(), [...waiting(), ev('c3', 'comment', ME, '2026-09-01T03:00:00Z')]), /you spoke last/);
  assert.match(s(item(), [...waiting(), ev('r1', 'review', ME, '2026-09-01T03:00:00Z')]), /you spoke last/, 'a review is an answer too');
  assert.equal(s(item(), [...waiting(), ev('c3', 'comment', ME, '2026-09-01T03:00:00Z'), ev('q1', 'review_request', 'ann', '2026-09-01T04:00:00Z')]), null, 'asked again after you answered');
  assert.match(s(item(), [...waiting(), ev('c3', 'comment', ME, '2026-09-01T03:00:00Z'), ev('c4', 'comment', 'ci[bot]', '2026-09-01T04:00:00Z')]), /you spoke last/, 'a bot after you is not somebody waiting');
  assert.equal(s(item(), [ev('o1', 'opened', 'ann', '2026-09-01T00:00:00Z')]), null, 'you have said nothing yet');
  assert.equal(s(item({ state: 'merged', closed_at: '2026-09-01T05:00:00Z' }), waiting()), 'it was merged');
  assert.equal(s(item({ state: 'closed' }), waiting()), 'it was closed', 'a close with no time on it is final');
  assert.equal(s(item({ state: 'gone' }), waiting()), 'it is no longer there');
  assert.equal(s(item({ state: 'merged', closed_at: '2026-09-01T05:00:00Z' }), [...waiting(), ev('c5', 'comment', 'ann', '2026-09-01T06:00:00Z')]), null, 'a question under a merged pull request is still a question');
  assert.equal(s(item({ state: 'merged' }), [ev('m', 'state', ME, '2026-09-01T05:00:00Z', { data: { state: 'merged' } }), ev('c5', 'comment', 'ann', '2026-09-01T06:00:00Z')]), null, 'the merge event dates it when the item does not');
  assert.equal(s(item({ state: 'merged', closed_at: '2026-09-01T05:00:00Z' }), [...waiting(), ev('c5', 'comment', 'ann', '2026-09-01T06:00:00Z'), ev('c6', 'comment', ME, '2026-09-01T07:00:00Z')]), 'it was merged', 'and once answered it is finished again');
  assert.equal(s(item({ state: 'closed', mode: 'open' }, { kind: 'issue' }), waiting()), null, 'an issue the open set governs is reconcile\'s to resolve');
  assert.equal(s({ kind: 'release', data: {} }, []), null, 'not a thread');
  // Gone is final: nobody can answer under a thread nobody can open.
  assert.equal(s(item({ state: 'gone', closed_at: '2026-09-01T05:00:00Z' }), [...waiting(), ev('c5', 'comment', 'ann', '2026-09-01T06:00:00Z')]), 'it is no longer there');
  // A comment is not the review that was asked for.
  const answered = [...waiting(), ev('c3', 'comment', ME, '2026-09-01T03:00:00Z')];
  assert.equal(s(item({ awaiting_review: true }), answered), null, 'your review is still requested');
  assert.equal(s(item({ awaiting_review: true, state: 'merged' }), answered), 'it was merged', 'and a merge ends that too');
});

test('ingest: a merge closes the item, attributed to the source, and the interrupt is not sent for it', async () => {
  const s = new Store();
  const sent = [];
  const deliver = { interrupts: () => true, async deliver(x) { sent.push(x); return { delivered: true, note: 'sent' }; } };
  await ingest(s, { user: ME, source: 'github', batches: [batch(waiting())] }, opts({ deliver }));
  const id = s.items()[0].id;
  assert.equal(s.item(id).state, 'open'); assert.equal(s.item(id).tier, 'P0'); assert.equal(sent.length, 1);
  // You merged it. GitHub never notifies you of that; a recheck brings it.
  const merged = batch([ev('m1', 'state', ME, '2026-09-01T05:00:00Z', { data: { state: 'merged' } })], { data: { state: 'merged', closed_at: '2026-09-01T05:00:00Z' } });
  const r = await ingest(s, { user: ME, source: 'github', batches: [merged] }, opts({ deliver }));
  assert.deepEqual(r.settled, ['o/r#1']);
  assert.equal(s.item(id).state, 'done');
  const act = s.actionsFor(id).at(-1);
  assert.deepEqual([act.action, act.by, act.data.was, act.data.reason], ['resolved', 'source:github', 'open', 'it was merged']);
  assert.equal(sent.length, 1, 'nothing more was sent');
  s.close();
});

test('ingest: a finished item is not reopened by the event that finished it, and a later question does reopen it', async () => {
  const s = new Store();
  await ingest(s, { user: ME, source: 'github', batches: [batch([ev('o1', 'opened', ME, '2026-09-01T00:00:00Z')], { my_role: 'authored' })] }, opts());
  const id = s.items()[0].id;
  s.setState(id, 'done');
  // Somebody else merges your pull request: a P2, which reopens a done item.
  const merged = (events) => batch(events, { my_role: 'authored', data: { state: 'merged', closed_at: '2026-09-02T00:00:00Z' } });
  let r = await ingest(s, { user: ME, source: 'github', batches: [merged([ev('m1', 'state', 'ann', '2026-09-02T00:00:00Z', { data: { state: 'merged' } })])] }, opts());
  assert.equal(r.decisions[0].rule, 'state_change_on_mine');
  assert.equal(s.item(id).state, 'done', 'merged is finished: it stays out');
  assert.equal(s.actionsFor(id).filter((a) => a.action === 'reopen').length, 0);
  r = await ingest(s, { user: ME, source: 'github', batches: [merged([ev('c9', 'comment', 'ann', '2026-09-03T00:00:00Z', { body: 'this broke prod' })])] }, opts());
  assert.equal(s.item(id).state, 'open', 'a human under a merged pull request brings it back');
  s.close();
});

test('ingest: what an item is can change with no new event — a recheck that finds it merged closes it', async () => {
  const s = new Store();
  // The merge was read once already, by a version that left the item open.
  await ingest(s, { user: ME, source: 'github', batches: [batch([...waiting(), ev('m1', 'state', ME, '2026-09-01T05:00:00Z', { data: { state: 'merged' } })], { data: { state: 'open' } })] }, opts({ settled: null }));
  const id = s.items()[0].id;
  assert.equal(s.item(id).state, 'open');
  const r = await ingest(s, { user: ME, source: 'github', batches: [batch([], { data: { state: 'merged', closed_at: '2026-09-01T05:00:00Z' } })] }, opts());
  assert.deepEqual([r.events, r.decisions.length, r.settled.length], [0, 0, 1]);
  assert.equal(s.item(id).state, 'done');
  s.close();
});

test('ingest: a snoozed item that is merged meanwhile is resolved; your own Done and a mute are left alone', async () => {
  const s = new Store();
  for (const [key, state] of [['o/r#1', 'snoozed'], ['o/r#2', 'muted'], ['o/r#3', 'done']]) {
    await ingest(s, { user: ME, source: 'github', batches: [batch(waiting().map((e) => ({ ...e, key: key + e.key })), { key })] }, opts());
    s.setState(s.itemByKey(ME, 'github', key).id, state, state === 'snoozed' ? '2026-12-01T00:00:00Z' : null);
  }
  for (const key of ['o/r#1', 'o/r#2', 'o/r#3']) await ingest(s, { user: ME, source: 'github', batches: [batch([], { key, data: { state: 'merged' } })] }, opts());
  assert.deepEqual(['o/r#1', 'o/r#2', 'o/r#3'].map((k) => s.itemByKey(ME, 'github', k).state), ['done', 'muted', 'done']);
  assert.equal(s.actionsFor(s.itemByKey(ME, 'github', 'o/r#3').id).length, 0, 'nothing was written over your Done');
  s.close();
});

test('expire: news that has faded out leaves; somebody waiting, however old, never does', async () => {
  const s = new Store();
  const rank = new Ranker({ shapes: { github: threadTime }, now: () => T0 });
  const o = opts({ rank, settled: null });
  await ingest(s, { user: ME, source: 'github', batches: [
    batch(waiting(), { key: 'o/r#1' }),                                                                                  // P0, waiting, nine days old
    batch([ev('b1', 'comment', 'ci[bot]', '2026-09-01T02:00:00Z')], { key: 'o/r#2', my_role: 'subscribed' }),            // bot_only: news, nine days old
    batch([ev('b2', 'comment', 'ci[bot]', '2026-09-09T12:00:00Z')], { key: 'o/r#3', my_role: 'subscribed', last_activity: '2026-09-09T12:00:00Z' }),   // news, twelve hours old
  ] }, o);
  assert.deepEqual(expire(s, { user: ME, below: 0 }, { rank, now: T0 }), [], 'zero turns it off');
  const out = expire(s, { user: ME, below: 0.01 }, { rank, now: T0 });
  assert.deepEqual(out.map((i) => i.key), ['o/r#2']);
  assert.deepEqual(['o/r#1', 'o/r#2', 'o/r#3'].map((k) => s.itemByKey(ME, 'github', k).state), ['open', 'done', 'open']);
  const act = s.actionsFor(s.itemByKey(ME, 'github', 'o/r#2').id).at(-1);
  assert.deepEqual([act.action, act.by], ['expired', 'system']);
  assert.match(act.data.reason, /goes stale fast/);
  assert.deepEqual(expire(s, { user: ME, below: 0.01 }, { rank, now: T0 }), [], 'and it is said once');
  // More of the same does not bring it back; a person does.
  await ingest(s, { user: ME, source: 'github', batches: [batch([ev('b3', 'comment', 'ci[bot]', '2026-09-10T00:00:00Z')], { key: 'o/r#2', my_role: 'subscribed' })] }, o);
  assert.equal(s.itemByKey(ME, 'github', 'o/r#2').state, 'done');
  await ingest(s, { user: ME, source: 'github', batches: [batch([ev('h1', 'comment', 'ann', '2026-09-10T00:00:00Z', { body: '@alice look' })], { key: 'o/r#2', my_role: 'subscribed' })] }, o);
  assert.equal(s.itemByKey(ME, 'github', 'o/r#2').state, 'open');
  s.close();
});

test('expire: a bot talking over somebody who is waiting does not let the thread expire', async () => {
  const s = new Store();
  const rank = new Ranker({ shapes: { github: threadTime }, now: () => T0 });
  const o = opts({ rank, settled: null });
  await ingest(s, { user: ME, source: 'github', batches: [batch(waiting())] }, o);
  const r = await ingest(s, { user: ME, source: 'github', batches: [batch([ev('b1', 'comment', 'ci[bot]', '2026-09-02T00:00:00Z')])] }, o);
  const id = s.items()[0].id;
  assert.equal(r.decisions[0].rule, 'bot_only');
  assert.equal(rank.time(s.item(id), T0).name, 'fading', 'the latest verdict is news');
  assert.deepEqual(expire(s, { user: ME, below: 0.01 }, { rank, now: T0 }), [], 'but ann is still waiting');
  // Once it has been closed, what came before no longer holds it.
  s.setState(id, 'done'); s.addAction({ item_id: id, action: 'done', by: 'web' }, '2026-09-11T00:00:00.000Z');
  s.setState(id, 'open');
  await ingest(s, { user: ME, source: 'github', batches: [batch([ev('b2', 'comment', 'ci[bot]', '2026-09-03T00:00:00Z')])] }, opts({ rank, settled: null, now: new Date('2026-09-12T00:00:00Z') }));
  assert.deepEqual(expire(s, { user: ME, below: 0.01 }, { rank, now: new Date('2026-09-20T00:00:00Z') }).map((i) => i.key), ['o/r#1']);
  s.close();
});

test('expire: a Done pressed while the poll that reopens it is in flight does not hide the ask that reopened it', async () => {
  const s = new Store();
  const rank = new Ranker({ shapes: { github: threadTime }, now: () => T0 });
  const o = opts({ rank, settled: null });
  await ingest(s, { user: ME, source: 'github', batches: [batch([ev('b0', 'comment', 'ci[bot]', '2026-09-01T00:00:00Z')])] }, o);
  const id = s.items()[0].id;
  // The poll read its clock at T0; the press lands a minute later, before
  // the poll's verdict is written — which is then stamped T0, the earlier.
  s.setState(id, 'done'); s.addAction({ item_id: id, action: 'done', by: 'web' }, '2026-09-10T00:01:00.000Z');
  await ingest(s, { user: ME, source: 'github', batches: [batch(waiting())] }, o);
  assert.equal(s.item(id).state, 'open', 'ann replied: it is back');
  await ingest(s, { user: ME, source: 'github', batches: [batch([ev('b1', 'comment', 'ci[bot]', '2026-09-02T00:00:00Z')])] }, opts({ rank, settled: null, now: new Date('2026-09-10T00:05:00Z') }));
  assert.equal(rank.time(s.item(id), T0).name, 'fading');
  assert.deepEqual(expire(s, { user: ME, below: 0.01 }, { rank, now: new Date('2026-09-20T00:00:00Z') }), [], 'the ask that reopened it still holds it');
  s.close();
});

test('expire: a review still requested of you keeps a thread that has only ever been news', async () => {
  const s = new Store();
  const rank = new Ranker({ shapes: { github: threadTime }, now: () => T0 });
  const o = opts({ rank, settled: null });
  const bot = (key, data) => batch([ev(`b${key}`, 'comment', 'ci[bot]', '2026-09-01T00:00:00Z')], { key, my_role: 'subscribed', data });
  await ingest(s, { user: ME, source: 'github', batches: [bot('o/r#1', { state: 'open' }), bot('o/r#2', { state: 'open' })] }, o);
  // A recheck learns the review is requested, with no new event to say so.
  await ingest(s, { user: ME, source: 'github', batches: [batch([], { key: 'o/r#1', my_role: 'subscribed', data: { state: 'open', awaiting_review: true } })] }, o);
  assert.equal(rank.time(s.itemByKey(ME, 'github', 'o/r#1'), T0).name, 'waiting');
  assert.deepEqual(expire(s, { user: ME, below: 0.01 }, { rank, now: T0 }).map((i) => i.key), ['o/r#2'], 'the bot-only thread nobody asked you about still goes');
  s.close();
});

/** A store with one waiting P0 on o/r#1 and a runner whose GitHub is `rt`. */
async function boot(rt, { groom = { recheckEveryMs: 15 * 60_000, expireBelow: 0.01 }, whoami = {}, identity = { github: ME } } = {}) {
  const store = new Store();
  const rank = new Ranker({ shapes: { github: github.time }, now: () => T0 });
  const logs = [];
  const api = fakeApi({ '/notifications': [], ...rt });
  let now = T0;
  const runner = new Runner(store, [github], { user: ME, identity, whoami, rules: { github: rules }, rank, groom, extras: { github: { api } }, now: () => now, log: (m) => logs.push(m) });
  await ingest(store, { user: ME, source: 'github', batches: [batch(waiting(), { data: { state: 'open', thread_id: '77', reason: 'comment' } })] }, opts({ rank }));
  return { store, runner, api, logs, tick: (min) => { now = new Date(now.getTime() + min * 60_000); } };
}

test('recheck through the runner: your own merge, which no notification carries, is found and the item closed', async () => {
  const rt = {
    '/repos/o/r/pulls/1': pull({ repo: 'o/r', number: 1, title: 'T, retitled', author: 'ann', created_at: '2026-08-30T00:00:00Z', state: 'closed', merged_at: '2026-09-01T05:00:00Z', closed_at: '2026-09-01T05:00:00Z' }),
    '/repos/o/r/issues/1/comments': [comment(90, ME, '2026-09-01T04:00:00Z', 'merging')],
    '/repos/o/r/pulls/1/comments': [], '/repos/o/r/pulls/1/reviews': [],
  };
  const { store, runner, api, logs, tick } = await boot(rt);
  const r = await runner.run('github');
  assert.equal(r.ok, true);
  assert.deepEqual(r.rechecked.settled, ['o/r#1']);
  const item = store.itemByKey(ME, 'github', 'o/r#1');
  assert.equal(item.state, 'done');
  assert.deepEqual([item.data.state, item.data.closed_at, item.data.thread_id, item.data.reason, item.title], ['merged', '2026-09-01T05:00:00Z', '77', 'comment', 'T, retitled'], 'refreshed, and what only the inbox knew is kept');
  assert.ok(item.checked_at);
  assert.ok(store.events(item.id).some((e) => e.key === 'github:comment:90'), 'what was said since is read under the inbox\'s own keys');
  assert.ok(logs.some((m) => /rechecked 1 of 1/.test(m)));
  // Not again inside the interval; and a closed item is never asked about.
  const calls = api.calls.length;
  tick(5); await runner.run('github');
  tick(20); await runner.run('github');
  assert.equal(api.calls.filter((u) => /pulls\/1$/.test(u)).length, 1);
  assert.ok(api.calls.length > calls, 'the inbox is still polled');
});

test('recheck: an unmoved thread costs one call; one that is gone is resolved; a failure is checked anyway', async () => {
  const rt = { '/repos/o/r/pulls/1': { ...pull({ repo: 'o/r', number: 1, title: 'T', author: 'ann', created_at: '2026-08-30T00:00:00Z' }), updated_at: '2026-09-01T02:00:00Z' } };
  const { store, runner, api, tick } = await boot(rt);
  await runner.run('github');
  assert.deepEqual(api.calls.filter((u) => /\/repos\//.test(u)).map((u) => new URL(u).pathname), ['/repos/o/r/pulls/1']);
  assert.equal(store.itemByKey(ME, 'github', 'o/r#1').state, 'open', 'still waiting on you, and still here');
  delete api.routes['/repos/o/r/pulls/1'];   // the repository was deleted: 404
  tick(16); const r = await runner.run('github');
  assert.deepEqual(r.rechecked.settled, ['o/r#1']);
  assert.equal(store.actionsFor(store.itemByKey(ME, 'github', 'o/r#1').id).at(-1).data.reason, 'it is no longer there');
  // A thread that errors is still marked checked, so it cannot head every sweep.
  const out = await github.recheck({ api: { rate: {}, get: async () => { throw Object.assign(new Error('boom'), { status: 500 }); } }, items: [{ key: 'o/r#9', kind: 'pull', data: {} }, { key: 'o/r@release:1', kind: 'release', data: {} }], me: ME });
  assert.deepEqual([out.batches.length, out.checked], [0, ['o/r#9', 'o/r@release:1']]);
  const low = await github.recheck({ api: { rate: { remaining: 100 } }, items: [{ key: 'o/r#9', kind: 'pull', data: {} }], me: ME });
  assert.deepEqual(low.checked, [], 'the allowance is the inbox\'s first');
});

test('recheck: a review still requested of you is carried onto the item, and a retitle is read once', async () => {
  const subject = (over) => ({ ...pull({ repo: 'o/r', number: 1, title: 'T', author: 'ann', created_at: '2026-08-30T00:00:00Z', requested_reviewers: [ME] }), updated_at: '2026-09-05T00:00:00Z', ...over });
  const rt = { '/repos/o/r/pulls/1': subject(), '/repos/o/r/issues/1/comments': [comment(91, ME, '2026-09-04T00:00:00Z', 'looking tomorrow')], '/repos/o/r/pulls/1/comments': [], '/repos/o/r/pulls/1/reviews': [] };
  const { store, runner, api, tick } = await boot(rt);
  await runner.run('github');
  let item = store.itemByKey(ME, 'github', 'o/r#1');
  assert.deepEqual([item.state, item.data.awaiting_review, item.data.read_through], ['open', true, '2026-09-05T00:00:00Z'], 'you spoke last, but the review is still owed');
  assert.equal(item.last_activity, '2026-09-04T00:00:00Z', 'a retitle is not activity');
  // The same retitled thread costs one call next time, not four.
  const before = api.calls.length;
  tick(16); await runner.run('github');
  assert.deepEqual(api.calls.slice(before).filter((u) => /\/repos\//.test(u)).map((u) => new URL(u).pathname), ['/repos/o/r/pulls/1']);
  // You review; GitHub takes you off the list; now the wait is theirs.
  api.routes['/repos/o/r/pulls/1'] = subject({ requested_reviewers: [], updated_at: '2026-09-06T00:00:00Z' });
  api.routes['/repos/o/r/pulls/1/reviews'] = [{ id: 5, user: { login: ME }, submitted_at: '2026-09-06T00:00:00Z', state: 'APPROVED', body: 'ok', html_url: 'u' }];
  tick(16); await runner.run('github');
  item = store.itemByKey(ME, 'github', 'o/r#1');
  assert.deepEqual([item.state, item.data.awaiting_review], ['done', undefined]);
});

test('which items are rechecked: the top of the list, then the longest unchecked, nothing checked inside the interval', async () => {
  const { store, runner } = await boot({}, { groom: { recheckEveryMs: 15 * 60_000, recheckTop: 1, recheckSweep: 1 } });
  const o = opts({ rank: runner.rank, settled: null });
  for (const n of [2, 3, 4]) await ingest(store, { user: ME, source: 'github', batches: [batch([ev(`b${n}`, 'comment', 'ci[bot]', '2026-09-09T00:00:00Z')], { key: `o/r#${n}`, my_role: 'subscribed', last_activity: '2026-09-09T00:00:00Z' })] }, o);
  const id = (n) => store.itemByKey(ME, 'github', `o/r#${n}`).id;
  store.setChecked(id(2), '2026-09-09T23:00:00Z'); store.setChecked(id(3), '2026-09-09T22:00:00Z'); store.setChecked(id(4), '2026-09-09T23:55:00Z');
  assert.deepEqual(runner.recheckable('github', T0).map((i) => i.key), ['o/r#1', 'o/r#3'], 'the P0, then the one checked longest ago');
  store.setChecked(id(1), T0.toISOString());
  assert.deepEqual(runner.recheckable('github', T0).map((i) => i.key).sort(), ['o/r#2', 'o/r#3'], '#1 was just checked and #4 five minutes ago');
});

test('an identity that did not resolve at boot is asked for before every poll, and each miss is a recorded failure', async () => {
  let up = false, asked = 0;
  const whoami = { github: async () => { asked++; if (!up) throw new Error('fetch failed'); return ME; } };
  const { store, runner, logs } = await boot({}, { whoami, identity: {} });
  let r = await runner.run('github');
  assert.equal(r.ok, false);
  assert.match(store.runs().github.error, /cannot resolve who you are: fetch failed/);
  up = true;
  r = await runner.run('github');
  assert.equal(r.ok, true);
  assert.equal(runner.identity.github, ME);
  assert.equal(store.runs().github.ok, true);
  await runner.run('github');
  assert.equal(asked, 2, 'once it has answered it is not asked again');
  assert.ok(logs.some((m) => /you are alice \(resolved after boot\)/.test(m)));
});

test('health: a source unread for the window is down — once per outage — and leaves the set when it is read again', () => {
  const at = (min) => new Date(T0.getTime() + min * 60_000);
  const iso = (min) => at(min).toISOString();
  const sources = [{ name: 'github', every: 60_000 }, { name: 'ledger', every: 60_000 }];
  const ok = (min) => ({ ok: true, at: iso(min), ok_at: iso(min), error: null });
  const ctx = (runs, now, startedAt = iso(-600)) => ({ runs, sources, downMs: 30 * 60_000, startedAt, now: at(now) });
  assert.deepEqual(down(ctx({ github: ok(0), ledger: ok(0) }, 1)), []);
  const failing = { github: { ok: false, at: iso(20), ok_at: iso(0), error: 'fetch failed' }, ledger: ok(20) };
  assert.deepEqual(down(ctx(failing, 21)), [], 'twenty minutes is a blip');
  const d = down(ctx({ ...failing, github: { ...failing.github, at: iso(40) } }, 41));
  assert.deepEqual(d, [{ name: 'github', since: iso(0), minutes: 41, error: 'fetch failed' }]);
  // After a restart the clock starts at the restart, not at the old outage.
  assert.deepEqual(down(ctx({ github: { ok: false, at: iso(41), ok_at: iso(-9000), error: 'x' } }, 50, iso(40))), []);
  // A source the runner has stopped calling altogether.
  assert.deepEqual(down(ctx({ github: ok(0), ledger: ok(60) }, 61)).map((x) => [x.name, x.error]), [['github', 'no read has been attempted']]);
  assert.deepEqual(down(ctx({}, 5, iso(0))), []);
});

test('health through the runner: the outage is a P0 that interrupts once, and recovery resolves it', async () => {
  const store = new Store();
  let runs = { github: { ok: false, at: '2026-09-10T00:40:00Z', ok_at: '2026-09-10T00:00:00Z', error: 'fetch failed' } };
  let now = new Date('2026-09-10T00:41:00Z');
  const sent = [];
  const deliver = { interrupts: (source, rule) => interrupts(INTERRUPTS, source, rule), async deliver(x) { sent.push(x); return { delivered: true, note: 'sent' }; } };
  const runner = new Runner(store, [health], { user: ME, rules: { health: healthRules }, deliver, rank: new Ranker({ shapes: { health: health.time } }), now: () => now,
    extras: { health: { runs: () => runs, sources: () => [{ name: 'github', every: 60_000 }], downMs: 30 * 60_000, startedAt: '2026-09-09T00:00:00Z' } } });
  let r = await runner.run('health');
  assert.deepEqual([r.decisions[0].rule, r.decisions[0].tier, r.decisions[0].delivered], ['source_down', 'P0', true]);
  assert.match(r.decisions[0].reason, /github has not been read for 41 min — fetch failed/);
  const item = store.itemByKey(ME, 'health', 'source:github');
  assert.deepEqual([item.kind, item.title, item.state], ['health', 'triage is not reading github', 'open']);
  now = new Date('2026-09-10T01:41:00Z'); runs = { github: { ...runs.github, at: '2026-09-10T01:40:00Z' } };
  r = await runner.run('health');
  assert.equal(r.decisions.length, 0); assert.equal(sent.length, 1, 'an hour later it is the same outage');
  runs = { github: { ok: true, at: '2026-09-10T01:42:00Z', ok_at: '2026-09-10T01:42:00Z', error: null } };
  now = new Date('2026-09-10T01:43:00Z');
  r = await runner.run('health');
  assert.deepEqual(r.reconciled.resolved, ['source:github']);
  assert.equal(store.item(item.id).state, 'done');
  store.close();
});
