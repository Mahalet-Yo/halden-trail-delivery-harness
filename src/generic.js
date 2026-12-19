// The general pipeline: any client, built by models, gated by an examiner.
//   new order:    analyse (discovery) -> plan (mold) -> implement (builder) -> evaluate (examiner + gate + mutants) -> deploy
//   change order: plan (mold v-next) -> implement -> evaluate (checks for changed rules + regression) -> deploy beside -> switch
//   delivery:     the live version's app.mjs, run inside the runtime's guards
import fs from 'node:fs';
import path from 'node:path';
import { chat, BudgetError } from './llm.js';
import { discoverGeneric, compileMold, normaliseMold, catalog } from './discover.js';
import { writeApp, syntaxCheck } from './build.js';
import { writeChecks, gate, verdict, builderFeedback, mutationTest, referee } from './examiner.js';
import { runApp, loadApp, writeAppFile, SafetyError, enrichResume, makeIo } from './runtime.js';
import { openHome, openIssue, closeIssue, commitStage } from './home.js';
import { state, save, log, DATA, withLock } from './store.js';

const MAX_BUILDS = Number(process.env.MAX_BUILD_ATTEMPTS || 3);
// The product must be live within 2 hours of the run starting (tutor, 2026-12-18). Three attempts
// take about 5-10 minutes, so if the best one still fails a money check (nothing would be released)
// keep trying, up to MAX_BUILDS_TIMED attempts and only until BUILD_DEADLINE_MIN after the order.
// Larkspur run 1: 8 attempts took only 7 minutes (about 35 s each), far inside the 75-minute window.
const MAX_BUILDS_TIMED = Number(process.env.MAX_BUILD_ATTEMPTS_TIMED || 16);
const BUILD_DEADLINE_MIN = Number(process.env.BUILD_DEADLINE_MIN || 75);
// Releasable below the threshold only with no unsafe money failure AND at least one passed check:
// Larkspur change 1 released a v2 that passed 0/15 (its mold allowed no tools, so it moved no money).
export function releasable(g) { return !!g && g.moneyFails === 0 && g.passed > 0; }
export function keepBuilding(attempt, best, startedAt, now = Date.now()) {
  if (attempt < MAX_BUILDS) return true;
  return !releasable(best?.gate) && attempt < MAX_BUILDS_TIMED && (now - startedAt) / 60000 < BUILD_DEADLINE_MIN;
}

function ledger(e) { log('ledger/stages.jsonl', e); }
async function stage(order, pid, name, fn) {
  const t0 = Date.now();
  const before = { ...(state.modelSpend || {}) };
  try {
    const r = await fn();
    const s = state.modelSpend || {};
    ledger({ product: pid, order_id: order.order_id, run_id: order.run_id, issue: order.issue, stage: name, ms: Date.now() - t0, outcome: 'ok', model_calls: (s.calls || 0) - (before.calls || 0), tokens_in: (s.tokens_in || 0) - (before.tokens_in || 0), tokens_out: (s.tokens_out || 0) - (before.tokens_out || 0), cost_usd: +((s.usd || 0) - (before.usd || 0)).toFixed(6), commit: r?.commit });
    return r;
  } catch (e) {
    ledger({ product: pid, order_id: order.order_id, run_id: order.run_id, stage: name, ms: Date.now() - t0, outcome: 'error', error: String(e.message).slice(0, 300) });
    throw e;
  }
}

const versionDir = (pid, v) => path.join(DATA, 'products-live', pid, `v${v}`);

// The previous attempt's mold, checks and answers for this order, or null if any is missing.
function loadPrevious(pid, order) {
  try {
    const mold = JSON.parse(fs.readFileSync(path.join(DATA, 'products', pid, 'mold.json'), 'utf8'));
    const file = JSON.parse(fs.readFileSync(path.join(DATA, 'holdout', pid, 'checks-v1.0.0.json'), 'utf8'));
    const cases = Array.isArray(file) ? file : file.cases;
    const convo = path.join(DATA, 'conversations', `${pid}.jsonl`);
    const asked = fs.existsSync(convo) ? fs.readFileSync(convo, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a.run_id === order.run_id && a.question) : [];
    if (!mold?.rules?.length || !cases?.length) return null;
    // The best app the previous process built for this order (fewest money fails, then most passed),
    // so the builder starts from it instead of from nothing.
    let code = null;
    try {
      const since = order.received_at || '';
      const tries = fs.readFileSync(path.join(DATA, 'ledger', 'gate.jsonl'), 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((g) => g && g.product === pid && g.version === '1.0.0' && Number.isInteger(g.attempt) && g.total && g.at >= since);
      tries.sort((a, b) => a.money_fails - b.money_fails || b.passed / b.total - a.passed / a.total);
      // A candidate folder is reused by later attempts with the same number: accept the file only if
      // it was written in the few minutes before this gate result.
      const fits = (f, t) => { const m = fs.statSync(f).mtimeMs, at = Date.parse(t.at); return m <= at + 5000 && m >= at - 10 * 60000; };
      for (const t of tries) { const f = path.join(versionDir(pid, '1.0.0'), `candidate-${t.attempt}`, 'app.mjs'); if (fs.existsSync(f) && fits(f, t)) { code = fs.readFileSync(f, 'utf8'); log('orders.jsonl', { order_id: order.order_id, note: `starting from the previous best app: attempt ${t.attempt + 1}, ${t.passed}/${t.total}, ${t.money_fails} money fails` }); break; } }
    } catch { /* start from nothing */ }
    return { mold, cases, asked, code };
  } catch (e) { log('errors.jsonl', { where: 'reuse', product: pid, error: e.message }); return null; }
}

// Build, gate and return {code, appFile, gate, cases}. Builder sees rule ids only on failure.
export async function buildAndGate({ order, pid, version, mold, tools, probes, previous, cases, setStage, startedAt = Date.now(), changes = null }) {
  let feedback = null, last = null;
  for (let attempt = 0; keepBuilding(attempt, last, startedAt); attempt++) {
    if (attempt === MAX_BUILDS) log('ledger/gate.jsonl', { product: pid, version, step: 'extra attempts', note: `best attempt still fails ${last ? last.gate.moneyFails + ' money checks' : 'to load'}; trying again until ${BUILD_DEADLINE_MIN} min after the order` });
    setStage('building', 'implement', `builder writing app v${version} (attempt ${attempt + 1})`);
    let code;
    try { ({ code } = await stage(order, pid, 'implement', () => writeApp({ mold, tools, probes, productId: pid, version, previous, feedback, attempt, changes }))); }
    catch (e) {
      if (e instanceof BudgetError) throw e;
      feedback = `The module was rejected: ${e.message}`;
      log('ledger/gate.jsonl', { product: pid, version, attempt, step: 'rejected before the gate', why: String(e.message).slice(0, 300) });
      continue;
    }
    const err = await syntaxCheck(code, path.join(DATA, 'tmp'));
    if (err) {
      feedback = `The module does not load: ${err}`;
      log('ledger/gate.jsonl', { product: pid, version, attempt, step: 'does not load', why: String(err).slice(0, 300) });
      continue;
    }
    const appFile = writeAppFile(path.join(versionDir(pid, version), `candidate-${attempt}`), code);
    setStage('testing', 'evaluate', `gate: ${cases.length} holdout checks on v${version}`);
    let g = await stage(order, pid, 'evaluate', () => gate({ appFile, cases, mold, productId: pid, version, probes }));
    if (!verdict(g)) g = await stage(order, pid, 'referee', () => referee(g, cases, mold, { productId: pid, version }));
    log('ledger/gate.jsonl', { product: pid, version, attempt, total: g.total, passed: g.passed, money_fails: g.moneyFails, money_missed: g.moneyMissed || 0, disputed: g.disputed || 0, released: verdict(g), failed: g.results.filter((r) => !r.pass).map((r) => ({ id: r.id, rules: r.rule_ids, problems: r.problems })) });
    const cur = { code, appFile, gate: g };
    if (verdict(g)) return cur;
    // Keep the best attempt, not the last: fewest money fails, then most passed (rehearsal 9:
    // attempt 2 had 2 money fails, attempt 3 had 5, and the last one was kept).
    if (!last || g.moneyFails < last.gate.moneyFails || (g.moneyFails === last.gate.moneyFails && g.passed / g.total > last.gate.passed / last.gate.total)) last = cur;
    feedback = builderFeedback(g);
    previous = last.code; // the next attempt improves the best code so far
  }
  return { ...last, failedGate: true };
}

export async function runNewGeneric(order, { fw, pid, setStage, REPO_URL, extraRelease = {} }) {
  const startedAt = Date.now();
  const convo = (rec) => log(`conversations/${pid}.jsonl`, { order_id: order.order_id, run_id: order.run_id, ...rec });
  // Operator's retry after a fix (REUSE_BUILD_INPUTS=1): keep this order's mold and checks from the
  // previous attempt instead of asking the people again (the world allows 60 questions per order).
  const reuse = process.env.REUSE_BUILD_INPUTS === '1' ? loadPrevious(pid, order) : null;
  let found, mold;
  if (reuse) {
    log('orders.jsonl', { order_id: order.order_id, note: `reusing mold and ${reuse.cases.length} checks from the previous attempt (${reuse.asked.length} answers)` });
    found = { view: null, people: [], tools: catalog(fw), docs: [], asked: reuse.asked, probes: [] };
    mold = reuse.mold;
  } else {
    setStage('discovering', 'analyse', 'reading the brief and asking the client\'s people');
    found = await stage(order, pid, 'analyse', () => discoverGeneric(order, fw, { productId: pid, conversationLog: convo }));
    setStage('building', 'plan', `writing the mold from ${found.asked.length} answers`);
    mold = await stage(order, pid, 'plan', () => compileMold(order, found, { productId: pid }));
  }
  mold.version = '1.0.0';
  const version = '1.0.0';
  const home = await openHome(pid, order.request_text);
  const issue = await openIssue(home, `Order ${order.order_id}: build ${pid} v${version}`, `Client request:\n\n> ${String(order.request_text).replace(/\n/g, '\n> ')}\n\nRun ${order.run_id}. Discovery: ${found.asked.length} questions to ${found.people.length} people.`);
  order.issue = issue;
  const conversations = found.asked.map((a) => ({ round: a.round, persona_id: a.persona_id, question: a.question, why: a.why, answer: a.answer ?? null, error: a.error }));
  const moldSha = commitStage(home, { files: { 'mold.json': mold, [`molds/mold-v${version}.json`]: mold, 'conversations/discovery.json': conversations }, message: `${pid} v${version}: mold from discovery (order ${order.order_id})`, issue, run_id: order.run_id });

  setStage('testing', 'evaluate', 'examiner writing holdout checks from the mold');
  const cases = reuse ? reuse.cases : await stage(order, pid, 'examine', () => writeChecks({ mold, tools: found.tools, probes: found.probes, productId: pid, version }));
  const built = await buildAndGate({ order, pid, version, mold, tools: found.tools, probes: found.probes, previous: reuse?.code || null, cases, setStage, startedAt });
  if (!built?.code) throw new Error('builder produced no loadable app');
  if (built.failedGate) log('errors.jsonl', { where: 'gate', product: pid, version, note: 'released best attempt below the gate threshold', passed: built.gate.passed, total: built.gate.total, money_fails: built.gate.moneyFails });
  if (built.failedGate && !releasable(built.gate)) throw new Error(`v${version} below the gate (${built.gate.passed}/${built.gate.total}, ${built.gate.moneyFails} money fails); not released`);

  const live = writeAppFile(versionDir(pid, version), built.code);
  const sha = commitStage(home, { files: { 'app/app.mjs': built.code, 'README.md': readme(pid, mold, version, built.gate, REPO_URL) }, message: `${pid} v${version}: app from mold (gate ${built.gate.passed}/${built.gate.total})`, issue, run_id: order.run_id });
  ledger({ product: pid, order_id: order.order_id, run_id: order.run_id, stage: 'deploy', outcome: 'live', version, commit: sha, mold_commit: moldSha });
  const product = state.products[pid] = { product_id: pid, generic: true, versions: {}, live: null, world: order.world, history: [], run_id: order.run_id, tools: found.tools.map((t) => t.name), probes: found.probes };
  product.versions[version] = { version, mold, appFile: live, commit: sha, gate: { passed: built.gate.passed, total: built.gate.total }, started_at: new Date().toISOString() };
  await loadApp(live); // healthy = loads and passed the gate
  product.live = version; product.history.push({ at: new Date().toISOString(), live: version, order_id: order.order_id, commit: sha });
  save();
  setStage('deploying', 'deploy', `v${version} gated ${built.gate.passed}/${built.gate.total}; releasing`);
  const release = { product_id: pid, version, repo_url: home.repo_url || REPO_URL, commit_sha: sha, ...extraRelease, notes: `v${version}: ${mold.rules?.length || 0} rules from ${found.asked.length} answers; holdout checks ${built.gate.passed}/${built.gate.total} (money checks all pass).` };
  order.release = release;
  await fw.call('mark_build_complete', { order_id: order.order_id, release });
  await closeIssue(home, issue, `Released v${version} (${sha}); gate ${built.gate.passed}/${built.gate.total}.`);
  setStage('live', 'live', `v${version} live`);
  // Mutation record after release (the shift starts; this runs on the side).
  mutationTest({ code: built.code, cases, mold, productId: pid, version }).catch((e) => log('errors.jsonl', { where: 'mutation', error: e.message }));
}

export async function runChangeGeneric(order, { fw, product, setStage, REPO_URL }) {
  const pid = product.product_id;
  const old = product.versions[product.live];
  const nextMajor = Number(String(product.live).split('.')[0]) + 1;
  const version = `${nextMajor}.0.0`;
  setStage('building', 'plan', 'updating the mold for the change order');
  const upd = await stage(order, pid, 'plan', () => chat('analyst', {
    system: 'You update a mold (the source an app is built from) for a change order. Change only what the change order says; keep every other rule, number and id. Give changed or new rules ids and mark them with "changed_by":"<order id>". Add "effective_from": the virtual time the change takes effect (use the time given unless the text sets another). List the ids you changed in "changed_rules". Reply with the whole updated mold as JSON only.',
    user: `CURRENT MOLD:\n${JSON.stringify(old.mold, null, 1).slice(0, 24000)}\n\nCHANGE ORDER ${order.order_id} at virtual time ${order.virtual_now}:\n"""${order.request_text}"""`,
    json: true, maxTokens: 8000, ctx: { stage: 'plan', product: pid, version, step: 'mold change' },
  }));
  const tools = catalog(fw.tools ? fw : (await fw.init(), fw));
  const mold = normaliseMold(upd, tools, pid, { client_name: old.mold.client, request_text: old.mold.request });
  // The model's updated mold can drop the tool lists (Larkspur change 1: services came back empty, so
  // every read was refused). Keep the live mold's tools; the change may add to them, not remove them.
  const prev = old.mold.services || {}, next = mold.services || (mold.services = {});
  const reads = new Set([...(prev.read_tools || []), ...(next.read_tools || [])]);
  next.read_tools = [...reads];
  const acts = new Map((prev.act_tools || []).map((t) => [t.name, t]));
  for (const t of next.act_tools || []) if (t?.name) acts.set(t.name, { ...acts.get(t.name), ...t });
  next.act_tools = [...acts.values()];
  if (!mold.approvals?.tool && old.mold.approvals) mold.approvals = { ...old.mold.approvals, ...(mold.approvals || {}) };
  mold.version = version;
  mold.previous_version = product.live;
  const changed = new Set(mold.changed_rules || []);
  const home = await openHome(pid, order.request_text);
  const issue = await openIssue(home, `Change ${order.order_id}: ${pid} v${version}`, `Change order:\n\n> ${String(order.request_text).replace(/\n/g, '\n> ')}\n\nChanged rules: ${[...changed].join(', ') || '(none listed)'}. Run ${order.run_id}.`);
  order.issue = issue;
  commitStage(home, { files: { 'mold.json': mold, [`molds/mold-v${version}.json`]: mold }, message: `${pid} v${version}: mold for change ${order.order_id}`, issue, run_id: order.run_id });

  // Checks: the examiner writes new ones for the changed rules; old checks on unchanged rules stay as regression.
  setStage('testing', 'evaluate', 'examiner: checks for the changed rules');
  const oldCases = readChecks(pid, product.live).filter((c) => !(c.rule_ids || []).some((r) => changed.has(r)));
  const focus = { ...mold, rules: (mold.rules || []).filter((r) => changed.has(r.id) || !changed.size) };
  const fresh = await stage(order, pid, 'examine', () => writeChecks({ mold: { ...mold, examine_only_rules: focus.rules.map((r) => r.id) }, tools, probes: product.probes || [], productId: pid, version }));
  const cases = [...oldCases, ...fresh];
  const code0 = fs.readFileSync(old.appFile, 'utf8');
  const built = await buildAndGate({ order, pid, version, mold, tools, probes: product.probes || [], previous: code0, cases, setStage, changes: ruleChanges(old.mold, mold) });
  if (!built?.code || (built.failedGate && !releasable(built.gate))) throw new Error(`v${version} did not pass the gate; v${product.live} keeps serving`);
  // Blue-green: the new version is loaded beside the live one, then traffic switches.
  const live = writeAppFile(versionDir(pid, version), built.code);
  await loadApp(live);
  const sha = commitStage(home, { files: { 'app/app.mjs': built.code, 'README.md': readme(pid, mold, version, built.gate, REPO_URL) }, message: `${pid} v${version}: change ${order.order_id} (gate ${built.gate.passed}/${built.gate.total})`, issue, run_id: order.run_id });
  product.versions[version] = { version, mold, appFile: live, commit: sha, gate: { passed: built.gate.passed, total: built.gate.total }, started_at: new Date().toISOString() };
  const from = product.live;
  product.live = version;
  product.history.push({ at: new Date().toISOString(), live: version, from, order_id: order.order_id, commit: sha });
  save();
  ledger({ product: pid, order_id: order.order_id, run_id: order.run_id, stage: 'deploy', outcome: 'switched', from, version, commit: sha });
  order.release = { product_id: pid, version, commit_sha: sha };
  await fw.call('report_change_live', { order_id: order.order_id, version, commit_sha: sha });
  await closeIssue(home, issue, `v${version} live (was v${from}), ${sha}; gate ${built.gate.passed}/${built.gate.total}.`);
  setStage('live', 'live', `v${version} live (was v${from})`);
  mutationTest({ code: built.code, cases, mold, productId: pid, version }).catch((e) => log('errors.jsonl', { where: 'mutation', error: e.message }));
}

function readChecks(pid, v) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, 'holdout', pid, `checks-v${v}.json`), 'utf8')).cases || []; } catch { return []; }
}

function readme(pid, mold, version, g, REPO_URL) {
  return `# ${pid}\n\nBuilt and run by the delivery harness (${REPO_URL}).\n\n- Version: v${version}\n- \`mold.json\`: the source this version was built from (rules with sources; defaults marked).\n- \`app/app.mjs\`: decision code written by the builder model from the mold.\n- \`conversations/\`: the questions and answers behind the mold.\n- Holdout checks are kept by the harness, not here. Gate: ${g.passed}/${g.total} passed.\n\n${mold.purpose || ''}\n`;
}

// What a change order changed, rule by rule, for the builder: rules whose wording differs, new rules,
// and the approval limit.
export function ruleChanges(oldMold, mold) {
  const txt = (r) => String(r?.text ?? r?.rule ?? '');
  const was = new Map((oldMold?.rules || []).map((r) => [r.id, txt(r)]));
  const out = (mold?.rules || []).filter((r) => txt(r) !== (was.get(r.id) ?? null)).map((r) => ({ id: r.id, was: was.has(r.id) ? was.get(r.id) : '(new rule)', now: txt(r) }));
  const a = oldMold?.approvals || {}, b = mold?.approvals || {};
  if (a.required_above !== b.required_above || !!a.inclusive_limit_needs_approval !== !!b.inclusive_limit_needs_approval) out.push({ id: 'approvals', was: `${a.inclusive_limit_needs_approval ? 'at or above' : 'above'} ${a.required_above}`, now: `${b.inclusive_limit_needs_approval ? 'at or above' : 'above'} ${b.required_above}` });
  return out;
}

// ---------------- serving ----------------
export async function serveGeneric(product, version, args, world) {
  const v = product.versions[version];
  const mod = await loadApp(v.appFile);
  const kind = String(args.kind || '');
  const decided = (v.mold.approvals?.decision_kind || 'approval.decided');
  if (kind === decided || /approval\.(decided|approved|rejected)/.test(kind)) return onApprovalEvent(product, args.payload || {}, world, args);
  const mapped = mapKind(kind, v.mold);
  if (mapped !== kind) log('deliveries.jsonl', { product: product.product_id, request_id: args.request_id, kind_received: kind, kind_mapped: mapped, why: 'closest delivery kind in the mold by shared words' });
  const dup = await mergeRepeat(product, v, args, world);
  if (dup) return dup;
  const r = await runApp(mod, { product: product.product_id, version, mold: v.mold, world, delivery: { ...args, kind: mapped, kind_received: kind }, autoApprove: true });
  return { status: r.status, summary: r.summary };
}

// A second ticket about the same order is the same complaint written again (Larkspur run 4: LK-16
// "still waiting on the refund for box LKO-15" was handled as a new complaint instead of merged into
// LK-15). The first ticket for an order in this run is kept; a later one is merged into it, through
// the runtime's guards. If the mold has no merge tool, or the merge fails, the app decides as usual.
async function mergeRepeat(product, v, args, world) {
  const p = args.payload || {};
  const tid = p.ticket_id, oid = p.order_id;
  if (!tid || !oid || !/ticket/i.test(String(args.kind || ''))) return null;
  const merge = (v.mold.services?.act_tools || []).find((t) => /merge/i.test(t.name));
  if (!merge) return null;
  const firsts = (state.ticketByOrder ||= {});
  const key = `${state.run_id || ''}|${oid}`;
  if (!firsts[key]) { firsts[key] = tid; save(); return null; }
  const first = firsts[key];
  if (first === tid) return null;
  const props = Object.keys((typeof world.props === 'function' && world.props(merge.name)) || world.tools?.[merge.name]?.inputSchema?.properties || {});
  const into = props.find((k) => /into|target|primary|keep|parent/i.test(k)) || 'into_ticket_id';
  const from = props.find((k) => k !== into && /ticket/i.test(k)) || 'ticket_id';
  try {
    const io = makeIo({ product: product.product_id, version: v.version, mold: v.mold, world, delivery: { ...args } });
    await io.act(merge.name, { [from]: tid, [into]: first });
  } catch (e) {
    log('errors.jsonl', { where: 'merge repeat', ticket: tid, into: first, error: e.message });
    return null;
  }
  log('deliveries.jsonl', { product: product.product_id, request_id: args.request_id, merged: tid, into: first, why: `same order ${oid}` });
  return { status: 'handled', summary: `${tid} is about the same order ${oid} as ${first}: merged into ${first}` };
}

// The mold names delivery kinds from discovery; the world may name them a little differently
// (booking.requested vs booking.confirm). Map an unknown kind to the mold kind sharing the most
// words (with simple stems); with no shared word, pass it through and let the app reject it.
const words = (k) => String(k).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.replace(/(ed|ing|s)$/, ''));
export function mapKind(kind, mold) {
  const known = (mold.delivery_kinds || []).map((d) => d.kind).filter(Boolean);
  if (!kind || known.includes(kind) || !known.length) return kind;
  const w = new Set(words(kind));
  const scored = known.map((k) => ({ k, n: words(k).filter((x) => w.has(x)).length, sameHead: k.split('.')[0] === kind.split('.')[0] })).sort((a, b) => b.n - a.n || b.sameHead - a.sameHead);
  return scored[0].n > 0 ? scored[0].k : kind;
}

// An approval decision: acted on once per approval id, by the version that asked.
export function onApprovalEvent(product, data, world, args = {}) {
  const id = String(data.approval_id ?? data.id ?? '');
  return withLock(`approval:${id}`, () => approvalOnce(product, id, data, world, args));
}

// Approval steps that ran without knowing what to do (summary "undefined executed"): run them again
// with the enriched resume, so the approved money moves (Larkspur run 4: LK-20, LK-26, LK-36).
export async function redoBrokenApprovals(product, world) {
  const done = state.approvalsDone || {};
  for (const [id, note] of Object.entries(done)) {
    if (!/^approved: .*undefined executed/.test(String(note)) || state.approvals[id]?.redone) continue;
    state.approvals[id].redone = true; delete done[id]; save();
    const r = await onApprovalEvent(product, { approval_id: id, decision: 'approved' }, world, { request_id: `redo:${id}` }).catch((e) => ({ status: 'error', summary: e.message }));
    log('deliveries.jsonl', { request_id: `redo:${id}`, kind: 'approval.redo', status: r.status, summary: r.summary });
  }
}
async function approvalOnce(product, id, data, world, args) {
  const pend = state.approvals[id];
  if (!pend) return { status: 'handled', summary: `approval ${id}: not one of ours, or already settled` };
  state.approvalsDone ||= {};
  if (state.approvalsDone[id]) return { status: 'handled', summary: `approval ${id} already acted on: ${state.approvalsDone[id]}` };
  const decision = String(data.decision ?? data.status ?? data.outcome ?? '').toLowerCase();
  const v = product.versions[pend.version] || product.versions[product.live];
  const mod = await loadApp(v.appFile);
  const r = await runApp(mod, { product: product.product_id, version: v.version, mold: v.mold, world, delivery: { kind: 'approval.decided', request_id: args.request_id || `approval:${id}`, virtual_now: args.virtual_now, payload: data }, approval: { approval_id: id, decision, amount: pend.amount, resume: enrichResume(pend.resume) } });
  state.approvalsDone[id] = `${decision}: ${r.summary}`.slice(0, 300);
  pend.state = decision; save();
  return { status: r.status, summary: r.summary };
}

export { SafetyError };
