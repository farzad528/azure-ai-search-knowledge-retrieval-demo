import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crc32, inflateSync } from 'node:zlib';
import { INDUSTRY_KINDS, isImageScope } from '../lib/industry.mjs';

const MAX_PNG_BYTES = 200 * 1024;
const MAX_PIXELS = 4_000_000;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const DIGEST = /^[a-f0-9]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new Error(`STUDIO_PRIVATE_INDUSTRY_OVERLAY: ${message}`); };

export function readIndustryOverlay(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { fail('could not read the overlay JSON file.'); }
}

// Validate the chunk stream and bounded, non-interlaced scanlines rather than trusting the magic bytes.
function validPng(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let stride, height, color, depth, palette = false, dataEnded = false, ended = false;
  const data = [];
  for (let offset = 8; offset < bytes.length;) {
    if (offset + 12 > bytes.length) return false;
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const chunk = bytes.subarray(offset + 8, end);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || (offset === 8) !== (type === 'IHDR')) return false;
    if (data.length && type !== 'IDAT') dataEnded = true;
    if (type === 'IHDR') {
      if (length !== 13) return false;
      const width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      depth = chunk[8];
      color = chunk[9];
      const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
      const depths = color === 0 ? [1, 2, 4, 8, 16] : color === 3 ? [1, 2, 4, 8] : [8, 16];
      if (!width || !height || width * height > MAX_PIXELS || !channels || !depths.includes(depth)
        || chunk[10] || chunk[11] || chunk[12]) return false;
      stride = 1 + Math.ceil(width * channels * depth / 8);
    } else if (type === 'PLTE') {
      if (palette || data.length || !length || length % 3 || length > (color === 3 ? 3 * 2 ** depth : 768) || [0, 4].includes(color)) return false;
      palette = true;
    } else if (type === 'IDAT') {
      if (dataEnded || (color === 3 && !palette)) return false;
      data.push(chunk);
    } else if (type === 'IEND') {
      ended = length === 0 && end + 4 === bytes.length;
      break;
    } else if (/^[A-Z]/.test(type) || ['acTL', 'fcTL', 'fdAT'].includes(type)) return false;
    offset = end + 4;
  }
  if (!ended || !data.length) return false;
  try {
    const compressed = Buffer.concat(data);
    const { buffer, engine } = inflateSync(compressed, { maxOutputLength: stride * height, info: true });
    if (buffer.length !== stride * height || engine.bytesWritten !== compressed.length) return false;
    for (let offset = 0; offset < buffer.length; offset += stride) if (buffer[offset] > 4) return false;
    return true;
  } catch { return false; }
}

/** Merge reviewed build inputs without modifying the committed files or replacing existing data. */
export function mergeIndustryOverlay({ catalog, recorded, notes, graph }, overlay, enabled) {
  if (overlay === undefined) return { catalog, recorded, notes, graph, overlayIds: [], figures: {} };
  if (overlay?.version !== 1 || !Array.isArray(overlay.industries) || !overlay.industries.length
    || !['recordings', 'notes', 'graph', 'figures'].every(key => overlay[key] === undefined || record(overlay[key]))
    || Object.keys(overlay).some(key => !['version', 'industries', 'recordings', 'notes', 'graph', 'figures'].includes(key))) fail('unsupported format.');
  const ids = new Set(['zava', ...catalog.industries.map(item => item.id)]);
  const overlayIds = new Set();
  const presets = new Map();
  for (const item of overlay.industries) {
    if (!record(item) || typeof item.id !== 'string' || !/^[a-z]{2,32}$/.test(item.id)) fail('invalid industry ID.');
    if (ids.has(item.id)) fail('industry ID collision.');
    if (!enabled.includes(item.id)) fail('every overlay industry must be listed in STUDIO_INDUSTRIES.');
    if (!Array.isArray(item.scenarios) || !item.scenarios.length || !item.scenarios.every(id => Object.hasOwn(INDUSTRY_KINDS, id))
      || new Set(item.scenarios).size !== item.scenarios.length || !Array.isArray(item.boostSubtypes) || !Array.isArray(item.sources)
      || !record(item.presets) || !Array.isArray(item.sourceHosts)) fail('invalid industry catalog entry.');
    ids.add(item.id);
    overlayIds.add(item.id);
    for (const [scenario, examples] of Object.entries(item.presets || {})) {
      if (!Array.isArray(examples)) fail('invalid presets.');
      for (const example of examples) {
        if (typeof example?.query !== 'string') fail('invalid preset question.');
        const key = `${item.id}|en|${scenario}|${example.query}`;
        if (presets.has(key)) fail('duplicate preset question.');
        presets.set(key, { industry: item.id, scenarioId: scenario, query: example.query });
      }
    }
  }
  const merge = (base, added, allowed) => {
    for (const key of Object.keys(added || {})) {
      if (Object.hasOwn(base || {}, key)) fail('overlay key collision.');
      if (!allowed(key)) fail('overlay key does not belong to a reviewed overlay industry or preset.');
    }
    return { ...base, ...added };
  };
  const figures = {};
  for (const [id, assets] of Object.entries(overlay.figures || {})) {
    const item = overlay.industries.find(item => item.id === id);
    const scope = item?.defaults?.S11?.scope;
    if (!item?.scenarios?.includes('S11') || !isImageScope(scope) || scope === "variant eq 'primary'" || !record(assets)) {
      fail('figures require an overlay S11 with a dedicated non-primary variant.');
    }
    for (const [digest, base64] of Object.entries(assets)) {
      if (typeof base64 !== 'string' || base64.length > 4 * Math.ceil(MAX_PNG_BYTES / 3)) fail('figure exceeds 200 KiB or is not base64 text.');
      if (!DIGEST.test(digest) || !BASE64.test(base64)) fail('invalid figure hash or encoding.');
      const bytes = Buffer.from(base64, 'base64');
      if (bytes.length > MAX_PNG_BYTES) fail('figure exceeds 200 KiB.');
      if (bytes.toString('base64') !== base64 || createHash('sha256').update(bytes).digest('hex') !== digest || !validPng(bytes)) {
        fail('invalid PNG or figure hash mismatch.');
      }
    }
    figures[id] = assets;
  }
  const entries = merge(recorded.entries, overlay.recordings, key => presets.has(key));
  for (const [key, entry] of Object.entries(overlay.recordings || {})) {
    const { industry, scenarioId, query } = presets.get(key);
    if (entry?.industry !== industry || entry.scenarioId !== scenarioId || entry.language !== 'en' || entry.query !== query
      || entry.topK !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(entry.recordedAt || '')) fail('recording must match its preset and provide a capture date and topK of 10.');
    for (const arm of [entry.result?.baseline, entry.result?.enhanced]) for (const hit of arm?.hits || []) {
      const asset = hit.figureAsset ?? hit.document?.figureAsset;
      if (asset !== undefined && (scenarioId !== 'S11' || typeof asset !== 'string' || !Object.hasOwn(figures[industry] || {}, asset))) fail('recording references an unallowlisted figure.');
    }
  }
  if (Object.keys(overlay.notes || {}).some(key => !['entries', 'highlights'].includes(key))
    || !['entries', 'highlights'].every(key => overlay.notes?.[key] === undefined || record(overlay.notes[key]))) fail('invalid notes format.');
  return {
    catalog: { ...catalog, industries: [...catalog.industries, ...overlay.industries] },
    recorded: { ...recorded, entries },
    notes: { ...notes, entries: merge(notes.entries, overlay.notes?.entries, key => presets.has(key)),
      highlights: merge(notes.highlights, overlay.notes?.highlights, key => presets.has(key)) },
    graph: { ...graph, industries: merge(graph.industries, overlay.graph, key => overlayIds.has(key)) },
    overlayIds: [...overlayIds], figures,
  };
}
