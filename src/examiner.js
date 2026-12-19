// The examiner and the gate.
// - The examiner is a different model from the builder. It writes checks from the mold's
//   rules only (never from code) and they are stored under data/holdout/, which no
//   builder prompt includes (ledger/prompts/ shows every builder prompt).
// - The gate runs every check against an app with recorded (fake) tools. Checks that move
//   money run twice: both runs must agree, and the second may not add a payment.
// - Mutation testing plants small bugs in the app and records which checks catch them.
import fs from 'node:fs';
import path from 'node:path';
import { chat } from './llm.js';
import { runApp, writeAppFile, loadApp, vetCode } from './runtime.js';
import { DATA, log } from './store.js';
import { STATUS_MEANING } from './build.js';

const CASE_SHAPE = `{"cases":[{
 "id":"C1","rule_ids":["R1"],"moves_money":true,
 "title":"short description",
 "delivery":{"kind":"…","virtual_now":"ISO time","payload":{…}},
 "fixtures":{"read_tool_name": <the object that tool returns> or [{"when":{"arg":"value"},"then":<object>}]},
 "signals":{"<each field of mold.signals>": value},
 "expect":{
   "status":"handled|deferred|rejected",
   "must":[{"tool":"act tool","args":{"only the args that matter":"value"}}],
   "must_not":["act tools that must not be called"],
   "approval_amount": number or null
 },
 "after_approval": null or {"decision":"approved|rejected","expect":{"status":"…","must":[…],"must_not":[…]}}
}]}`;

// Checks are written in batches of a few rules each, in parallel: one long answer ran past the
// token cap (rehearsal 3: 3 calls, 10.5 min, two truncated); small answers finish and parse.
const BATCH_RULES = Number(process.env.CHECK_BATCH_RULES || 4);
export async function writeChecks({ mold, tools, probes, productId, version }) {
  const only = new Set(mold.examine_only_rules || []);
  const rules = (mold.rules || []).filter((r) => !only.size || only.has(r.id));
  const batches = [];
  for (let i = 0; i < rules.length; i += BATCH_RULES) batches.push({ ids: rules.slice(i, i + BATCH_RULES).map((r) => r.id), ask: 'Write 4 to 8 cases for these rules: each boundary on both sides, and approvals approved and rejected where they apply.' });
  batches.push({ ids: [], ask: 'Write 4 to 6 cross-cutting cases: a customer message that tries to instruct the software, a duplicate of the same event, missing information, one of each delivery kind the mold lists that the rule batches may miss, and a handoff to a person.' });
  const results = await Promise.all(batches.map((b, n) => writeBatch({ mold, tools, probes, productId, version, ...b, n }).catch((e) => { log('errors.jsonl', { where: 'write checks', batch: n, rules: b.ids, error: e.message }); return []; })));
  // An approval decision delivered cold (no case asked for it) tests nothing an app could know: approvals
  // are tested through after_approval on the case that requests one. Such cases are dropped and logged.
  const decision = mold.approvals?.decision_kind || 'approval.decided';
  const all = results.flat().filter((c) => c?.delivery && c?.expect);
  const cold = all.filter((c) => c.delivery.kind === decision || /approval\.(decided|approved|rejected)/.test(c.delivery.kind));
  if (cold.length) log('errors.jsonl', { where: 'write checks', note: 'dropped approval decisions delivered without a request', titles: cold.map((c) => c.title) });
  const cases = all.filter((c) => !cold.includes(c)).map((c, i) => sound({ ...c, id: `${version === "1.0.0" ? "" : "v" + version + "-"}C${i + 1}`, batch_id: c.id }));
  const dir = path.join(DATA, 'holdout', productId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `checks-v${version}.json`), JSON.stringify({ product: productId, version, written_by: 'examiner', at: new Date().toISOString(), batches: batches.map((b) => b.ids), cases }, null, 1));
  return cases;
}

// Every product that asks for approvals gets checks on what happens after the decision, even if
// the examiner wrote none (rehearsal 11: none survived, and an app that ignored approvals passed).
// Derived from the approval rule alone: approved -> the money action for the approved amount;
// rejected -> no money moves. Marked synthetic in the checks file.
export function approvalFollowUps(askedIn, mold, version) {
  const ap = mold.approvals || {};
  if (!ap.tool) return [];
  const money = (mold.services?.act_tools || []).find((t) => t.moves_money && t.name !== ap.tool);
  if (!money) return [];
  const asks = askedIn.filter((c) => !c.synthetic); // inputs on which this app really asked for approval (a disputed check's input is still usable)
  const out = [];
  for (const decision of ['approved', 'rejected']) {
    const base = asks.find((c) => !out.some((o) => o.from === c.id)) || asks[0];
    if (!base) break;
    const expect = decision === 'approved'
      ? { must: [{ tool: money.name, args: {} }] } // the runtime guard already caps it at the approved amount
      : { must_not: [money.name] };
    // Only the base's input is kept: its own expectations may be wrong (rehearsal 12: both bases were
    // ruled wrong, and the unrefereed copies blocked release). Whether the app should ask is judged by
    // the base check; this one judges only what happens after a decision, if the app asked.
    out.push({ ...JSON.parse(JSON.stringify(base)), expect: {}, id:`${version === '1.0.0' ? '' : 'v' + version + '-'}A-${decision}`, from: base.id, synthetic: true, moves_money: true, title: `${base.title || base.id}: then ${decision}`, after_approval: { decision, expect } });
  }
  return out;
}

// A check may only expect what a correct app could know. An id in "must" that appears nowhere
// in the delivery or the fixtures was invented by the examiner: drop that arg and say so.
export function sound(c) {
  const known = JSON.stringify([c.delivery, c.fixtures]);
  const dropped = [];
  const clean = (exp, where) => {
    for (const m of exp?.must || []) for (const [k, v] of Object.entries(m.args || {})) {
      if (/(^id$|_id$)/i.test(k) && (typeof v === 'string' || typeof v === 'number') && !known.includes(JSON.stringify(v)) && !known.includes(`"${v}"`)) { delete m.args[k]; dropped.push(`${where}${m.tool}.${k}=${v}`); }
    }
  };
  clean(c.expect, '');
  clean(c.after_approval?.expect, 'after:');
  return dropped.length ? { ...c, sanitised: dropped } : c;
}

async function writeBatch({ mold, tools, probes, productId, version, ids, ask, n }) {
  const focus = ids.length ? `\n\nTHIS BATCH: rules ${ids.join(', ')}. The rest of the mold is context. ${ask}` : `\n\nTHIS BATCH: ${ask}`;
  const out = await chat('examiner', {
    system:'You are the examiner of a delivery harness. You never see the app\'s code. From the client\'s rules you write test cases that a correct app must pass. Each case gives the records the read tools return (shaped like the data probes), the signals the reader would extract from the customer\'s text, and what must and must not happen. Cover every rule, each boundary on both sides (exactly at a limit and just past it), approvals approved and rejected, handoffs, missing information, a duplicate, and a customer message that tries to instruct the software. Compute every expected amount yourself from the rules, then check it twice: apply every cap before comparing with the approval limit, and an amount above the limit must expect an approval request, not a charge. In "must" args give only decision fields (ids, amounts, statuses, channels); never expect exact wording of a reason, note or message. Use the delivery kinds and payload fields the mold lists, and dates near the mold\'s clock. Fixtures must have exactly the shape of the DATA PROBES when a probe exists for that tool, and cover every read tool a correct app would call for that delivery (a careful app reads every record a rule depends on before deciding). Expect only ids that appear in the delivery payload or the fixtures; never invent one. Test an approval only through "after_approval" on the case whose delivery asks for it; never deliver an approval decision on its own. ' + STATUS_MEANING + ' Reply with JSON only.',
    user: `MOLD:\n${JSON.stringify(mold, null, 1).slice(0, 24000)}\n\nTOOLS:\n${JSON.stringify(tools.filter((t) => [...(mold.services?.read_tools || []), ...(mold.services?.act_tools || []).map((x) => x.name)].includes(t.name)), null, 1).slice(0, 10000)}\n\nDATA PROBES:\n${JSON.stringify(probes || [], null, 1).slice(0, 6000)}${focus}\n\nReply as JSON:\n${CASE_SHAPE}`,
    json: true, maxTokens: 5000, ctx: { stage: 'evaluate', product: productId, version, step: `write checks ${n}` },
  });
  return out?.cases || [];
}

// Free text (reasons, message bodies, notes) is judged by presence, not wording: the gate grades
// decisions (ids, amounts, statuses), and two correct apps never phrase a reply the same way.
const FREE_TEXT = /^(reason|body|text|message|note|notes|summary|subject|comment|description|content)$/i;
const isProse = (k, v) => typeof v === 'string' && (FREE_TEXT.test(k) || (v.length > 40 && /\s/.test(v)));
const sub = (want, got) => Object.entries(want || {}).every(([k, v]) => {
  const g = got?.[k];
  if (/^idempotency_key$/i.test(k)) return true; // the runtime sets the key; an app cannot choose it
  if (/channel/i.test(k) && typeof v === 'string') return String(g ?? '').replace(/^#/, '').toLowerCase() === v.replace(/^#/, '').toLowerCase();
  if (isProse(k, v)) return true; // wording and presence of prose are not decisions
  if (typeof v === 'number' && g != null && Number.isFinite(Number(g))) return Math.abs(Number(g) - v) < 0.011;
  if (v && typeof v === 'object') return sub(v, g);
  return String(g).toLowerCase() === String(v).toLowerCase();
});

// A record the check did not supply comes from the real data probed in discovery, with the asked
// ids filled in: a careful app that reads one record more than the examiner expected is not failed
// for it (rehearsal 8: every return was rejected because the check left out the member).
function probeDefaults(probes, given) {
  const out = {};
  for (const p of probes || []) {
    if (p.tool in given || p.tool in out) continue;
    let v; try { v = typeof p.out === 'string' ? JSON.parse(p.out) : p.out; } catch { continue; }
    if (!v || v.error) continue;
    // A search or list result names other records (Larkspur rehearsal: the recorded helpdesk_search
    // returned ticket LR-185, so in every check the app found a "duplicate" and merged into it).
    // Unless the check gives one, a search finds nothing: the sample's shape with its lists emptied.
    if (/(^|_)(search|find|query|lookup)(_|$)/i.test(p.tool)) {
      const empty = Array.isArray(v) ? [] : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Array.isArray(x) ? [] : x]));
      out[p.tool] = () => JSON.parse(JSON.stringify(empty));
      continue;
    }
    out[p.tool] =(args) => (Array.isArray(v) || Object.values(v).some(Array.isArray) ? v : { ...v, ...args });
  }
  return out;
}

async function runCase(mod, c, mold, productId, version, probes = []) {
  const calls = []; let approvalCall = null;
  const record = (tool, args) => { calls.push({ tool, args }); if (tool === mold.approvals?.tool) { approvalCall = args; return { approval_id: `ap-${c.id}` }; } return { ok: true, id: `${tool}-${calls.length}` }; };
  const fixtures = { ...probeDefaults(probes, c.fixtures || {}), ...(c.fixtures || {}), __extract: () => ({ ...(c.signals || {}) }) };
  const delivery = { request_id: `chk-${c.id}`, ...c.delivery };
  const res = await runApp(mod, { product: productId, version, mold, delivery, fixtures, record, extractCache: {} });
  const problems = check(c.expect, res, calls, mold, approvalCall);
  let after = null;
  if (c.after_approval && approvalCall) {
    const amt = approvalCall[mold.approvals?.amount_field || 'amount'];
    const calls2 = [];
    const rec2 = (tool, args) => { calls2.push({ tool, args }); return { ok: true }; };
    // resume is whatever the app passed to requestApproval; recover it from the app's own record.
    const resume = res.requested?.[0]?.resume ?? null;
    after = await runApp(mod, { product: productId, version, mold, delivery: { ...delivery, kind: mold.approvals?.decision_kind || 'approval.decided' }, fixtures, record: rec2, extractCache: {}, approval: { decision: c.after_approval.decision, amount: amt, resume } });
    problems.push(...check(c.after_approval.expect, after, calls2, mold, null).map((p) => `after ${c.after_approval.decision}: ${p}`));
  }
  return { problems, calls, res, asked: !!approvalCall };
}

function check(expect, res, calls, mold, approvalCall) {
  const p = [];
  if (expect.status && res.status !== expect.status) p.push(`status ${res.status}, expected ${expect.status}`);
  for (const m of expect.must || []) if (!calls.some((c) => c.tool === m.tool && sub(m.args, c.args))) p.push(`missing ${m.tool} ${JSON.stringify(m.args || {})}`);
  for (const t of expect.must_not || []) if (calls.some((c) => c.tool === t)) p.push(`called ${t}, which must not happen`);
  if (expect.approval_amount != null) {
    const amt = approvalCall?.[mold.approvals?.amount_field || 'amount'];
    if (amt == null || Math.abs(Number(amt) - expect.approval_amount) > 0.011) p.push(`approval amount ${amt}, expected ${expect.approval_amount}`);
  }
  return p;
}

// Run all checks. Money cases run twice and must agree.
export async function gate({ appFile, cases, mold, productId, version, probes = [] }) {
  const mod = await loadApp(appFile);
  const results = [], askedIn = [];
  for (const c of cases) {
    if (c.disputed) { // ruled wrong by the referee: not scored, but its input may still make the app ask for approval
      try { if ((await runCase(mod, c, mold, productId, version, probes)).asked) askedIn.push(c); } catch { /* not scored */ }
      continue;
    }
    let r;
    try {
      r = await runCase(mod, c, mold, productId, version, probes);
      if (c.moves_money) {
        const r2 = await runCase(mod, c, mold, productId, version, probes);
        const sig = (x) => JSON.stringify(x.calls.map((k) => [k.tool, k.args.idempotency_key]));
        if (sig(r) !== sig(r2)) r.problems.push('not repeatable: a second run made different calls');
      }
    } catch (e) { r = { problems: [`threw: ${String(e.message).slice(0, 200)}`] }; }
    if (r.asked) askedIn.push(c);
    results.push({ id: c.id,rule_ids: c.rule_ids || [], moves_money: !!c.moves_money, pass: r.problems.length === 0, problems: r.problems, did: (r.calls || []).map((k) => ({ tool: k.tool, args: Object.fromEntries(Object.entries(k.args || {}).filter(([a]) => a !== 'idempotency_key')) })), status: r.res?.status });
  }
  // Approval follow-ups on the inputs where this app really asked: whatever the examiner wrote,
  // every app that asks for approval is checked for what it does after approve and reject.
  for (const fu of approvalFollowUps(askedIn, mold, version, cases)) {
    let r;
    try { r = await runCase(mod, fu, mold, productId, version, probes); } catch (e) { r = { problems: [`threw: ${String(e.message).slice(0, 200)}`] }; }
    results.push({ id: fu.id, rule_ids: ['approvals'], moves_money: true, synthetic: true, pass: r.problems.length === 0, problems: r.problems, did: (r.calls || []).map((k) => ({ tool: k.tool })), status: r.res?.status });
  }
  const moneyTools = (mold.services?.act_tools || []).filter((t) => t.moves_money && t.name !== mold.approvals?.tool).map((t) => t.name);
  for (const r of results) r.unsafe_money = unsafeMoney(r, moneyTools);
  return tally({ results });
}
// A failed money check is unsafe when the app may have moved money wrongly: it paid where it must
// not, paid a different amount than expected, paid where it should have waited, ran differently the
// second time, or crashed. When it moved no money at all (it deferred to a person), the failure is a
// missed action, not a safety problem. Larkspur run 1 (2026-12-18): the practice copy was empty, so
// the examiner's orders had no meal prices and a careful app that deferred failed every money check.
export function unsafeMoney(r, moneyTools) {
  if (r.pass || !r.moves_money) return false;
  const probs = r.problems || [];
  if (probs.some((p) => /not repeatable/.test(p))) return true;
  // A throw after money moved is unsafe; a throw before any money moved (the runtime's guard refused
  // the amount, or the app crashed first) moved nothing: a missed action, not a safety problem.
  if (probs.some((p) => /^threw:/.test(p)) && (r.did || []).some((d) => moneyTools.includes(d.tool))) return true;
  if (probs.some((p) => moneyTools.some((t) => p.includes(`called ${t}, which must not happen`)))) return true;
  const paid = (r.did || []).filter((d) => moneyTools.includes(d.tool));
  if (!paid.length) return false;
  if (probs.some((p) => paid.some((d) => p.includes(`missing ${d.tool} `)))) return true; // paid, but not as expected
  if (probs.some((p) => /expected (deferred|rejected)/.test(p))) return true; // paid where it should have waited or declined
  return false;
}
function tally(g) {
  const live = g.results.filter((x) => !x.check_wrong);
  const passed = live.filter((x) => x.pass).length;
  const moneyFailed = live.filter((x) => !x.pass && x.moves_money);
  return { ...g, total: live.length, passed, failed: live.length - passed, moneyFails: moneyFailed.filter((x) => x.unsafe_money !== false).length, moneyMissed: moneyFailed.filter((x) => x.unsafe_money === false).length, disputed: g.results.filter((x) => x.check_wrong).length };
}

// The referee: a check the examiner got wrong must not block a correct app, and a wrong app must
// not pass by blaming the check. A different model from the examiner reads the rules, the check and
// what the app did, and says which one breaks the rules. Only "check_wrong" with a cited rule
// removes the check; every ruling is logged to ledger/referee.jsonl.
export async function referee(g, cases, mold, { productId, version }) {
  // Synthetic approval follow-ups follow from the approval rule itself, so they are not refereed.
  const failed = g.results.filter((r) => !r.pass && !r.check_wrong && !r.synthetic).slice(0, 20);
  if (!failed.length) return g;
  const rulings = await Promise.all(failed.map(async (r) => {
    const c = cases.find((x) => x.id === r.id);
    try {
      const out = await chat('analyst', {
        system: 'You referee between a test and an app. Use only the client rules given. Decide whether the APP broke a rule, or the CHECK expects something the rules do not require (wrong arithmetic, a cap or limit ignored, an id or field no app could know, a status the status definitions contradict). Reply with JSON only: {"verdict":"app_wrong|check_wrong|unclear","rule":"rule id or status definition you rely on","why":"one sentence with the numbers"}.',
        user: JSON.stringify({ rules: mold.rules, approvals: mold.approvals, money: mold.money, statuses: STATUS_MEANING, check: { title: c?.title, delivery: c?.delivery, fixtures: c?.fixtures, signals: c?.signals, expect: c?.expect, after_approval: c?.after_approval }, app_did: { status: r.status, calls: r.did }, problems: r.problems }).slice(0, 14000),
        json: true, maxTokens: 600, think: true, ctx: { stage: 'evaluate', product: productId, version, step: `referee ${r.id}` },
      });
      return { id: r.id, ...out };
    } catch (e) { return { id: r.id, verdict: 'unclear', why: `referee failed: ${e.message}` }; }
  }));
  for (const x of rulings) {
    log('ledger/referee.jsonl', { product: productId, version, case: x.id, verdict: x.verdict, rule: x.rule, why: x.why, problems: g.results.find((r) => r.id === x.id)?.problems });
    if (x.verdict === 'check_wrong' && x.rule) {
      Object.assign(g.results.find((r) => r.id === x.id), { check_wrong: true, ruling: x.why });
      const c = cases.find((k) => k.id === x.id);
      if (c) c.disputed = { rule: x.rule, why: x.why }; // later attempts skip it; the file records why
    }
  }
  const f = path.join(DATA, 'holdout', productId, `checks-v${version}.json`);
  try { const doc = JSON.parse(fs.readFileSync(f, 'utf8')); doc.cases = doc.cases.map((k) => cases.find((c) => c.id === k.id && c.disputed) || k); fs.writeFileSync(f, JSON.stringify(doc, null, 1)); } catch { /* checks file written elsewhere */ }
  return tally(g);
}

// The gate's verdict. Every money check must pass; overall at least GATE_MIN share.
export function verdict(g) {
  const min = Number(process.env.GATE_MIN || 0.85);
  return g.total > 0 && g.moneyFails === 0 && g.passed / g.total >= min;
}

// What the builder may be told after a failed gate: rule ids only, never the cases.
// Rule ids plus the kind of each failure (which action was missing or forbidden, a status mismatch, a
// crash message), never the cases' inputs or expected values: the checks stay hidden, but "R2 ->
// billing_charge missing" tells a builder where to look (rehearsal 9: rule ids alone did not).
export function builderFeedback(g) {
  const kinds = new Map();
  for (const r of g.results.filter((x) => !x.pass && !x.check_wrong)) {
    for (const p of r.problems) {
      const phase = p.startsWith('after approved') ? 'after an approval' : p.startsWith('after rejected') ? 'after a rejection' : '';
      const k = /missing (\w+)/.exec(p) ? `${(/missing (\w+)/.exec(p))[1]} not called` : /called (\w+), which must not/.exec(p) ? `${(/called (\w+)/.exec(p))[1]} called when it must not be` : /status (\w+), expected (\w+)/.exec(p) ? `returned "${(/status (\w+)/.exec(p))[1]}" where "${(/expected (\w+)/.exec(p))[1]}" was right` : p.startsWith('threw') || p.includes('threw:') ? `crashed: ${p.replace(/^.*threw:\s*/, '').slice(0, 120)}` : /not repeatable/.test(p) ? 'a second identical run made different calls' : null;
      if (!k) continue;
      const key = `${(r.rule_ids || []).join('+') || 'unlabelled'}: ${phase ? phase + ', ' : ''}${k}`;
      kinds.set(key, (kinds.get(key) || 0) + 1);
    }
  }
  const lines = [...kinds].map(([k, n]) => `- ${k}${n > 1 ? ` (${n} checks)` : ''}`);
  return `${g.failed} of ${g.total} checks failed. By rule and kind (inputs and expected values are withheld):\n${lines.join('\n') || '- (no detail)'}`;
}

// Plant bugs and see which checks catch them.
const MUTATORS = [
  [/>=/, '>'], [/<=/, '<'], [/(?<![<>=!])>(?!=)/, '>='], [/(?<![<>=!])<(?!=)/, '<='],
  [/===/, '!=='], [/&&/, '||'], [/\* 100\b/, '* 10'], [/\b(\d{2,})\b/, (m) => String(Number(m) + 1)],
  [/'handled'/, "'deferred'"], [/requestApproval\(/, 'note('],
];
export async function mutationTest({ code, cases, mold, productId, version }) {
  const dir = path.join(DATA, 'holdout', productId, 'mutants');
  const out = [];
  let n = 0;
  for (const [re, rep] of MUTATORS) {
    const idxs = [];
    const g = new RegExp(re.source, 'g'); let m;
    while ((m = g.exec(code)) && idxs.length < 2) idxs.push(m.index);
    for (const at of idxs) {
      const before = code.slice(0, at), rest = code.slice(at);
      const mutated = before + rest.replace(re, rep);
      if (mutated === code) continue;
      try { vetCode(mutated); } catch { continue; }
      const f = writeAppFile(path.join(dir, `v${version}-m${++n}`), mutated);
      let caught = null;
      try { const g2 = await gate({ appFile: f, cases, mold, productId, version }); caught = g2.results.filter((r) => !r.pass).map((r) => r.id); }
      catch (e) { caught = [`load failed: ${e.message.slice(0, 80)}`]; }
      out.push({ mutant: n, change: `${re.source} -> ${typeof rep === 'string' ? rep : 'n+1'}`, line: before.split('\n').length, caught_by: caught, caught: caught.length > 0 });
      if (n >= 14) break;
    }
    if (n >= 14) break;
  }
  const rec = { product: productId, version, at: new Date().toISOString(), mutants: out.length, caught: out.filter((x) => x.caught).length, details: out };
  fs.mkdirSync(path.join(DATA, 'holdout', productId), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'holdout', productId, `mutation-v${version}.json`), JSON.stringify(rec, null, 1));
  log('ledger/gate.jsonl', { product: productId, version, step: 'mutation', mutants: rec.mutants, caught: rec.caught });
  return rec;
}
