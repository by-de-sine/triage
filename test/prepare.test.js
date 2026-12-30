// Plan §19: a command of yours looks at a pull request before you are told
// of it. The pipeline, the store and delivery are real; the command is a
// function here, and a real child process in the tests that are about one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.js';
import { ingest } from '../lib/pipeline.js';
import { SlackDelivery, parseQuiet } from '../deliver/slack.js';
import { Preparer, parseResult, runCommand } from '../lib/prepare.js';
import { prepareConfig, loadConfig } from '../lib/config.js';
import { discordMessage, genericMessage, slackMessage } from '../deliver/messages.js';
import { lists } from '../lib/lists.js';
import github from '../sources/github.js';
import rules from '../rules/thread.js';

const T0 = Date.parse('2026-12-29T18:00:00Z'), MIN = 60_000;
const NOTES = { action: 'merge', headline: 'Fixes the <port> overlap', why: 'CI is green.', checked: ['diff', 'CI'], notes: '# Notes', draft: 'Thanks!' };
const settle = () => new Promise((r) => setTimeout(r, 10));

/** One world: a webhook that records, a clock you move, and a command that
 *  answers when told to. */
function world({ mode = 'webhook', prepare = {}, slack = {} } = {}) {
  const store = new Store(), posts = [], calls = [];
  let t = T0, n = 0;
  const now = () => new Date(t);
  const run = (command, input, { signal }) => new Promise((resolve, reject) => { calls.push({ input, answer: (r = NOTES) => resolve(JSON.stringify(r)), fail: (m) => reject(new Error(m)) }); signal.addEventListener('abort', () => reject(new Error('stopped'))); });
  const make = () => new Preparer(store, { command: '/x', projects: ['Acme/Widgets'], pageUrl: 'https://t.example', projectOf: { github: github.project }, vouch: { github: github.vouch }, run, now, ...prepare });
  const preparer = make();
  const client = mode === 'webhook' ? { post: async (m) => { posts.push(m); return {}; } }
    : { chat: { postMessage: async (m) => { posts.push(m); return { channel: 'D1', ts: `${++n}.0` }; }, update: async (m) => { posts.push({ ...m, update: true }); return {}; } } };
  const deliver = new SlackDelivery(store, { mode, client, userId: 'U1', quiet: '', tz: 'UTC', now, prepare: preparer, ...slack });
  preparer.deliver = deliver;
  let ev = 0;
  const poll = (data = {}, events = null, over = {}) => ingest(store, { user: 'alice', source: 'github', batches: [{
    item: { key: 'acme/widgets#1', kind: 'pull', title: 'Move ports', url: 'https://github.com/acme/widgets/pull/1', repo: 'acme/widgets', my_role: 'subscribed', last_activity: now().toISOString(), data: { type: 'PullRequest', number: 1, state: 'open', author: 'bob', association: 'CONTRIBUTOR', head: 'aaa', ...data }, ...over },
    events: events || [{ key: 'opened:1', ts: now().toISOString(), kind: 'opened', actor: 'bob', body: 'the first line', url: null, data: {} }],
  }] }, { rules, me: 'alice', deliver, settled: github.settled, now: now() });
  const comment = (body = 'ping @alice') => [{ key: `c:${++ev}`, ts: now().toISOString(), kind: 'comment', actor: 'bob', body, url: null, data: {} }];
  return { store, posts, calls, preparer, deliver, poll, comment, make, tick: (ms) => { t += ms; } };
}

test('an eligible pull request waits, and its one message leads with what was found', async () => {
  const w = world();
  const out = await w.poll();
  assert.match(out.decisions[0].note, /held: being prepared, until 18:20/);
  await settle();
  assert.equal(w.posts.length, 0);
  assert.deepEqual(w.calls[0].input, { item: { key: 'acme/widgets#1', source: 'github', kind: 'pull', project: 'acme/widgets', number: 1, title: 'Move ports', url: 'https://github.com/acme/widgets/pull/1', author: 'bob', head: 'aaa' }, previous: null });
  w.tick(3 * MIN); w.calls[0].answer(); await settle();
  assert.equal(w.posts.length, 1);
  const [m] = w.posts;
  assert.match(m.text, /^Likely: merge — Fixes the &lt;port&gt; overlap — Move ports/);
  assert.match(m.blocks[1].text.text, /\*Likely: merge\* — Fixes the &lt;port&gt; overlap\nCI is green\./);
  assert.match(JSON.stringify(m.blocks), /Checked: diff · CI/);
  assert.match(JSON.stringify(m.blocks), /prepared\.html\?item=1\|Notes/);
  assert.doesNotMatch(JSON.stringify(m), /the first line/);
  assert.equal(w.store.decisionsFor(1)[0].delivered, true);
  assert.match(w.store.decisionsFor(1)[0].note, /after preparing/);
  // The tier, the rank and the state never see it.
  assert.equal(w.store.item(1).tier, 'P0');
  assert.equal(lists(w.store, { user: 'alice' }).groups[0].items[0].prepared.action, 'merge');
});

test('who and what is not prepared: a new author, a bot, a draft, another project, another rule — each is told at once', async () => {
  for (const [data, over] of [[{ association: 'FIRST_TIME_CONTRIBUTOR' }], [{ association: 'NONE' }], [{ association: undefined }], [{ author: 'dependabot[bot]' }], [{ draft: true }], [{}, { repo: 'acme/other' }]]) {
    const w = world();
    await w.poll(data, null, over); await settle();
    assert.equal(w.posts.length, 1, JSON.stringify([data, over]));
    assert.equal(w.calls.length, 0);
  }
  const w = world();
  await w.poll({}, w.comment()); await settle();
  assert.equal(w.posts.length, 1); assert.equal(w.calls.length, 0);
});

test('a pull request whose text names you is prepared all the same: the mention is the verdict, the request is still there', async () => {
  const w = world();
  const out = await w.poll({}, [{ key: 'opened:1', ts: new Date(T0).toISOString(), kind: 'opened', actor: 'bob', body: 'The follow-up @alice suggested.', url: null, data: {} }]);
  assert.equal(out.decisions[0].rule, 'direct_mention');
  assert.match(out.decisions[0].note, /held: being prepared/);
  await settle();
  w.calls[0].answer(); await settle();
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /^Likely: merge.*bob opened a pull request and mentioned you/);
});

test('past the wait the usual message goes, and the notes follow', async () => {
  const w = world();
  await w.poll(); await settle();
  w.tick(19 * MIN); await w.deliver.flush(); assert.equal(w.posts.length, 0);
  w.tick(2 * MIN); await w.deliver.flush();
  assert.equal(w.posts.length, 1);
  assert.match(JSON.stringify(w.posts[0]), /not ready in time/);
  w.tick(11 * MIN); w.calls[0].answer(); await settle();
  assert.equal(w.posts.length, 2);
  assert.match(w.posts[1].text, /^Likely: merge/);
});

test('a command that fails lets the message go at once, saying so; nothing is retried', async () => {
  const w = world();
  await w.poll(); await settle();
  w.calls[0].fail('exited 1: no login'); await settle();
  assert.equal(w.posts.length, 1);
  assert.match(JSON.stringify(w.posts[0]), /no notes: exited 1: no login/);
  await w.preparer.tick(); await settle();
  assert.equal(w.calls.length, 1); assert.equal(w.posts.length, 1);
});

test('something newer while it waits is one message, the newest, with the notes', async () => {
  const w = world();
  await w.poll(); await settle();
  w.tick(MIN);
  const out = await w.poll({}, w.comment());
  assert.match(out.decisions[0].note, /being prepared/);
  w.calls[0].answer(); await settle();
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /^Likely: merge.*mentioned you/);
});

test('acting on it first drops the message, before or after the run starts', async () => {
  const w = world();
  await w.poll(); await settle();
  w.store.setState(1, 'done'); await w.deliver.moved({ item: w.store.item(1) });
  w.calls[0].answer(); await settle();
  assert.equal(w.posts.length, 0);
});

test('the quiet window still holds a message whose notes are ready', async () => {
  const w = world({ slack: { quiet: '17:00-19:00' } });
  await w.poll(); await settle();
  w.calls[0].answer(); await settle();
  assert.equal(w.posts.length, 0);
  w.tick(61 * MIN); await w.deliver.flush();
  assert.match(w.posts[0].text, /^Likely: merge/);
});

test('new commits: another look once they stop, told only when the likely action changes, three runs in all', async () => {
  const w = world();
  await w.poll(); await settle(); w.calls[0].answer(); await settle();
  const push = async (head) => { w.tick(MIN); await w.poll({ head }, []); await w.preparer.tick(); await settle(); };
  await push('bbb'); w.tick(20 * MIN); await push('ccc');
  w.tick(20 * MIN); await w.preparer.tick(); await settle();
  assert.equal(w.calls.length, 1, 'the quiet spell started again');
  w.tick(11 * MIN); await w.preparer.tick(); await settle();
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[1].input.item.head, 'ccc');
  assert.deepEqual(w.calls[1].input.previous, { head: 'aaa', action: 'merge', headline: 'Fixes the <port> overlap' });
  w.calls[1].answer({ ...NOTES, headline: 'Still fine' }); await settle();
  assert.equal(w.posts.length, 1, 'the same action is not news');
  await push('ddd'); w.tick(31 * MIN); await w.preparer.tick(); await settle();
  w.calls[2].answer({ ...NOTES, action: 'ask a question' }); await settle();
  assert.equal(w.posts.length, 2);
  assert.match(w.posts[1].text, /^Now likely: ask a question/);
  await push('eee'); w.tick(31 * MIN); await w.preparer.tick(); await settle();
  assert.equal(w.calls.length, 3);
});

test('a finished item gets no further runs', async () => {
  const w = world();
  await w.poll(); await settle(); w.calls[0].answer(); await settle();
  w.tick(MIN); await w.poll({ head: 'bbb' }, []); await w.preparer.tick();
  w.store.setState(1, 'done');
  w.tick(31 * MIN); await w.preparer.tick(); await settle();
  assert.equal(w.calls.length, 1);
  assert.equal(w.store.preparations().at(-1).state, 'dropped');
});

test('one at a time, and no more than the day allows; the one past it is told at once', async () => {
  const w = world({ prepare: { perDay: 2 } });
  const pr = (n) => w.poll({ number: n }, [{ key: `opened:${n}`, ts: new Date(T0).toISOString(), kind: 'opened', actor: 'bob', body: '', url: null, data: {} }], { key: `acme/widgets#${n}`, title: `PR ${n}` });
  await pr(1); await pr(2); await pr(3); await settle();
  assert.equal(w.calls.length, 1);
  assert.equal(w.posts.length, 1); assert.match(w.posts[0].text, /^PR 3/);
  w.calls[0].answer(); await settle();
  assert.equal(w.calls.length, 2);
});

test('a restart in the middle runs it again, and gives up on the third', async () => {
  const w = world();
  await w.poll(); await settle();
  await w.preparer.stop();
  assert.equal(w.store.preparations()[0].state, 'running', 'cut off, not failed');
  for (const calls of [2, 3]) { const p = w.make(); p.start({ deliver: w.deliver }); await settle(); assert.equal(w.calls.length, calls); await p.stop(); }
  const p = w.make(); p.start({ deliver: w.deliver }); await settle(); await p.stop();
  assert.equal(w.calls.length, 3);
  assert.match(w.store.preparations()[0].error, /cut off by a restart/);
  await w.deliver.flush();
  assert.equal(w.posts.length, 1);
});

test('two flushes at once send a held message once', async () => {
  const w = world();
  await w.poll(); await settle();
  w.tick(21 * MIN);
  await Promise.all([w.deliver.flush(), w.deliver.flush()]);
  assert.equal(w.posts.length, 1);
});

test('notes that arrive while the late message is still being posted are not lost', async () => {
  const w = world();
  await w.poll(); await settle();
  let release; const post = w.deliver.client.post;
  w.deliver.client.post = async (m) => { await new Promise((r) => { release = r; }); return post(m); };
  w.tick(21 * MIN);
  const sending = w.deliver.flush(); await settle();
  w.calls[0].answer(); await settle();
  w.deliver.client.post = post; release(); await sending; await settle();
  assert.equal(w.posts.length, 1); assert.match(JSON.stringify(w.posts[0]), /not ready in time/);
  w.tick(11 * MIN); await w.deliver.flush();
  assert.equal(w.posts.length, 2); assert.match(w.posts[1].text, /^Likely: merge/);
});

test('a run queued before the project left the list, or before it became a draft, is dropped and the usual message goes', async () => {
  for (const change of [(w) => w.preparer.projects.clear(), (w) => w.poll({ draft: true }, [])]) {
    const w = world();
    w.preparer.stopped = true; await w.poll(); await settle();
    await change(w); w.preparer.stopped = false; w.preparer.pump(); await w.deliver.flush();
    assert.equal(w.calls.length, 0); assert.equal(w.store.preparations()[0].state, 'dropped');
    assert.equal(w.posts.length, 1); assert.match(w.posts[0].text, /^Move ports/);
  }
});

test('a due follow-up whose head has moved waits out the new commits, even when another run finishing starts the queue', async () => {
  const w = world();
  await w.poll(); await settle(); w.calls[0].answer(); await settle();
  w.tick(MIN); await w.poll({ head: 'bbb' }, []); await w.preparer.scan();
  w.tick(31 * MIN); await w.poll({ head: 'ccc' }, []); w.preparer.pump(); await settle();
  assert.equal(w.calls.length, 1);
  w.tick(31 * MIN); w.preparer.pump(); await settle();
  assert.equal(w.calls.at(-1).input.item.head, 'ccc');
});

test('a run repeated after a restart counts against the day', async () => {
  const w = world({ prepare: { perDay: 2 } });
  await w.poll(); await settle(); await w.preparer.stop();
  const p = w.make(); p.start({ deliver: w.deliver }); await settle();
  assert.equal(w.store.preparationsStarted(new Date(T0 - 1).toISOString()), 2);
  await p.stop();
});

test('the app: the notes are on the DM with its buttons, and stay when it is redrawn', async () => {
  const w = world({ mode: 'app' });
  await w.poll(); await settle(); w.calls[0].answer(); await settle();
  assert.equal(w.posts.length, 1);
  const el = w.posts[0].blocks.at(-1).elements;
  assert.deepEqual(el.slice(0, 2).map((e) => e.text.text), ['Notes', 'Open']);
  w.deliver.drawn.clear();
  await w.deliver.redraw(w.store.item(1));
  assert.match(w.posts[1].text, /^Likely: merge/);
});

test('nothing the command wrote is Slack markup, in the text or the blocks', () => {
  const evil = '<!channel> <@U9> <https://evil.example|x>';
  const m = slackMessage({ item: { id: 1, title: 'T', kind: 'pull', repo: 'o/r', url: 'https://x/1' }, decision: { reason: 'r' }, prepared: { state: 'done', action: evil, headline: evil, why: evil, checked: [evil] }, mention: '<@U1>' });
  assert.match(m.text, /^<@U1> /);
  assert.doesNotMatch(JSON.stringify(m), /<!channel|<@U9|<https:\/\/evil/);
});

test('the app: notes that arrive inside the coalesce window are drawn on the DM once, not on every flush', async () => {
  const w = world({ mode: 'app', prepare: { holdMs: 0 } });
  await w.poll(); await settle();
  assert.equal(w.posts.length, 1);
  w.tick(2 * MIN); w.calls[0].answer(); await settle();
  assert.equal(w.posts.length, 2); assert.equal(w.posts[1].update, true); assert.match(w.posts[1].text, /^Likely: merge/);
  assert.equal(w.store.heldDeliveries().length, 0);
  w.tick(MIN); await w.deliver.flush();
  assert.equal(w.posts.length, 2);
  assert.equal(w.store.lastSent(1).message_ts, '1.0');
});

test('a newer interrupt held while a message is on its way is still sent — a post, an update or a threaded reply', async () => {
  for (const [name, mode, gap, fn] of [['post', 'webhook', null, 'post'], ['update', 'app', 1, 'update'], ['reply', 'app', 11, 'postMessage']]) {
    const w = world({ mode, prepare: { projects: ['x/y'] } });
    if (gap) { await w.poll(); w.tick(gap * MIN); }
    const at = w.deliver.client.chat || w.deliver.client, real = at[fn];
    let release; at[fn] = async (m) => { await new Promise((r) => { release = r; }); return real(m); };
    const first = w.poll({}, gap ? w.comment('one @alice') : null); await settle();
    w.deliver.quiet = parseQuiet('17:00-19:00');
    // Not awaited: a redraw takes its turn behind the update in progress.
    const second = w.poll({}, w.comment('two @alice')); await settle();
    at[fn] = real; release(); await first;
    assert.match((await second).decisions[0].note, /held/, name);
    const n = w.posts.length;
    assert.equal(w.store.heldDeliveries().length, 1, name);
    w.tick(61 * MIN); await w.deliver.flush();
    assert.ok(w.posts.length > n, name); assert.equal(w.store.heldDeliveries().length, 0, name);
  }
});

test('a held message sent late opens the window the next one waits for', async () => {
  const w = world({ prepare: { projects: ['x/y'] } });
  const real = w.deliver.client.post; let release;
  w.deliver.client.post = async (m) => { await new Promise((r) => { release = r; }); return real(m); };
  const first = w.poll(); await settle();
  w.deliver.quiet = parseQuiet('17:00-18:05');
  await w.poll({}, w.comment('two @alice'));
  w.deliver.client.post = real; release(); await first;
  w.tick(11 * MIN); await w.deliver.flush(); assert.equal(w.posts.length, 2);
  w.tick(MIN);
  const out = await w.poll({}, w.comment('three @alice'));
  assert.match(out.decisions[0].note, /coalescing until 18:21/); assert.equal(w.posts.length, 2);
});

test('discord and generic carry it too', () => {
  const item = { id: 1, title: 'T', kind: 'pull', repo: 'o/r', url: 'https://x/1' }, prepared = { state: 'done', ...NOTES, url: 'https://t/p' };
  const d = discordMessage({ item, decision: { reason: 'r' }, event: { body: 'first' }, prepared });
  assert.match(d.content, /\*\*Likely: merge\*\* — Fixes/); assert.match(d.content, /\[Notes\]\(<https:\/\/t\/p>\)/); assert.doesNotMatch(d.content, /first/);
  assert.equal(genericMessage({ item, prepared }).prepared.action, 'merge');
  assert.equal('prepared' in genericMessage({ item }), false);
});

test('what a command prints is clipped, and refused without a headline', () => {
  const r = parseResult(JSON.stringify({ headline: 'x'.repeat(500), checked: ['a', 1, null], extra: 1 }));
  assert.equal(r.headline.length, 200); assert.deepEqual(r.checked, ['a']); assert.equal('extra' in r, false);
  for (const bad of ['nope', '[]', '{}', '{"headline":" "}']) assert.throws(() => parseResult(bad));
});

test('a real command: the request on stdin, none of the credentials, and stopped with what it started', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'triage-prepare-'));
  const script = (name, body) => { const f = path.join(dir, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };
  const env = { PATH: process.env.PATH, HOME: '/h', GITHUB_TOKEN: 'secret', TRIAGE_WEBHOOK_URL: 'secret' };
  try {
    const out = await runCommand(script('ok', 'cat; env'), { a: 1 }, { timeoutMs: 5_000, env });
    assert.match(out, /^\{"a":1\}/); assert.match(out, /HOME=\/h/); assert.doesNotMatch(out, /secret/);
    await assert.rejects(runCommand(script('bad', 'echo no login >&2; exit 3'), {}, { timeoutMs: 5_000, env }), /exited 3: no login/);
    await assert.rejects(runCommand(path.join(dir, 'absent'), {}, { timeoutMs: 5_000, env }), /could not start: ENOENT/);
    const t = Date.now();
    await assert.rejects(runCommand(script('slow', 'sleep 30 & wait'), {}, { timeoutMs: 100, env }), /longer than/);
    assert.ok(Date.now() - t < 5_000, 'the child it started held the pipe open');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('configuration: off unless named, and every half-answer is refused', () => {
  assert.equal(prepareConfig({}), null);
  const ok = { TRIAGE_PREPARE_COMMAND: '/bin/x', TRIAGE_PREPARE_PROJECTS: 'a/b, c/d' };
  assert.deepEqual(prepareConfig(ok), { command: '/bin/x', projects: ['a/b', 'c/d'], holdMs: 20 * MIN, timeoutMs: 45 * MIN, perDay: 10, pageUrl: null });
  for (const bad of [{ TRIAGE_PREPARE_COMMAND: '/bin/x' }, { TRIAGE_PREPARE_PROJECTS: 'a/b' }, { ...ok, TRIAGE_PREPARE_COMMAND: 'x --y' }, { ...ok, TRIAGE_PREPARE_PROJECTS: 'nope' }, { ...ok, TRIAGE_PREPARE_HOLD_MIN: 'soon' }, { ...ok, TRIAGE_PREPARE_PER_DAY: '0' }, { ...ok, TRIAGE_PREPARE_TIMEOUT_MIN: '36000' }, { ...ok, TRIAGE_URL: 'ftp://x' }, { ...ok, TRIAGE_URL: 'https://x/#home' }, { ...ok, TRIAGE_URL: 'https://x/?a=1' }]) assert.throws(() => prepareConfig(bad), /TRIAGE_/);
  assert.equal(loadConfig({ ...ok, TRIAGE_DEMO: '1' }).prepare, null);
});
