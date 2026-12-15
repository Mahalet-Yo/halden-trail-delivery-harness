// Durable state (one JSON file) and append-only logs (JSON lines).
import fs from 'node:fs';
import path from 'node:path';

export const DATA = path.resolve(process.env.DATA_DIR || 'data');
fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'state.json');

export const state = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
for (const k of ['orders', 'products', 'deliveries', 'tickets', 'approvals', 'approvalKeys', 'events', 'actions', 'webhooks']) state[k] ??= {};

function writeNow() {
  const json = JSON.stringify(state, null, 1);
  try { fs.writeFileSync(FILE + '.tmp', json); fs.renameSync(FILE + '.tmp', FILE); }
  catch { fs.writeFileSync(FILE, json); }
}
let timer = null;
export function save() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; writeNow(); }, 100);
}
process.on('exit', () => { if (timer) writeNow(); });

export function log(file, obj) {
  try { fs.appendFileSync(path.join(DATA, file), JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n'); } catch { /* logging never breaks a delivery */ }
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
