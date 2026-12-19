// Rebuilds the cost ledger per run and per stage from committed files only:
//   input:  ledger/larkspur-run<N>/models.jsonl (one line per model call, with stage, role, tokens, cost_usd)
//   output: ledger/cost-by-stage.csv and ledger/cost-rates.csv
// billed_usd   = the sum of cost_usd the provider reported (OpenRouter). NVIDIA's free endpoint reports no cost, so it is 0 there.
// estimated_usd = tokens priced at per-model rates fitted (least squares, input and output rate) to every call
//                 that has a reported cost. It is an estimate of what the call would have cost on OpenRouter,
//                 not money spent. Runs 3, 4 and most of 7 ran on NVIDIA, so for them only the estimate exists.
// Usage: node scripts/cost-ledger.mjs
import fs from 'node:fs';

const family = (m = '') => (/ultra/.test(m) ? 'nemotron-ultra-550b' : /super/.test(m) ? 'nemotron-super-120b' : /lightning/.test(m) ? 'nemotron-lightning-30b' : m);
const runs = fs.readdirSync('ledger').map((d) => d.match(/^larkspur-run(\d+)$/)).filter(Boolean).map((m) => +m[1]).sort((a, b) => a - b)
  .filter((n) => fs.existsSync(`ledger/larkspur-run${n}/models.jsonl`));
const calls = runs.flatMap((n) => fs.readFileSync(`ledger/larkspur-run${n}/models.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => ({ run: n, ...JSON.parse(l) })));

// Fit cost = a*tokens_in + b*tokens_out per model family over the priced calls.
const rates = {};
for (const fam of new Set(calls.map((c) => family(c.model)))) {
  const p = calls.filter((c) => family(c.model) === fam && typeof c.cost_usd === 'number' && c.cost_usd > 0);
  let sxx = 0, sxy = 0, syy = 0, sxc = 0, syc = 0;
  for (const c of p) { const x = c.tokens_in, y = c.tokens_out; sxx += x * x; sxy += x * y; syy += y * y; sxc += x * c.cost_usd; syc += y * c.cost_usd; }
  const det = sxx * syy - sxy * sxy;
  if (p.length >= 2 && det) rates[fam] = { in: Math.max(0, (sxc * syy - syc * sxy) / det), out: Math.max(0, (syc * sxx - sxc * sxy) / det), n: p.length };
}

const key = (c) => [c.run, c.stage || '(none)', c.role || '(none)', /OpenRouter/i.test(c.from || '') ? 'openrouter' : /NVIDIA/i.test(c.from || '') ? 'nvidia' : '(none)', family(c.model)].join(',');
const rows = new Map();
for (const c of calls) {
  const k = key(c);
  const r = rows.get(k) || { calls: 0, failed: 0, tin: 0, tout: 0, billed: 0, est: 0 };
  const rate = rates[family(c.model)];
  r.calls++; if (c.ok === false || c.error) r.failed++;
  r.tin += c.tokens_in || 0; r.tout += c.tokens_out || 0;
  r.billed += typeof c.cost_usd === 'number' ? c.cost_usd : 0;
  r.est += rate ? (c.tokens_in || 0) * rate.in + (c.tokens_out || 0) * rate.out : 0;
  rows.set(k, r);
}
const f4 = (x) => x.toFixed(4);
const out = ['run,stage,role,provider,model,calls,failed_calls,tokens_in,tokens_out,billed_usd,estimated_usd'];
for (const [k, r] of [...rows].sort()) out.push(`${k},${r.calls},${r.failed},${r.tin},${r.tout},${f4(r.billed)},${f4(r.est)}`);
fs.writeFileSync('ledger/cost-by-stage.csv', out.join('\n') + '\n');
fs.writeFileSync('ledger/cost-rates.csv', ['model,usd_per_million_in,usd_per_million_out,priced_calls_fitted', ...Object.entries(rates).map(([m, r]) => `${m},${(r.in * 1e6).toFixed(3)},${(r.out * 1e6).toFixed(3)},${r.n}`)].join('\n') + '\n');

console.log('Fitted rates (USD per million tokens):');
for (const [m, r] of Object.entries(rates)) console.log(`  ${m}: in ${(r.in * 1e6).toFixed(3)}, out ${(r.out * 1e6).toFixed(3)} (from ${r.n} priced calls)`);
console.log('\nrun  calls  billed_usd  estimated_usd');
for (const n of runs) {
  const rs = [...rows].filter(([k]) => k.startsWith(`${n},`)).map(([, r]) => r);
  const s = (f) => rs.reduce((a, r) => a + r[f], 0);
  console.log(`${String(n).padEnd(4)} ${String(s('calls')).padStart(5)}  ${f4(s('billed')).padStart(10)}  ${f4(s('est')).padStart(13)}`);
}
