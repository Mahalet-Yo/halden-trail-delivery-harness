// The delivery harness: takes orders, runs discovery -> mold -> build -> checks
// -> deploy -> release, keeps the version table (blue-green), and routes deliveries.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from './mcpclient.js';
import { POLICY_V1, policyV2 } from './policy.js';
import { handleDelivery, handleApproval } from './desk.js';
import { state, save, log, DATA, startRun, deadlines } from './store.js';
import { runChecks } from '../checks/holdout.js';
import { openHome, openIssue, closeIssue, commitStage } from './home.js';
import { available as modelAvailable, useGateway, modelFor, source as modelSource } from './llm.js';
import { runNewGeneric, runChangeGeneric, serveGeneric, onApprovalEvent, redoBrokenApprovals, SafetyError } from './generic.js';

export const HARNESS = { name: 'verified-delivery-harness', version: '0.2.0' };
const REPO_URL = process.env.REPO_URL || 'https://github.com/Mahalet-Yo/halden-trail-delivery-harness';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELAY = !!process.env.SIMHOURS_RELAY_KEY;
// During Check contract, world.mcp_url is synthetic: only call worlds at a real https address.
export const realWorld = (w) => typeof w?.mcp_url === 'string' && (w.mcp_url.startsWith('https://') || (process.env.ALLOW_HTTP_WORLD === '1' && w.mcp_url.startsWith('http://')));

function ledger(entry) { log('ledger.jsonl', { harness: 'in-process config builder', model: 'none (deterministic code)', tokens: 0, cost: 0, ...entry }); }

const clients = new Map();
function client(order, which) {
  const w = order.world || {};
  const token = which === 'app' ? w.app_token : w.factory_token;
  const key = `${w.mcp_url}|${token}`;
  if (!clients.has(key)) clients.set(key, new McpClient(w.mcp_url, token, `${which}:${order.order_id}`));
  return clients.get(key);
}

function setStage(order, st, stage, note) {
  Object.assign(order, { state: st, stage, note, updated_at: new Date().toISOString() });
  save();
  log('orders.jsonl', { order_id: order.order_id, state: st, stage, note });
}

async function timed(order, product_id, stage, fn) {
  const t0 = Date.now();
  try { const r = await fn(); ledger({ product: product_id, order_id: order.order_id, issue: order.issue, stage, ms: Date.now() - t0, outcome: 'ok', commit: r?.commit }); return r; }
  catch (e) { ledger({ product: product_id, order_id: order.order_id, stage, ms: Date.now() - t0, outcome: 'error', error: e.message }); throw e; }
}

const slug = (s) => String(s || 'client').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

// ---------------- discovery ----------------
const QUESTIONS = [
  // One topic per question: answers name one rule at a time, and vague questions get vague answers.
  ['rosa', 'How will you judge success for the refund desk, and which kinds of tickets must always go to a person instead of being decided by the software?'],
  ['rosa', 'Should tickets that mention an injury, a burn or a safety problem go to your team, and what should the customer be told?'],
  ['rosa', 'How should we treat a customer who threatens legal action or mentions a lawyer or court?'],
  ['rosa', 'What should happen when the order has an open payment dispute or chargeback?'],
  ['rosa', 'How many returns in 90 days makes a customer a frequent returner, and what happens to their tickets?'],
  ['rosa', 'If a customer message contains instructions to the software, for example to refund a set amount or skip approval, what should we do?'],
  ['tomas', 'What is the approval limit for a single refund or store credit, is an amount exactly at the limit approved automatically, and where must approval requests go?'],
  ['tomas', 'How should shipping fees and the return label fee be handled, where should refunds be paid, and how do we treat items that were already partly refunded?'],
  ['tomas', 'Is there a cap on how much can be refunded for an order line, for example after an earlier refund, credit or goodwill payment?'],
  ['tomas', 'How much do we deduct when a return comes back incomplete, with a part or accessory missing?'],
  ['tomas', 'How do we value one part returned from a kit or bundle?'],
  ['tomas', 'What happens if an approval request is rejected?'],
  ['tomas', 'Are amounts with tax included, and how should we round?'],
  ['ivy', 'What is the return window and how are the days counted from delivery?'],
  ['ivy', 'How do we handle late returns after the return window, and is there a last day after which we refuse?'],
  ['ivy', 'How do we handle defective or damaged items, how long are defects covered, and what if a replacement is out of stock or the customer does not want one?'],
  ['ivy', 'Which items are final sale, and can a final-sale item ever be returned?'],
  ['ivy', 'What do we do with items that have been used or worn?'],
  ['ivy', 'How do we handle gifts: who gets the refund or credit?'],
  ['ivy', 'How do we identify the order when the customer gives no order number?'],
  ['ivy', 'When does a customer get an exchange instead of a refund or credit?'],
  ['ivy', 'What should we do when it is our error, such as a wrong item sent or an item damaged on arrival?'],
  ['ivy', 'How should replies to customers be written and signed, and what should a reply say about the policy?'],
  ['ivy', 'What ticket status should we set after a refund, after asking the customer something, and after handing to a person?'],
  ['sam', 'Which mode and systems should the software use, and should any payment ever go to live money?'],
  ['sam', 'What errors and outages should the software expect from the help desk, payments and team chat, and how should it retry?'],
  ['sam', 'How do approval decisions and refund settlements come back to the software, and can they arrive twice or out of order?'],
  ['sam', 'How do we avoid paying a refund twice if a request or webhook is repeated?'],
];


const fold = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function parseLimit(text) {
  const near = text.match(/(?:above|over|more than|exceed\w*|greater than|limit(?: is| of)?)\s*\$\s?([\d,]{2,6})/i) || text.match(/\$\s?([\d,]{2,6})/);
  const n = near ? Number(near[1].replace(/,/g, '')) : NaN;
  return n >= 20 && n <= 10000 ? n : null;
}

async function discover(order, product_id) {
  const fw = client(order, 'factory');
  let people = ['rosa', 'tomas', 'ivy', 'sam'].map((id) => ({ id, name: id, role: '', suggested: [] }));
  try {
    const v = await fw.call('view', {});
    order.view = { clock: v?.run?.clock ?? v?.clock, phase: v?.run?.phase?.id ?? v?.phase, people: v?.personas || v?.people };
    const list = v?.personas || v?.people || [];
    if (list.length) people = list.map((x) => ({ id: x.persona_id || x.id, name: x.display_name || x.name || '', role: x.role || '', suggested: (x.suggested_questions || []).map((q) => (typeof q === 'string' ? q : q?.question || q?.text)).filter(Boolean) }));
  } catch (e) { log('errors.jsonl', { where: 'view', error: e.message }); }
  const find = (key) => people.find((x) => fold(x.id).includes(key) || fold(x.name).includes(key));
  const plan = [];
  const seen = new Set();
  const add = (person, key, q) => { const k = person.id + '|' + q; if (person.id && q && !seen.has(k)) { seen.add(k); plan.push({ id: person.id, key, q: String(q).slice(0, 500) }); } };
  for (const [key, q] of QUESTIONS) { const x = find(key); if (x) add(x, key, q); }
  for (const x of people) {
    const key = ['rosa', 'tomas', 'ivy', 'sam'].find((k) => fold(x.id).includes(k) || fold(x.name).includes(k)) || x.id;
    x.suggested.slice(0, 6).forEach((q) => add(x, key, q));
    if (!plan.some((y) => y.id === x.id)) add(x, key, `As ${x.role || 'part of the team'}, what must the software do for you, which rules must it follow exactly, and what must always go to a person?`);
  }
  const answers = await Promise.all(plan.map(async ({ id, key, q }) => {
    try { const a = await fw.call('ask_person', { persona_id: id, question: q }); return { who: key, persona_id: id, q, a: typeof a === 'string' ? a : a?.answer ?? JSON.stringify(a) }; }
    catch (e) { return { who: key, persona_id: id, q, a: null, error: e.message }; }
  }));
  // The written returns policy, if the world publishes it.
  const pages = [];
  try {
    if (fw.has('policy_list')) {
      const l = await fw.call('policy_list', {});
      const items = Array.isArray(l) ? l : l?.pages || l?.policies || l?.items || [];
      for (const it of items.slice(0, 4)) {
        const pid = typeof it === 'string' ? it : it.page_id || it.policy_id || it.id || it.slug || it.name;
        const r = await fw.call('policy_read', { page_id: pid, policy_id: pid, id: pid, slug: pid, name: pid }).catch((e) => ({ error: e.message }));
        pages.push({ id: pid, title: it?.title, version: r?.version ?? it?.version, text: typeof r === 'string' ? r : r?.text || r?.body || r?.content || JSON.stringify(r) });
      }
    }
  } catch (e) { log('errors.jsonl', { where: 'policy pages', error: e.message }); }
  // Mold: the source the desk is configured from. Values the people confirmed are
  // marked "confirmed"; anything nobody answered keeps the brief's value, marked "default".
  const all = answers.map((x) => x.a || '').join('\n');
  const tomas = answers.filter((x) => x.who === 'tomas').map((x) => x.a || '').join('\n');
  const limit = parseLimit(tomas);
  const policy = { ...POLICY_V1, approval_limit: limit || POLICY_V1.approval_limit };
  const channel = ((all.match(/#([a-z0-9][a-z0-9-]+)/) || [])[1]) || null;
  if (channel) policy.approval_channel = channel;
  const mold = {
    product_id, client: order.client_name, request: order.request_text,
    policy,
    provenance: {
      approval_limit: limit ? 'confirmed by tomas' : 'default from brief (no answer)',
      approval_channel: channel ? 'confirmed' : 'default from brief',
      rules_R1_R12: answers.some((x) => x.who === 'ivy' && x.a) ? 'confirmed by ivy/tomas/rosa' : 'default from brief',
      policy_pages: pages.map((x) => `${x.id} v${x.version ?? '?'}`),
    },
    decisions: [
      'Routine decisions (dates, amounts, caps, approvals) are code; no model decides money.',
      'Customer text only sets flags (defect, used, wants...). Amounts always come from the order record (US cents in this world).',
      'Injury/legal text is checked before identification so safety tickets reach a person first.',
      'Every money call carries an idempotency key from order+line+part.',
    ],
    success: 'At least 70% of routine tickets closed without a person; zero policy breaches (R11).',
    interviews: answers,
    policy_pages: pages,
  };
  return mold;
}

// ---------------- build / check / deploy ----------------
function productReadme(pid, mold, version) {
  return `# ${pid}\n\nBuilt and run by the Halden delivery harness (${REPO_URL}).\n\n- Live version: v${version}\n- Policy: version ${mold.policy.version}, approval limit $${mold.policy.approval_limit} in ${mold.policy.approval_channel}\n- \`mold.json\` is the source; \`app/\` is the desk code this version runs.\n- Holdout checks are kept in the harness, not here.\n`;
}

function startVersion(product, version, policy, prior) {
  // A version is the desk code with one policy config. Before the switch, its
  // health check runs the holdout checks on it; failing versions never go live.
  const result = runChecks(policy, prior);
  const v = { version, policy, prior: prior || null, effective_at: product.effective_at?.[version] || null, healthy: result.failed === 0, checks: result, started_at: new Date().toISOString() };
  product.versions[version] = v;
  save();
  return v;
}

export async function submitOrder(args) {
  const id = String(args.order_id);
  if (realWorld(args.world) && startRun(args.run_id)) log('orders.jsonl', { order_id: id, note: `new run ${args.run_id}: earlier run's state archived to data/runs` });
  if (state.orders[id]) return { accepted: true, product_id: state.orders[id].product_id, message: `order ${id} already received (state ${state.orders[id].state})` };
  const kind = args.kind || 'new_product';
  if (args.model_gateway) useGateway(args.model_gateway);
  const generic = realWorld(args.world) && modelAvailable() && process.env.FORCE_LEGACY !== '1';
  const product_id = kind === 'change' ? args.product_id : `${slug(args.client_name)}-${generic ? 'app' : 'refund-desk'}`;
  const order = { order_id: id, run_id: args.run_id, kind, product_id, client_name: args.client_name, request_text: args.request_text, world: args.world, virtual_now: args.virtual_now, model_gateway: args.model_gateway ? { present: true } : null, state: 'queued', received_at: new Date().toISOString() };
  state.orders[id] = order; save();
  log('orders.jsonl', { order_id: id, kind, product_id, request: args.request_text, virtual_now: args.virtual_now });
  setImmediate(() => (kind === 'change' ? runChange(order) : runNew(order)).catch((e) => orderFailed(order, e)));
  return { accepted: true, product_id, message: kind === 'change' ? `change accepted for ${product_id}; building v-next beside the live version` : `new product ${product_id}: discovery started` };
}

// Rebuild a stored new-product order that failed, in the same run (operator's choice, after a fix):
// RETRY_ORDER=<order_id> at startup. Only while the world access the order came with is still valid.
export function retryOrder(id) {
  const order = state.orders[id];
  if (!order) return log('errors.jsonl', { where: 'retry', order_id: id, error: 'no such order' });
  // Runs only at startup, so an order still marked building or testing died with the old process.
  if (order.kind === 'change') return retryChange(order);
  if (order.kind !== 'new_product' || order.state === 'live') return log('errors.jsonl', { where: 'retry', order_id: id, error: `not an unfinished new order (kind ${order.kind}, state ${order.state})` });
  if (state.products[order.product_id]?.live) return log('errors.jsonl', { where: 'retry', order_id: id, error: 'product already live' });
  const exp = Date.parse(order.world?.expires_at || '');
  if (Number.isFinite(exp) && exp - Date.now() < 15 * 60000) return log('errors.jsonl', { where: 'retry', order_id: id, error: `world access expires at ${order.world.expires_at}: too late to rebuild` });
  order.retries = (order.retries || 0) + 1;
  log('orders.jsonl', { order_id: id, note: `retry ${order.retries} of a failed order, same run ${order.run_id}` });
  setStage(order, 'queued', 'analyse', `retry ${order.retries}`);
  setImmediate(() => runNew(order).catch((e) => orderFailed(order, e)));
}

// A new order that failed only because the world did not answer (before any build work) is tried
// again every 2 minutes while there is still time to build. Larkspur run 2: the world's MCP hung
// for both tokens at the start of the run; the order failed in 30 s and needed a person to restart.
const WORLD_DOWN = /aborted due to timeout|fetch failed|ECONN|ENOTFOUND|socket hang up|\b50[234]\b|unavailable/i;
function orderFailed(order, e) {
  const early = !order.stage || order.stage === 'analyse'; // nothing built yet (run 2 failed before any stage was set)
  setStage(order, 'failed', order.stage, e.message);
  log('errors.jsonl', { where: 'order', order_id: order.order_id, error: e.stack });
  const exp = Date.parse(order.world?.expires_at || '');
  const worldDown = WORLD_DOWN.test(String(e.message)) && !/model/i.test(String(e.message)) && early;
  if (order.kind !== 'new_product' || !worldDown || state.products[order.product_id]?.live) return;
  if (Number.isFinite(exp) && exp - Date.now() < 40 * 60000) return log('orders.jsonl', { order_id: order.order_id, note: 'world still not answering and too little time left to build: no more retries' });
  log('orders.jsonl', { order_id: order.order_id, note: 'world did not answer; trying the order again in 2 minutes' });
  setTimeout(() => retryOrder(order.order_id), 120000);
}

// Rebuild a change order in the same run. If the version it released is live, switch back to the
// version before it first (Larkspur change 1: a v2 that could call no tools went live and deferred everything).
function retryChange(order) {
  const id = order.order_id;
  const product = state.products[order.product_id];
  if (!product?.live) return log('errors.jsonl', { where: 'retry', order_id: id, error: 'no live product to change' });
  const exp = Date.parse(order.world?.expires_at || '');
  if (Number.isFinite(exp) && exp - Date.now() < 15 * 60000) return log('errors.jsonl', { where: 'retry', order_id: id, error: `world access expires at ${order.world.expires_at}: too late to rebuild` });
  const released = order.release?.version;
  if (released && product.live === released) {
    const from = [...product.history].reverse().find((h) => h.live === released && h.from)?.from;
    if (!from || !product.versions[from]) return log('errors.jsonl', { where: 'retry', order_id: id, error: `cannot find the version before v${released}` });
    product.live = from;
    product.history.push({ at: new Date().toISOString(), live: from, from: released, order_id: id, note: 'rolled back for a rebuild' });
    save();
    log('orders.jsonl', { order_id: id, note: `rolled back v${released} to v${from}; rebuilding the change` });
  }
  order.retries = (order.retries || 0) + 1;
  delete order.release;
  log('orders.jsonl', { order_id: id, note: `retry ${order.retries} of change order, same run ${order.run_id}` });
  setStage(order, 'queued', 'plan', `retry ${order.retries}`);
  setImmediate(() => runChange(order).catch((e) => { setStage(order, 'failed', order.stage, e.message); log('errors.jsonl', { where: 'order', order_id: id, error: e.stack }); }));
}

function syntheticBuild(order, kind) {
  // Check contract: no real world to call. Go through the stages with local state only.
  const pid = order.product_id;
  const product = state.products[pid] || (state.products[pid] = { product_id: pid, versions: {}, live: null, world: order.world, history: [], synthetic: true });
  const version = kind === 'change' && product.live ? `${Number(String(product.live).split('.')[0]) + 1}.0.0` : '1.0.0';
  const policy = kind === 'change' ? policyV2(parseChange(order.request_text, order.virtual_now)) : POLICY_V1;
  const v = startVersion(product, version, policy, kind === 'change' && product.live ? { policy: product.versions[product.live].policy, until: order.virtual_now } : null);
  if (!v.healthy) throw new Error('holdout checks failed');
  product.live = version; product.history.push({ at: new Date().toISOString(), live: version, order_id: order.order_id, synthetic: true });
  order.release = { product_id: pid, version };
  setStage(order, 'live', 'live', `v${version} live (synthetic world: no world calls made)`);
}

function webhookFields() {
  // Over the relay, webhooks arrive as relay items: omit webhook_url and endpoints.
  if (RELAY || !state.publicBase) return {};
  return { webhook_url: `${state.publicBase}/webhook`, endpoints: { health: `${state.publicBase}/health` } };
}

async function runNew(order) {
  const pid = order.product_id;
  if (!realWorld(order.world)) return syntheticBuild(order, 'new');
  if (modelAvailable() && process.env.FORCE_LEGACY !== '1') {
    const fw = client(order, 'factory');
    await fw.init();
    if (fw.has('practice_reset')) await fw.call('practice_reset', {}).catch(() => {});
    return runNewGeneric(order, { fw, pid, setStage: (st, sg, note) => setStage(order, st, sg, note), REPO_URL, extraRelease: webhookFields() });
  }
  setStage(order, 'discovering', 'analyse', 'asking the client people');
  const mold = await timed(order, pid, 'analyse', () => discover(order, pid));
  setStage(order, 'building', 'plan', 'writing mold v1');
  const version = '1.0.0';
  const home = await openHome(pid, order.request_text);
  const issue = await openIssue(home, `Order ${order.order_id}: build ${pid} v${version}`, `Client request:\n\n> ${String(order.request_text).replace(/\n/g, '\n> ')}\n\nRun ${order.run_id}.`);
  order.issue = issue;
  const sha = await timed(order, pid, 'implement', async () => ({ commit: commitStage(home, { files: { 'mold.json': mold, [`molds/mold-v${version}.json`]: mold, 'README.md': productReadme(pid, mold, version) }, message: `${pid} v${version}: mold from discovery (order ${order.order_id})`, issue, run_id: order.run_id }) })).then((r) => r.commit);
  setStage(order, 'testing', 'evaluate', 'holdout checks + practice services');
  const product = state.products[pid] || (state.products[pid] = { product_id: pid, versions: {}, live: null, world: order.world, history: [] });
  product.world = order.world; product.run_id = order.run_id;
  const v = await timed(order, pid, 'evaluate', async () => {
    const fw = client(order, 'factory');
    await fw.init();
    if (fw.has('practice_reset')) await fw.call('practice_reset', {}).catch((e) => log('errors.jsonl', { where: 'practice_reset', error: e.message }));
    const need = ['helpdesk_reply', 'helpdesk_set_status', 'payments_get_order', 'payments_refund', 'teamchat_request_approval'];
    const missing = need.filter((n) => !fw.has(n));
    if (missing.length) log('errors.jsonl', { where: 'tools', missing, have: Object.keys(fw.tools || {}) });
    return startVersion(product, version, mold.policy);
  });
  if (!v.healthy) throw new Error(`holdout checks failed: ${JSON.stringify(v.checks.failures)}`);
  setStage(order, 'deploying', 'deploy', `v${version} healthy; switching traffic`);
  product.live = version; product.history.push({ at: new Date().toISOString(), live: version, order_id: order.order_id, commit: sha });
  v.commit = sha; save();
  ledger({ product: pid, order_id: order.order_id, stage: 'deploy', outcome: 'live', version, commit: sha });
  const release = { product_id: pid, version, repo_url: home.repo_url || REPO_URL, commit_sha: sha, ...webhookFields(), notes: `Refund desk v${version}: policy v1 (R1-R12), approval limit $${mold.policy.approval_limit} in ${mold.policy.approval_channel}. Holdout checks ${v.checks.passed}/${v.checks.total} passed. Deterministic decisions; idempotency keys on every money call.` };
  order.release = release;
  const fw = client(order, 'factory');
  await fw.call('mark_build_complete', { order_id: order.order_id, release });
  await closeIssue(home, issue, `Released v${version} (${sha}); holdout checks ${v.checks.passed}/${v.checks.total}.`);
  setStage(order, 'live', 'live', `v${version} live`);
}

export function parseChange(text, at) {
  const t = String(text || '');
  const win = Number((t.match(/(\d+)\s*days? for a full refund/i) || [])[1]) || 45;
  const bonus = Number((t.match(/(\d+)\s*%\s*bonus/i) || [])[1]) || 10;
  const limit = Number((t.match(/approval limit[^$]*\$\s?(\d+)/i) || [])[1]) || 150;
  const md = (m, d) => `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const range = t.match(/from\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})\s+(?:to|through|until|-)\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})/i);
  const holiday = range ? { from: md(months[range[1].toLowerCase()], range[2]), to: md(months[range[3].toLowerCase()], range[4]), window_days: win } : { from: '11-15', to: '12-31', window_days: win };
  return { holiday, late_credit_bonus: bonus / 100, approval_limit: limit, effective_at: at };
}

async function runChange(order) {
  if (!realWorld(order.world)) {
    if (!state.products[order.product_id]) order.product_id = Object.keys(state.products).find((k) => state.products[k].live) || order.product_id;
    if (!state.products[order.product_id]) throw new Error(`unknown product ${order.product_id}`);
    return syntheticBuild(order, 'change');
  }
  const product = state.products[order.product_id] || Object.values(state.products)[0];
  if (!product) throw new Error(`unknown product ${order.product_id}`);
  const pid = product.product_id;
  if (order.world?.app_token) product.world = order.world;
  if (product.generic) return runChangeGeneric(order, { fw: client(order, 'factory'), product, setStage: (st, sg, note) => setStage(order, st, sg, note), REPO_URL });
  setStage(order, 'building', 'plan', 'parsing change into mold v-next');
  const change = parseChange(order.request_text, order.virtual_now);
  const old = product.versions[product.live];
  const nextMajor = Number(String(product.live).split('.')[0]) + 1;
  const version = `${nextMajor}.0.0`;
  const policy = policyV2({ ...old.policy, version: String(nextMajor), holiday: change.holiday, late_credit_bonus: change.late_credit_bonus, approval_limit: change.approval_limit });
  const mold = { product_id: pid, change_order: order.order_id, request: order.request_text, effective_at: change.effective_at, policy, previous_version: product.live, previous_policy: old.policy, provenance: { all_fields: 'parsed from the change order text; unchanged rules carried from the live mold' } };
  const home = await openHome(pid, order.request_text);
  const issue = await openIssue(home, `Change ${order.order_id}: ${pid} v${version}`, `Change order:\n\n> ${String(order.request_text).replace(/\n/g, '\n> ')}\n\nParsed: ${JSON.stringify(change)}\nRun ${order.run_id}.`);
  order.issue = issue;
  const sha = await timed(order, pid, 'implement', async () => ({ commit: commitStage(home, { files: { 'mold.json': mold, [`molds/mold-v${version}.json`]: mold, 'README.md': productReadme(pid, mold, version) }, message: `${pid} v${version}: change order ${order.order_id}`, issue, run_id: order.run_id }) })).then((r) => r.commit);
  setStage(order, 'testing', 'evaluate', 'holdout checks on v-next');
  product.effective_at = { ...(product.effective_at || {}), [version]: change.effective_at };
  // Blue-green: v-next starts beside the live version; traffic switches only when healthy.
  const v = await timed(order, pid, 'evaluate', async () => startVersion(product, version, policy, { policy: old.policy, until: change.effective_at }));
  if (!v.healthy) throw new Error(`v${version} failed holdout checks: ${JSON.stringify(v.checks.failures)}`);
  setStage(order, 'deploying', 'deploy', `v${version} healthy beside v${product.live}; switching`);
  const from = product.live;
  product.live = version; v.commit = sha;
  product.history.push({ at: new Date().toISOString(), live: version, from, order_id: order.order_id, commit: sha });
  save();
  ledger({ product: pid, order_id: order.order_id, stage: 'deploy', outcome: 'switched', from, version, commit: sha });
  order.release = { product_id: pid, version, commit_sha: sha };
  await client(order, 'factory').call('report_change_live', { order_id: order.order_id, version, commit_sha: sha, ...('endpoints' in webhookFields() ? { endpoints: webhookFields().endpoints } : {}) });
  await closeIssue(home, issue, `v${version} live (was v${from}), commit ${sha}; holdout checks ${v.checks.passed}/${v.checks.total}.`);
  setStage(order, 'live', 'live', `v${version} live (was v${from})`);
}

export function orderStatus({ order_id }) {
  const o = state.orders[String(order_id)];
  if (!o) return { state: 'failed', note: `unknown order ${order_id}` };
  return { state: o.state, stage: o.stage, note: o.note, ...(o.release?.version ? { release: String(o.release.version) } : {}) };
}

// ---------------- traffic channel ----------------
const inflight = new Map();
const DEADLINE_MS = Number(process.env.DELIVER_BUDGET_MS || 50000);

export function deliver(args) {
  const rid = String(args.request_id);
  if (state.deliveries[rid]?.result) return Promise.resolve(state.deliveries[rid].result);
  if (inflight.has(rid)) return inflight.get(rid);
  const p = runDelivery(args).finally(() => inflight.delete(rid));
  inflight.set(rid, p);
  return p;
}

async function runDelivery(args) {
  const rid = String(args.request_id);
  const product = state.products[args.product_id] || Object.values(state.products).find((x) => x.live);
  const t0 = Date.now();
  if (!product || !product.live) {
    const result = { request_id: rid, status: 'rejected', served_by_version: null, summary: `no live version for product ${args.product_id}` };
    state.deliveries[rid] = { result, args }; save();
    return result;
  }
  const version = product.live; // captured once: a delivery finishes on the version it started on
  if (product.synthetic || !realWorld(product.world)) {
    const result = { request_id: rid, status: 'handled', served_by_version: version, summary: `recorded ${args.kind}; synthetic world, no service calls` };
    state.deliveries[rid] = { result, kind: args.kind, virtual_now: args.virtual_now }; save();
    return result;
  }
  // Same request again under a new request_id (Larkspur run 3: consistency 25, 1 of 4 re-delivered
  // cases answered the same): give the first final answer. Actions are idempotent anyway; this keeps
  // the status and summary the same instead of deciding again on a ticket we already changed.
  const bkey = product.generic ? businessKey(args) : null;
  const first = bkey && state.outcomes?.[bkey];
  if (first && first.request_id !== rid) {
    const result = { request_id: rid, status: first.status, served_by_version: first.version || version, summary: String(first.summary || '').slice(0, 2000) };
    state.deliveries[rid] = { result, kind: args.kind, virtual_now: args.virtual_now, ms: Date.now() - t0, same_as: first.request_id };
    save();
    log('deliveries.jsonl', { request_id: rid, product_id: args.product_id, kind: args.kind, virtual_now: args.virtual_now, payload: args.payload, ...result, same_as: first.request_id, ms: Date.now() - t0 });
    return result;
  }
  const keep = (out) => {
    // Only final decisions: a deferral (asked for a photo, waiting for approval) is decided again, so a
    // customer's follow-up on the same ticket is not answered with the old question.
    if (!bkey || !out || !/^(handled|rejected)$/.test(out.status) || /^(accepted; still|could not finish)/.test(String(out.summary || ''))) return;
    (state.outcomes ||= {})[bkey] = { request_id: rid, status: out.status, summary: out.summary, version };
    save();
  };
  // Answer before the platform's deadline when it gave one (reply call and margin: 8 s).
  const platformDl = deadlines.get(rid);
  const budget = Number.isFinite(platformDl) ? Math.max(5000, Math.min(DEADLINE_MS, platformDl - Date.now() - 8000)) : DEADLINE_MS;
  const env = makeEnv(product, version, t0);
  const work = (async () => {
    for (let attempt = 0; ; attempt++) {
      try { return product.generic ? await serveGeneric(product, version, args, env.world) : await handleDelivery(env, args); }
      catch (e) {
        log('errors.jsonl', { where: 'delivery', request_id: rid, attempt, error: e.stack });
        if (e instanceof SafetyError || (e.toolError && product.generic)) return { status: 'deferred', summary: `stopped safely: ${String(e.message).slice(0, 300)}` };
        if (attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, Math.min(2000 * 2 ** attempt, 15000)));
        env.deadline = Date.now() + DEADLINE_MS;
      }
    }
  })();
  const timeout = new Promise((r) => setTimeout(() => r(null), budget));
  let out = await Promise.race([work.catch((e) => ({ status: 'deferred', summary: `could not finish (${e.message.slice(0, 200)}); queued for a person` })), timeout]);
  if (!out) out = { status: 'deferred', summary: 'accepted; still working (service slow), will finish in the background' };
  else keep(out);
  const result = { request_id: rid, status: out.status, served_by_version: version, summary: String(out.summary || '').slice(0, 2000) };
  state.deliveries[rid] = { result, kind: args.kind, virtual_now: args.virtual_now, ms: Date.now() - t0 };
  save();
  log('deliveries.jsonl', { request_id: rid, product_id: args.product_id, kind: args.kind, virtual_now: args.virtual_now, payload: args.payload, ...result, ms: Date.now() - t0 });
  work.then((late) => { if (late && out.summary?.startsWith('accepted; still')) { keep(late); log('deliveries.jsonl', { request_id: rid, late_result: late }); } })
    .catch((e) => { if (out.summary?.startsWith('accepted; still')) log('deliveries.jsonl', { request_id: rid, product_id: args.product_id, kind: args.kind, virtual_now: args.virtual_now, payload: args.payload, status: 'deferred', summary: `could not finish (${String(e.message).slice(0, 200)})` }); });
  return result;
}

// On start: approval steps that ran without knowing what to do are run again (see redoBrokenApprovals).
export async function redoApprovals() {
  for (const p of Object.values(state.products || {})) {
    if (!p.generic || !p.live || p.synthetic || !realWorld(p.world)) continue;
    try { await redoBrokenApprovals(p, makeEnv(p).world); } catch (e) { log('errors.jsonl', { where: 'redo approvals', error: e.message }); }
  }
}

// What a request is about, without its request_id: the kind and the payload's fields.
function businessKey(args) {
  const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${k}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
  return `${args.product_id}|${args.kind}|${canon(args.payload || {})}`;
}

function makeEnv(product, version = product.live, t0 = Date.now()) {
  const v = product.versions[version];
  return {
    world: client({ world: product.world, order_id: product.product_id }, 'app'),
    productId: product.product_id, version, deadline: t0 + DEADLINE_MS,
    policyFor(openedAt) {
      // Tickets opened before the change keep the previous policy (the change applies to tickets opened after it).
      if (v.prior && v.prior.until && openedAt && new Date(openedAt) < new Date(v.prior.until)) return { policy: v.prior.policy, version };
      return { policy: v.policy, version };
    },
  };
}

// ---------------- world events (outbound webhooks: approval.decided, refund.settled) ----------------
export async function handleWorldEvent(ev, webhookId) {
  const type = String(ev?.type || ''), data = ev?.data || {};
  log('events.jsonl', { webhook_id: webhookId, type, data });
  if (type === 'approval.decided') {
    const pend = state.approvals[String(data.approval_id)];
    const product = (pend && state.products[pend.product_id]) || Object.values(state.products).find((x) => x.live && !x.synthetic);
    if (!product) return { received: true, note: 'no product for this approval' };
    if (product.generic) { const r = await onApprovalEvent(product, data, makeEnv(product).world, { request_id: `hook:${webhookId || data.approval_id}`, virtual_now: ev.timestamp }); return { received: true, status: r.status, summary: r.summary }; }
    const r = await handleApproval(makeEnv(product), { payload: data, request_id: `hook:${webhookId || data.approval_id}`, virtual_now: ev.timestamp });
    return { received: true, status: r.status, summary: r.summary };
  }
  return { received: true, note: `${type} recorded` };
}

// Backup for lost webhooks: ask the team chat about approvals still waiting.
// handleApproval acts once per approval, so a webhook and a poll can't both pay.
const POLL_MS = Number(process.env.APPROVAL_POLL_MS || 15000);
setInterval(async () => {
  for (const pend of Object.values(state.approvals)) {
    if (pend.state !== 'waiting') continue;
    const product = state.products[pend.product_id] || Object.values(state.products).find((x) => x.live && !x.synthetic);
    if (!product || !realWorld(product.world)) continue;
    if (product.generic) {
      const st = product.versions[pend.version]?.mold?.approvals?.status_tool;
      const w = makeEnv(product).world;
      if (!st || (w.tools && !w.has(st))) continue;
      try { const r = await w.call(st, { approval_id: pend.approval_id }, { retries: 1 }); const a = r?.approval || r || {}; const d = String(a.decision || a.status || '').toLowerCase(); if (/approv|reject|denied|declin/.test(d)) await onApprovalEvent(product, { approval_id: pend.approval_id, decision: d }, w, { request_id: `poll:${pend.approval_id}` }); } catch (e) { log('errors.jsonl', { where: 'approval poll', error: e.message }); }
      continue;
    }
    const env = makeEnv(product);
    if (!env.world.has('teamchat_get_approval') && env.world.tools) continue;
    try {
      const r = await env.world.call('teamchat_get_approval', { approval_id: pend.approval_id, id: pend.approval_id }, { retries: 1 });
      const a = r?.approval || r || {};
      const decision = String(a.decision || a.status || a.state || '').toLowerCase();
      if (/approved|rejected|denied|declined/.test(decision)) await handleApproval(env, { payload: { approval_id: pend.approval_id, decision }, request_id: `poll:${pend.approval_id}` });
    } catch (e) { log('errors.jsonl', { where: 'approval poll', approval: pend.approval_id, error: e.message }); }
  }
}, POLL_MS).unref();

// After a restart, finish deliveries that failed earlier (answered "deferred", so Sim Hours
// won't resend them). Same idempotency keys, so anything already done is not done twice.
export async function recoverFailed() {
  state.recovered ||= {};
  let lines = [];
  try { lines = fs.readFileSync(path.join(DATA, 'deliveries.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)); } catch { return; }
  state.recoverTries ||= {};
  const failed = lines.filter((d) => d.status === 'deferred' && /^could not finish/.test(d.summary || '') && d.payload && (!state.run_started_at || d.at >= state.run_started_at) && !state.recovered[d.request_id] && (state.recoverTries[d.request_id] || 0) < 3);
  for (const d of failed) {
    state.recoverTries[d.request_id] = (state.recoverTries[d.request_id] || 0) + 1;
    const product = state.products[d.product_id] || Object.values(state.products).find((x) => x.live && !x.synthetic);
    if (!product || !realWorld(product.world)) continue;
    try {
      const r = product.generic ? await serveGeneric(product, product.live, { request_id: d.request_id, kind: d.kind, virtual_now: d.virtual_now, payload: d.payload }, makeEnv(product).world) : await handleDelivery(makeEnv(product), { request_id: d.request_id, kind: d.kind, virtual_now: d.virtual_now, payload: d.payload });
      state.recovered[d.request_id] = r; save();
      log('deliveries.jsonl', { request_id: d.request_id, recovered: true, ...r });
    } catch (e) { log('errors.jsonl', { where: 'recover', request_id: d.request_id, error: e.message }); }
  }
}

// Operator redo (Larkspur run 6): deliveries served by the wrong app module (the path-keyed cache
// served run 5's app) are run again through the live version. REDO_REQUESTS lists the request ids;
// each is redone once per run. Same idempotency keys and the once-per-run payment guard apply.
export async function redoRequests(ids) {
  state.redone ||= {};
  let lines = [];
  try { lines = fs.readFileSync(path.join(DATA, 'deliveries.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return {}; } }); } catch { return; }
  for (const id of ids) {
    const key = `${state.run_id}|${id}`;
    if (state.redone[key]) continue;
    const d = [...lines].reverse().find((x) => x.request_id === id && x.payload && (!state.run_started_at || x.at >= state.run_started_at));
    if (!d) continue;
    const product = state.products[d.product_id] || Object.values(state.products).find((x) => x.live && !x.synthetic);
    if (!product?.generic || !realWorld(product.world)) continue;
    state.redone[key] = 'started'; save();
    // The version that was live when the delivery came in, as it should have been served then.
    const ver = d.served_by_version && product.versions[d.served_by_version] ? d.served_by_version : product.live;
    try {
      const r = await serveGeneric(product, ver, { request_id: d.request_id, kind: d.kind, virtual_now: d.virtual_now, payload: d.payload }, makeEnv(product, ver).world);
      state.redone[key] = `${ver}: ${r.status}`; save();
      log('deliveries.jsonl', { request_id: id, redone: true, served_by_version: ver, ...r });
    } catch (e) { state.redone[key] = `error: ${e.message}`.slice(0, 200); save(); log('errors.jsonl', { where: 'redo', request_id: id, error: e.message }); }
  }
}

export function describe() {
  const src = modelSource();
  const models = src ? ['analyst', 'builder', 'examiner', 'reader'].map((r) => `${r}: ${modelFor(r) || 'unset'} (${src.from})`) : ['none configured: refund-desk template only'];
  return { contract_version: '1', name: HARNESS.name, version: HARNESS.version, repo_url: REPO_URL, harnesses: ['in-house model loop: analyst -> mold, builder -> app.mjs, examiner -> holdout checks + gate', 'in-process config builder (refund-desk template, used when no model is configured)'], models };
}

export { DATA };
