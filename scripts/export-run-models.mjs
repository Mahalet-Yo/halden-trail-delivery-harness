// Splits the harness's per-call model log (data/ledger/models.jsonl, not committed) into one
// committed file per Larkspur run: ledger/larkspur-run<N>/models.jsonl.
// Run windows come from the "new run" lines of the committed ledger/larkspur-orders.jsonl:
// a call belongs to the run whose start is the latest one at or before the call's timestamp.
// Only calls tagged product "larkspur-pantry-app" are kept (rehearsals on the fake worlds are not).
// Usage: node scripts/export-run-models.mjs
import fs from 'node:fs';

const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

const starts = lines('ledger/larkspur-orders.jsonl')
  .filter((o) => /^new run /.test(o.note || ''))
  .map((o, i) => ({ n: i + 1, at: o.at, run_id: o.note.match(/^new run (\S+):/)[1] }));

const byRun = new Map();
for (const c of lines('data/ledger/models.jsonl')) {
  if (c.product !== 'larkspur-pantry-app') continue;
  const run = starts.filter((s) => s.at <= c.at).pop();
  if (!run) continue;
  if (!byRun.has(run.n)) byRun.set(run.n, []);
  byRun.get(run.n).push({ run_id: run.run_id, ...c });
}
for (const [n, calls] of byRun) {
  const dir = `ledger/larkspur-run${n}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/models.jsonl`, calls.map((c) => JSON.stringify(c)).join('\n') + '\n');
  console.log(`run ${n} (${calls[0].run_id}): ${calls.length} calls -> ${dir}/models.jsonl`);
}
