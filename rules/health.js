// Rules for triage's own health (sources/health.js). One observation: a
// source went down. It is a P0 with the strongest claim there is, because
// everything else in the list is only as true as the read behind it.
export const rules = [
  {
    name: 'source_down', tier: 'P0', claim: 1,
    match(item, fresh) {
      const hit = fresh.find((e) => e.kind === 'down');
      if (!hit) return null;
      const d = hit.data || {};
      return `${d.source || 'a source'} has not been read for ${d.minutes ?? '?'} min${d.error ? ` — ${d.error}` : ''}`;
    },
  },
  { name: 'health_note', tier: 'P3', claim: 0.05, fallback: true, match: () => 'triage health, nothing new' },
];

export default rules;
