// The notes a command prepared for one item (plan §19). Everything here is
// written with textContent: it is a program's text about a stranger's pull
// request, and no part of it is markup.
const $ = (id) => document.getElementById(id);
const show = (id, text) => { $(id).textContent = text || ''; $(id).hidden = !text; };
const status = (text) => show('status', text);

try {
  const id = new URLSearchParams(location.search).get('item');
  if (!/^\d+$/.test(id || '')) throw new Error('This link names no item.');
  const r = await fetch(`/api/items/${id}`);
  const body = await r.json();
  if (!r.ok) throw new Error(body.error || r.statusText);
  const { item, preparations } = body;
  const done = preparations.findLast((p) => p.state === 'done');
  const last = preparations.at(-1);
  const title = document.createElement(item.url ? 'a' : 'span');
  title.textContent = item.title;
  if (item.url && /^https?:/i.test(item.url)) { title.href = item.url; title.target = '_blank'; title.rel = 'noopener'; }
  $('title').replaceChildren(title);
  document.title = `${item.title} · triage`;
  const stale = done?.head && item.data?.head && done.head !== item.data.head;
  show('about', [item.key, item.data?.author && `by ${item.data.author}`, done && `prepared ${new Date(done.finished).toLocaleString()}`, done?.head && `at ${done.head.slice(0, 8)}`, stale && 'newer commits have arrived since'].filter(Boolean).join(' · '));
  if (done) {
    const n = done.result;
    show('lead', [n.action && `Likely: ${n.action}`, n.headline].filter(Boolean).join(' — '));
    show('why', n.why);
    $('checked').replaceChildren(...n.checked.map((c) => { const li = document.createElement('li'); li.textContent = c; return li; }));
    $('checked').hidden = !n.checked.length;
    show('draft', n.draft); $('draft-section').hidden = !n.draft;
    show('notes', n.notes); $('notes-section').hidden = !n.notes;
    $('copy').onclick = async () => {
      try { await navigator.clipboard.writeText(n.draft); status('Copied.'); } catch { status('Could not copy — select the text instead.'); }
    };
  }
  const now = { queued: 'Another look is queued.', running: 'Being looked at now.', failed: `The last run failed: ${last?.error}`, dropped: null, done: null };
  status(last ? now[last.state] : 'Nothing has been prepared for this item.');
} catch (e) { status(e.message); }
