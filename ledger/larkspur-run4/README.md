# Run 4 evidence walkthrough

Run `01a28e01-d408-72d4-8ad6-780cafb77ff3` (Larkspur Pantry, 2026-12-19 11:15–13:13 UTC), the marked run. Every step below names the committed file, and the line in it, where it can be checked. Where a step rests on our own logs rather than on Sim Hours' records, it says so.

Files in this folder:

| File | What it is |
|---|---|
| [stages.jsonl](stages.jsonl) | the harness's stage log: discovery rounds, and the `deploy` records that join run, order, version, app commit and mold commit |
| [gate.jsonl](gate.jsonl) | one line per build attempt: checks passed and total, money failures, failed check ids with the rule ids they test; plus the mutation results |
| [gate-release.jsonl](gate-release.jsonl) | the record written when a build was released below the gate threshold |
| [referee.jsonl](referee.jsonl) | the referee's ruling on each failed check |
| [models.jsonl](models.jsonl) | one line per model call: stage, role, model, provider, tokens, time, cost |
| [molds/](molds/) | the v1.0.0 and v2.0.0 molds |
| [prompts/](prompts/) | the six builder prompts word for word (three attempts per version). None contains a check, only failed rule ids and failure kinds |
| [product-repo-log.txt](product-repo-log.txt) | run 4's six product commits, with full messages |
| [issues.json](issues.json) | product issues #7 (build v1.0.0) and #8 (change to v2.0.0), with their closing comments |
| [../larkspur-product-repo.bundle](../larkspur-product-repo.bundle) | the whole Larkspur product repo (all runs). The product repo was never pushed to a remote, so this is how to check the commit hashes: `git clone -b main ledger/larkspur-product-repo.bundle larkspur-product` |

The conversations are in [../../conversations/larkspur-run4.jsonl](../../conversations/larkspur-run4.jsonl) and the deliveries in [../../deliveries/larkspur-run4.jsonl](../../deliveries/larkspur-run4.jsonl).

## 1. One rule from conversation to check: R4, the approval limit

| Step | Record | Where |
|---|---|---|
| The harness asks | "What is the approval channel and who is the approver for refunds and credits above the threshold?" to Aoife, 11:32:26 | [conversations/larkspur-run4.jsonl](../../conversations/larkspur-run4.jsonl) line 64 |
| The person answers | "Refunds of €300.00 or more need my approval in #accounts before money moves." | same line, field `answer` |
| The mold records the rule | R4: "Refunds or credits of €300.00 (30000 cents) or more require Aoife's approval in #accounts before money moves." `source: aoife`, `confidence: confirmed`; and `approvals.required_above: 300`, `inclusive_limit_needs_approval: true`, `channel: accounts` | [molds/mold-v1.0.0.json](molds/mold-v1.0.0.json), `rules[3]` and `approvals` |
| Why the mold chose what it chose | every rule carries `source` (who said it) and `confidence`; every choice the people did not settle is in `defaults[]` with a `reason`, and every judgement call in `decisions[]` with a `why`; what is still unknown is in `open_questions[]` | same file |
| The examiner tests it | checks C5 (exactly 30000 cents: must ask for approval), C7 (29900: must refund without approval), C8 (30000 credit: must ask), C17 (40000, after approval: must refund) | [gate.jsonl](gate.jsonl), v1.0.0 attempt 2, `failed[]` entries with `rules: ["R4", …]` |
| The result | all four failed in the released attempt (C7 is counted as a missed refund, not an unsafe one) | same line |
| What still holds at serve time | the runtime refuses any payment at or above `required_above` without an approval, whatever the app's code does | [src/runtime.js](../../src/runtime.js) lines 222–225 (the limit is read at line 54) |

**What the harness requests and what it validates.** Discovery *asks* for exact numbers and boundaries ([src/discover.js](../../src/discover.js) line 184), and the examiner's prompt *asks* it to cover every rule on both sides of each boundary ([src/examiner.js](../../src/examiner.js) line 96). Nothing in the code checks either request was met:
- The mold is not checked against the transcript. `source` names the person, but no code confirms they said it. The trace above was checked by hand.
- No code checks that every rule has a check. In run 7, the one Larkspur run whose full check file survives, 38 checks covered 19 of 22 rules. R1, R4 and R14 had none ([../larkspur-run7/checks-v1.0.0.json](../larkspur-run7/checks-v1.0.0.json) against [../larkspur-run7/mold-v1.0.0.json](../larkspur-run7/mold-v1.0.0.json)). For run 4, the gate log keeps only failed checks. So it shows that R1, R3–R6 and R8–R10 had checks, but not whether R2, R7 or R11 did.
- A requirement nobody mentioned never becomes a rule, so it gets no check. That is how run 4 missed hidden requirements 5 and 7.

What *is* validated is the app against the mold, by the held-out checks and the planted-bug mutants, and money at serve time, by the runtime guards.

## 2. One release from issue to delivery: v1.0.0

| Step | Record | Where |
|---|---|---|
| Issue opened | #7 "Order larkspur-order-1: build larkspur-pantry-app v1.0.0", body ends "Run 01a28e01-…. Discovery: 38 questions to 4 people.", 11:35:36 | [issues.json](issues.json) |
| Mold committed | `e19adcc`, message body `Refs #7 · run 01a28e01-d408-72d4-8ad6-780cafb77ff3` | [product-repo-log.txt](product-repo-log.txt) |
| App committed | `027e226` "app from mold (gate 7/19)", same `Refs #7 · run …` body, author `delivery-harness` | same file |
| Gate | three attempts, 5/20, 7/20 and 7/19, `released: false` on each (below the threshold); the best attempt was released by the fallback rule (part 3) | [gate.jsonl](gate.jsonl), [gate-release.jsonl](gate-release.jsonl) |
| Deploy record | `{"stage":"deploy","outcome":"live","version":"1.0.0","run_id":"01a28e01-…","order_id":"larkspur-order-1","commit":"027e2266…","mold_commit":"e19adcc9…"}` at 11:54:52 | [stages.jsonl](stages.jsonl) |
| Issue closed | `72c4b1a` "Close #7"; the issue's closing comment names `027e2266…` | [product-repo-log.txt](product-repo-log.txt), [issues.json](issues.json) |
| Deliveries | 280 records with `served_by_version: "1.0.0"` | [deliveries/larkspur-run4.jsonl](../../deliveries/larkspur-run4.jsonl) |

**How the harness enforces this identity.** The model never writes a commit, and the operator didn't either:
- [src/home.js](../../src/home.js) line 73 sets the product repo's author to `delivery-harness`.
- `commitStage` (line 147 of the same file) is the only code that commits to a product repo. It always appends `Refs #<issue> · run <run_id>` to the message.
- [src/generic.js](../../src/generic.js) lines 132 and 142 call it with the order's issue and run id.
- Line 143 writes the `deploy` record using the hash that came back from that commit. So the commit in the ledger is the same commit as in the repo, and it carries the same run id.
- The change order follows the same path (lines 187, 201 and 207): issue #8 → `55a8727` → `148a585` → the `switched` record.

**The exception.** Run 5's operator hand-patch (`d39012f`) was committed by hand. Its message says so, and it is disclosed in [RELEASES.md](../../RELEASES.md).

## 3. What the gate's release condition actually tests

- **The stated threshold** is `verdict()` in [src/examiner.js](../../src/examiner.js) line 262: every money check passes, and at least 85% of all checks pass (`GATE_MIN`).
- **The release condition** is `releasable()` in [src/generic.js](../../src/generic.js) line 24, which applies after `MAX_BUILDS` (3) attempts. It needs no *unsafe* money failure (the app paid where it must not, or paid the wrong amount) and at least one passed check.

These differ by a lot. v1.0.0 was released at 7/19 (37%), and v2.0.0 at 13/24 (54%). A missed refund (`money_missed`, like C7 above) does not block a release; only an unsafe one does. The release is logged as an error, not hidden: [gate-release.jsonl](gate-release.jsonl).

**A rule with no check is invisible to the gate.** It cannot fail, so it cannot block anything. What still protects it is the runtime: the price, approval, once-per-run and injection guards apply to every delivery whether or not a check exists.

## 4. The change-over in run 4

At 12:42:47.6, `product.live` went from 1.0.0 to 2.0.0 ([stages.jsonl](stages.jsonl), `outcome: switched`). Each delivery reads `product.live` once, when it starts ([src/harness.js](../../src/harness.js) line 382), so it finishes on that version:

| Delivery | Finished | Took | So it started | Version |
|---|---|---|---|---|
| LR-184 | 12:42:55.9 | 19.2 s | 12:42:36.7, before the switch | 1.0.0 |
| LR-185 | 12:43:01.9 | 7.4 s | 12:42:54.5, after the switch | 2.0.0 |

From [deliveries/larkspur-run4.jsonl](../../deliveries/larkspur-run4.jsonl), fields `at`, `ms` and `served_by_version`.

## 5. Cost of run 4 by stage

NVIDIA's free tier reports no cost, so run 4 has no billed figure. [scripts/cost-ledger.mjs](../../scripts/cost-ledger.mjs) prices every call's tokens at per-model rates. It fits the rates to the calls that OpenRouter did bill in other runs, and it reproduces those runs' billed totals within 14% (see [RESULTS.md](../../RESULTS.md)). These figures are an estimate, not money spent:

| Stage | Role and model | Calls | Tokens in / out | Estimated USD |
|---|---|---|---|---|
| analyse (discovery) | analyst, ultra 550B | 6 | 18,536 / 5,373 | 0.0171 |
| plan (mold) | analyst, ultra 550B | 2 | 11,620 / 17,096 | 0.0373 |
| implement | builder, ultra 550B | 6 | 90,562 / 47,899 | 0.1255 |
| evaluate (checks) | examiner, super 120B | 13 (1 failed) | 124,800 / 54,829 | 0.0409 |
| evaluate (referee) | analyst, ultra 550B | 80 | 152,133 / 130,204 | 0.3070 |
| serve (reader) | reader, lightning 30B | 60 | 22,299 / 4,630 | 0.0011 |
| **Total** | | 167 | | **0.5289** |

From [../cost-by-stage.csv](../cost-by-stage.csv), rows starting `4,`. The referee was the most expensive stage, at 58% of the estimate.
