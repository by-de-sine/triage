// A canned task page for the board (plan §18): nerve's `/api/state` document
// in miniature, served through the real client so the mapping in
// lib/nerve-api.js is what the demo and the tests exercise. The projects are
// the fakes' own — `widgets` and `site` meet `acme/widgets` and `acme/site`
// from test/fake-github.js by name, with nothing configured. Every title
// says (fake).
import { NerveApi } from '../lib/nerve-api.js';

const ago = (t, h) => new Date(t - h * 3_600_000).toISOString();

/** One of each thing the board's words separate: an effort an agent is
 *  working in, one in review, one with work only this box has, one merged
 *  and waiting to be put away, one on the shelf — and a session in a
 *  project's main checkout. */
export function nerveState({ now = () => new Date() } = {}) {
  const t = now().getTime();
  const task = (project, slug, lifecycle, attention, more = {}) => ({ project, slug, branch: slug, lifecycle, attention, last_commit: ago(t, 30), stack: null, pr: null, handoff: null, agents: [], shelved: null, ...more });
  return {
    generated: new Date(t).toISOString(),
    projects: [
      { name: 'widgets', tasks: [
        task('widgets', 'stream-502', 'review', [], { last_commit: ago(t, 3), pr: { number: 41, state: 'open', draft: false, url: 'https://github.com/acme/widgets/pull/41', title: '(fake) Stream the 502 path too' }, handoff: { state: 'review', next: '(fake) merge #41 once the 502 path streams too', updated: ago(t, 3).slice(0, 10) }, stack: { up: true, url: 'http://widgets-stream-502.example.test' } }),
        task('widgets', 'export-limit', 'active', [], { last_commit: ago(t, 1), agents: [{ status: 'working', title: '(fake) Page the export past 10k rows', model: 'fake', updated: ago(t, 0.1) }] }),
        task('widgets', 'old-idea', 'merged', ['shelved'], { shelved: { at: ago(t, 400) } }),
      ] },
      { name: 'site', tasks: [
        task('site', 'pricing-copy', 'active', ['unpushed', 'quiet'], { last_commit: ago(t, 24 * 19), handoff: { state: 'active', next: '(fake) push the branch and open the pull request', updated: ago(t, 24 * 19).slice(0, 10) } }),
        task('site', 'footer-links', 'merged', ['reclaim'], { last_commit: ago(t, 24 * 6) }),
      ] },
      { name: 'platform', tasks: [] },
    ],
    agents: [{ status: 'idle', title: '(fake) Platform chores', model: 'fake', updated: ago(t, 5), where: { project: 'platform', slug: null } }],
  };
}

/** The real client over a fetch that answers with the canned document. */
export function demoNerve({ now = () => new Date(), state = null } = {}) {
  const fetch = async () => ({ ok: true, status: 200, json: async () => state || nerveState({ now }) });
  return new NerveApi({ url: 'http://nerve.example.test', fetch, cacheMs: 0 });
}
