// Durable state (one JSON file) and append-only logs (JSON lines).
import fs from 'node:fs';
import path from 'node:path';

// Platform deadlines by request_id (epoch ms), set by the relay, read by deliver.
export const deadlines = new Map();
export const DATA = path.resolve(process.env.DATA_DIR || process.env.SIMHOURS_WORKDIR || 'data');
fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'state.json');

export const state = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
for (const k of ['orders', 'products', 'deliveries', 'tickets', 'approvals', 'approvalKeys', 'events', 'actions', 'webhooks']) state[k] ??= {};

function writeNow() {
  const json = JSON.stringify(state, null, 1);
  try { fs.writeFileSync(FILE + '.tmp', json); fs.renameSync(FILE + '.tmp', FILE); }
  catch { fs.writeFileSync(FILE, json); }
}
// A new run reuses order ids and ticket ids (halden-order-1, TK-101...), so
// state from an earlier run must not answer for it. Archive it and start clean.
export function startRun(run_id) {
  if (!run_id) return false;
  const prev = state.run_id || Object.values(state.orders || {}).find((o) => o.run_id)?.run_id;
  if (prev === run_id) return false;
  if (prev) {
    const dir = path.join(DATA, 'runs');
    fs.mkdirSync(dir, { recursive: true });
    try { fs.writeFileSync(path.join(dir, `state-${prev}.json`), JSON.stringify(state, null, 1)); } catch { /* archive is best effort */ }
  }
  // Model spend belongs to the key, not the run: a new run must not forget what the key already spent
  // (the OpenRouter key is $3 in total; run 1 spent $1.53 of it).
  const keep = { publicBase: state.publicBase, ...(state.modelSpend ? { modelSpend: state.modelSpend } : {}), ...(state.modelFallback ? { modelFallback: state.modelFallback } : {}) };
  for (const k of Object.keys(state)) delete state[k];
  for (const k of ['orders', 'products', 'deliveries', 'tickets', 'approvals', 'approvalKeys', 'events', 'actions', 'webhooks']) state[k] = {};
  Object.assign(state, keep, { run_id, run_started_at: new Date().toISOString() });
  writeNow();
  return !!prev;
}

let timer = null;
export function save() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; writeNow(); }, 100);
}
process.on('exit', () => { if (timer) writeNow(); });

export function log(file, obj) {
  try { const f = path.join(DATA, file); if (file.includes('/')) fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f,JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n'); } catch { /* logging never breaks a delivery */ }
}

// Per-key mutex: two deliveries about the same ticket or approval never run at once.
const chains = new Map();
export function withLock(key, fn) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  chains.set(key, next);
  next.finally(() => { if (chains.get(key) === next) chains.delete(key); }).catch(() => {});
  return next;
}
