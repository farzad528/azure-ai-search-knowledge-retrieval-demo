import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { answerReviewFor, reviewedEvidenceNote } from '../lib/evidence-note.mjs';
import { gradePreset, matchesId, shippedPresets, WIN, TIE, LOSS } from '../lib/preset-check.mjs';

const load = name => JSON.parse(readFileSync(new URL(`../config/studio-${name}.json`, import.meta.url), 'utf8'));
const recorded = load('recorded'), notes = load('notes'), answers = load('answers');
const zava = load('presets').presets;

test('every shipped preset has a reviewed expected answer and a recorded AFTER win on its deciding evidence', () => {
  const failures = [];
  const presets = shippedPresets();
  assert.ok(presets.length > 350, `${presets.length} shipped presets`);
  for (const { key, scenarioId, gold } of presets) {
    const entry = recorded.entries[key];
    if (!entry) { failures.push(`${key}: no recording`); continue; }
    const result = { ...entry.result, mode: 'sample' };
    const note = reviewedEvidenceNote(result, { topK: 10 }, entry, notes.entries[key], notes.imageDigests,
      entry.recordedAt || recorded.recordedAt, notes.highlights?.[key], answerReviewFor(answers, key));
    if (!note?.label) failures.push(`${key}: no reviewed note`);
    else if (!note.expected) failures.push(`${key}: no reviewed expected answer`);
    const grade = gradePreset({ scenarioId, result: entry.result, gold, highlights: notes.highlights?.[key] });
    if (grade.verdict !== WIN) failures.push(`${key}: ${grade.verdict} (${grade.reason})`);
  }
  assert.deepEqual(failures, []);
});

test('the preset check fails a shipped preset whose AFTER loses its deciding evidence, not free text', () => {
  const key = 'en|S07|The rechargeable brick on my drill died in week seven. Can I get my money back?';
  const gold = zava.en.S07.find(preset => key.endsWith(preset.query));
  const entry = recorded.entries[key];
  assert.equal(gradePreset({ scenarioId: 'S07', result: entry.result, gold }).verdict, WIN);
  // Push every deciding document out of AFTER's top 3: the recorded win regresses to a tie or worse.
  const regressed = structuredClone(entry.result);
  const deciding = hit => gold.relevant.some(id => matchesId(id, hit.sourceId));
  regressed.enhanced.hits = [...regressed.enhanced.hits.filter(hit => !deciding(hit)), ...regressed.enhanced.hits.filter(deciding)];
  assert.notEqual(gradePreset({ scenarioId: 'S07', result: regressed, gold }).verdict, WIN);
  // Free-text questions have no gold evidence and are never graded.
  assert.ok(!shippedPresets().some(preset => preset.key.endsWith('|a free-text question nobody curated')));
});

test('preset grading: wildcard IDs, excluded results only when they outrank the answer, theme shares', () => {
  const hits = ids => ({ status: 'success', hits: ids.map(id => ({ id, sourceId: id.replace(/-c\d+$/, '') })) });
  const result = (before, after, extra = {}) => ({ baseline: hits(before), enhanced: { ...hits(after), ...extra } });
  assert.ok(matchesId('HC-SPL-TOFACITINIB-*', 'HC-SPL-TOFACITINIB-0FD4F3CC-V11'));
  assert.ok(!matchesId('HC-SPL-TOFACITINIB-*', 'HC-SPL-BARICITINIB-866E9F35-V32'));
  const gold = { relevant: ['A'], forbidden: ['X'] };
  assert.equal(gradePreset({ scenarioId: 'S01', result: result([], ['A', 'X']), gold }).verdict, WIN, 'a later wrong product does not cancel #1');
  assert.equal(gradePreset({ scenarioId: 'S01', result: result(['X', 'A'], ['A', 'X']), gold }).verdict, WIN, 'BEFORE puts the wrong product first');
  assert.equal(gradePreset({ scenarioId: 'S04', result: result(['B', 'A'], ['A', 'B']), gold }).verdict, TIE, 'one rank is not a clear win');
  assert.equal(gradePreset({ scenarioId: 'S04', result: result(['A'], ['B', 'C', 'D', 'A']), gold }).verdict, LOSS);
  const themes = { themesOnly: true, topics: { hierarchy: [{ title: 'Recalls', proportion: 0.4, children: [{ title: 'Toys', proportion: 0.2 }] }] } };
  assert.equal(gradePreset({ scenarioId: 'S09', result: result(['A'], [], themes), gold: { relevant: [] } }).verdict, WIN);
  assert.equal(gradePreset({ scenarioId: 'S03', result: { baseline: { status: 'error' }, enhanced: hits(['A']) }, gold }).verdict, 'error');
});
