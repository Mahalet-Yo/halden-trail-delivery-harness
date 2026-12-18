// Real response shapes, remembered across runs.
// Every successful world call records a trimmed sample of what the tool returned (data/shapes.json).
// Discovery adds these to its probes for any read tool the practice copy could not show, so the
// builder and the examiner see the real shape of the data instead of guessing it.
// Larkspur run 1: the practice copy was empty, the examiner invented flat records, the app read
// order.delivered_at off {order: {...}}, and 39 of 42 graded tickets got the wrong outcome.
import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './store.js';

const FILE = () => path.join(DATA, 'shapes.json');
const SKIP = /^(view|ask_person|mark_build_complete|report_change_live|practice_.*)$/;
const MAX_OUT = 2400; // under the probe limit, so the sample is always whole, parseable JSON
let cache = null;

function load() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch { cache = {}; }
  return cache;
}

const filled = (v) => v != null && v !== '' && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);

// A sample worth keeping: has some content, and is not an error or a not-found.
export function useful(out) {
  if (typeof out === 'string') { try { out = JSON.parse(out); } catch { return out.trim().length > 0 && !/not.?found|no such|error/i.test(out); } }
  if (out == null) return false;
  if (Array.isArray(out)) return out.length > 0;
  if (typeof out !== 'object') return true;
  if ('error' in out && Object.keys(out).length <= 4) return false;
  return Object.values(out).some(filled);
}

// Keep the shape, not the bulk: two items per list, short strings, as deep as fits in MAX_OUT.
function fit(out) {
  for (let d = 5; d >= 1; d--) {
    const s = JSON.stringify(trimTo(out, d));
    if (s.length <= MAX_OUT) return JSON.parse(s);
  }
  return null;
}
function trimTo(v, maxDepth, depth = 0) {
  if (Array.isArray(v)) return depth >= maxDepth ? [] : v.slice(0, 2).map((x) => trimTo(x, maxDepth, depth + 1));
  if (v && typeof v === 'object') {
    if (depth >= maxDepth) return {};
    const o = {};
    for (const [k, x] of Object.entries(v).slice(0, 30)) o[k] = trimTo(x, maxDepth, depth + 1);
    return o;
  }
  return typeof v === 'string' && v.length > 80 ? v.slice(0, 80) + '…' : v;
}

export function recordShape(label, tool, args, out) {
  try {
    if (SKIP.test(tool) || !useful(out)) return;
    const sample = fit(out);
    if (!sample) return;
    const s = load();
    const size = JSON.stringify(sample).length;
    // Newest wins, unless it is much thinner than what we have (a sparse record of the same tool).
    if (s[tool] && size < s[tool].size * 0.5) return;
    const keep = {};
    for (const [k, v] of Object.entries(args || {})) if (k !== 'idempotency_key') keep[k] = v;
    s[tool] = { at: new Date().toISOString(), from: String(label || '').split(':')[0], args: keep, size, out: sample };
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(FILE(), JSON.stringify(s, null, 1));
  } catch { /* shapes are a help, never a reason to fail a call */ }
}

// Probes for the given tools, from recorded samples, for every tool without a useful probe already.
export function observedProbes(toolNames, have = []) {
  const s = load();
  const ok = new Set(have.filter((p) => useful(p.out)).map((p) => p.tool));
  return toolNames.filter((t) => !ok.has(t) && s[t]).map((t) => ({
    tool: t, args: s[t].args, out: JSON.stringify(s[t].out), observed: 'recorded from a real call in an earlier run of this world; ids and values will differ, the shape will not',
  }));
}

// One-off: build shapes.json from an existing world.jsonl (only lines at or after `since`).
export function seedFromLog(file, since = '') {
  let n = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!r?.ok || !r.tool || (since && r.at < since)) continue;
    recordShape(r.label, r.tool, r.args, r.out); n++;
  }
  return n;
}
