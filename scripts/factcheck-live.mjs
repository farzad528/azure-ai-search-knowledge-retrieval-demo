// Fact-checks every curated preset Live against a deployment, using the same grading as the CI preset check.
// Usage: node scripts/factcheck-live.mjs [--base https://foundry-iq-demo-studio.azurewebsites.net] [--passes 2] [--out report.json]
//        [--only en|S07]
// Calls only the deployment's /api/demo/run (never Azure directly), paced under the 30 requests/min/IP Live limit with at most
// two requests in flight. A deployment's 429 is waited out; nothing else is retried.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { gradePreset, shippedPresets, WIN } from '../lib/preset-check.mjs';

const { values } = parseArgs({ options: { base: { type: 'string', default: 'https://foundry-iq-demo-studio.azurewebsites.net' },
  passes: { type: 'string', default: '2' }, out: { type: 'string' }, only: { type: 'string' } }, strict: true });
const base = new URL(values.base).origin;
const passes = Math.max(1, Math.min(5, Number(values.passes) || 2));
const notes = JSON.parse(readFileSync(new URL('../config/studio-notes.json', import.meta.url), 'utf8'));
const presets = shippedPresets().filter(preset => !values.only || preset.key.includes(values.only));
const gap = 2600;
let next = 0;
const slot = async () => { const now = Date.now(), at = Math.max(now, next); next = at + gap; if (at > now) await new Promise(resolve => setTimeout(resolve, at - now)); };
const images = new Map();
const image = async path => {
  if (!images.has(path)) images.set(path, Buffer.from(await (await fetch(base + path)).arrayBuffer()).toString('base64'));
  return images.get(path);
};

async function run({ key, industry, language, scenarioId, query, gold }) {
  const body = { ...(industry !== 'zava' ? { industry } : {}), scenarioId, query, topK: 10, mode: 'live', language };
  if (gold.image) body.imageInput = { mimeType: 'image/png', base64: await image(gold.image) };
  if (gold.boostSubtype) body.options = { boostSubtype: gold.boostSubtype };
  for (;;) {
    await slot();
    const response = await fetch(`${base}/api/demo/run`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
    const data = await response.json().catch(() => ({}));
    if (response.status === 429) { await new Promise(resolve => setTimeout(resolve, (Number(response.headers.get('retry-after')) || 20) * 1000 + 1000)); continue; }
    if (!response.ok) return { verdict: 'error', reason: `HTTP ${response.status}` };
    return gradePreset({ scenarioId, result: data, gold, highlights: notes.highlights?.[key] });
  }
}

const report = [];
const queue = presets.flatMap(preset => Array.from({ length: passes }, (_, pass) => ({ preset, pass })));
await Promise.all([0, 1].map(async () => {
  for (let item = queue.shift(); item; item = queue.shift()) {
    const grade = await run(item.preset).catch(error => ({ verdict: 'error', reason: error.message }));
    report.push({ key: item.preset.key, pass: item.pass + 1, verdict: grade.verdict, reason: grade.reason,
      beforeTop3: grade.before?.top3, afterTop3: grade.after?.top3 });
  }
}));
const byKey = Map.groupBy(report, row => row.key);
let regressions = 0;
for (const [key, rows] of byKey) {
  const answered = rows.filter(row => row.verdict !== 'error');
  const ok = answered.length && answered.every(row => row.verdict === WIN);
  if (!ok) regressions++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${key}\n      ${rows.map(row => `${row.verdict}: ${row.reason}`).join('\n      ')}`);
}
if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 1));
console.log(`${byKey.size - regressions} of ${byKey.size} presets win in every answered pass.`);
process.exitCode = regressions ? 1 : 0;
