import { readFileSync } from 'node:fs';
import { imageOnlyQuery } from '../config/studio-languages.mjs';

/**
 * Grades one curated preset's comparison against its reviewed deciding evidence: which arm puts that evidence in its
 * top 3. Used by the CI regression check on committed recordings and by scripts/factcheck-live.mjs against a deployment.
 *
 * - ranking: the preset's relevant documents or passages (relevantGroups count once per group); forbidden ones count
 *   against an arm. AFTER wins with more deciding evidence in its top 3, or the same amount at least two ranks higher.
 * - graph (S08): the deciding sources cited by AFTER's graph rows vs BEFORE's top 3.
 * - topics (S09): theme shares from the topic graph (corpus themes) or topic coverage of the results (facet coverage).
 * - row (S10): both arms search the same document; AFTER wins when its top 3 holds the reviewed row-level text and
 *   BEFORE's does not.
 */
export const WIN = 'AFTER win', TIE = 'tie', LOSS = 'BEFORE better', FAILED = 'error';

// Fashion is not in the production STUDIO_INDUSTRIES (docs/OPERATIONS.md); every other industry ships.
const UNSHIPPED_INDUSTRIES = new Set(['fashion']);

/** Every curated preset the deployed catalog offers: its recording key, scenario and gold evidence. */
export function shippedPresets() {
  const load = name => JSON.parse(readFileSync(new URL(`../config/studio-${name}.json`, import.meta.url), 'utf8'));
  const list = [];
  for (const [language, scenarios] of Object.entries(load('presets').presets)) {
    for (const [scenarioId, presets] of Object.entries(scenarios)) for (const gold of presets) {
      const query = gold.query || (gold.image ? imageOnlyQuery(language) : '');
      list.push({ key: `${language}|${scenarioId}|${query.trim()}`, industry: 'zava', language, scenarioId, query, gold });
    }
  }
  for (const industry of load('industries').industries) if (!UNSHIPPED_INDUSTRIES.has(industry.id)) {
    for (const [scenarioId, presets] of Object.entries(industry.presets || {})) for (const gold of presets) {
      list.push({ key: `${industry.id}|en|${scenarioId}|${gold.query.trim()}`, industry: industry.id, language: 'en', scenarioId, query: gold.query, gold });
    }
  }
  return list;
}

export function criterionFor(scenarioId, gold = {}) {
  if (gold.criterion) return gold.criterion;
  return { S08: 'graph', S09: 'topics', S10: 'row' }[scenarioId] || 'ranking';
}

const label = hit => `${hit.id}${hit.title ? ` (${String(hit.title).slice(0, 60)})` : ''}`;
// Gold IDs ending in * match any document or passage ID with that prefix (for example every version of a drug label).
export const matchesId = (pattern, id) => typeof id === 'string' && (pattern.endsWith('*') ? id.startsWith(pattern.slice(0, -1)) : id === pattern);

function armRanks(arm, gold) {
  const hits = arm?.hits || [];
  const relevant = gold.relevant || [];
  const groups = gold.relevantGroups || relevant.map(id => [id]);
  const rankOf = id => { const index = hits.findIndex(hit => matchesId(id, hit.id) || matchesId(id, hit.sourceId)); return index < 0 ? Infinity : index + 1; };
  const best = groups.map(group => Math.min(...group.map(rankOf)));
  const first = Math.min(Infinity, ...best);
  // Excluded evidence (the wrong product that shares an identifier) counts against an arm only when it outranks the
  // arm's first deciding result.
  return { top3: hits.slice(0, 3).map(label), count: hits.length, covered: best.filter(rank => rank <= 3).length,
    forbidden: (gold.forbidden || []).filter(id => rankOf(id) <= 3 && rankOf(id) < first).length, best: first, groups: groups.length };
}

const compare = (after, before, afterBest = Infinity, beforeBest = Infinity) =>
  after > before || (after === before && after > 0 && afterBest + 2 <= beforeBest) ? WIN
    : before > after || (after === before && before > 0 && beforeBest + 2 <= afterBest) ? LOSS : TIE;

export function gradePreset({ scenarioId, result, gold = {}, highlights }) {
  const criterion = criterionFor(scenarioId, gold);
  const ok = arm => arm?.status === 'success';
  if (!ok(result?.enhanced)) return { criterion, verdict: FAILED, reason: `AFTER ${result?.enhanced?.status || 'missing'}` };
  if (!ok(result?.baseline)) return { criterion, verdict: FAILED, reason: `BEFORE ${result?.baseline?.status || 'missing'}` };
  const before = armRanks(result.baseline, gold), after = armRanks(result.enhanced, gold);
  const base = { criterion, before, after };
  if (criterion === 'graph') {
    const rows = (result.enhanced.graph?.statements || []).flatMap(statement => statement.rows || []);
    const cited = [...new Set(rows.flatMap(row => row.sources || []))];
    const values = [...new Set(rows.flatMap(row => Object.values(row.values || {})))];
    const relevant = gold.relevant || [];
    const covered = relevant.filter(id => cited.some(source => matchesId(id, source))).length;
    const forbidden = (gold.forbidden || []).filter(id => cited.some(source => matchesId(id, source)) || values.some(value => matchesId(id, value))).length;
    const score = rows.length ? covered - forbidden : -1;
    return { ...base, verdict: compare(score, before.covered - before.forbidden), graph: { rows: rows.length, covered, forbidden },
      reason: `AFTER graph: ${rows.length} rows citing ${covered} of ${relevant.length} deciding sources${forbidden ? `, ${forbidden} excluded` : ''}; BEFORE top 3: ${before.covered} of ${relevant.length}` };
  }
  if (criterion === 'topics') {
    // Theme presets ask for the collection's themes and their shares: AFTER answers from the topic graph alone.
    if (gold.topicKind === 'corpus-themes' || (!gold.topicKind && result.enhanced.themesOnly)) {
      const all = items => items.flatMap(topic => [topic, ...all(topic.children || [])]);
      const shares = all(result.enhanced.topics?.hierarchy || []).filter(topic => Number.isFinite(topic.proportion)).length;
      return { ...base, verdict: shares >= 2 ? WIN : TIE, reason: `AFTER topic graph: ${shares} themes with their share of indexed passages; BEFORE has no theme shares` };
    }
    const covered = side => result[side].topicCoverage?.covered?.length ?? 0;
    const total = result.enhanced.topicCoverage?.total ?? result.baseline.topicCoverage?.total ?? 0;
    return { ...base, verdict: compare(covered('enhanced'), covered('baseline')),
      reason: `topics covered by the results: AFTER ${covered('enhanced')} of ${total}, BEFORE ${covered('baseline')} of ${total}` };
  }
  if (criterion === 'row') {
    const items = highlights?.enhanced || [];
    const holds = arm => items.filter(item => (arm.hits || []).slice(0, 3)
      .some(hit => typeof hit.snippet === 'string' && item.spans.every(span => hit.snippet.includes(span)))).length;
    const a = holds(result.enhanced), b = holds(result.baseline);
    return { ...base, verdict: items.length ? compare(a, b) : TIE,
      reason: `reviewed row-level text in the top 3: AFTER ${a} of ${items.length}, BEFORE ${b} of ${items.length}` };
  }
  const rank = value => Number.isFinite(value) ? `#${value}` : 'not retrieved';
  return { ...base, verdict: compare(after.covered - after.forbidden, before.covered - before.forbidden, after.best, before.best),
    reason: `deciding evidence in the top 3: AFTER ${after.covered} of ${after.groups} (first at ${rank(after.best)})${after.forbidden ? `, ${after.forbidden} excluded` : ''}; `
      + `BEFORE ${before.covered} of ${before.groups} (first at ${rank(before.best)})${before.forbidden ? `, ${before.forbidden} excluded` : ''}` };
}
