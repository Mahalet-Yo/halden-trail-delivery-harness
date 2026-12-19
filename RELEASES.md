# Releases

There are two kinds of release:
- **harness** releases, which are commits in this repository;
- **product** releases, which are versions the harness built and made live in a product's own repository.

Product commit ids are listed only where a log file records them.

## Harness

| Version | Commit | Date (local, +0300) | What changed |
|---|---|---|---|
| 0.1.0 | `d4aa473` | 2026-12-15 11:54 | Interim harness: front door, hand-written refund desk, holdout checks, fake-world sim |
| interim fixes | `df2515f` … `f3b0587` | 2026-12-15 15:53–19:02 | Standard Webhooks, relay transport, cents, the real Halden world's result shapes, clean state per run (the cause of run 2's loss) |
| general pipeline | `385ea35` | 2026-12-16 22:54 | Model client, discovery, mold, builder, examiner, gate |
| free-tier models | `cd026ad` | 2026-12-16 23:06 | NVIDIA as the default provider; [model trial](ledger/model-trial.md) |
| sandbox | `c292c81` | 2026-12-16 23:13 | Dockerfile, `SIMHOURS_GIT_REMOTE` homes, reasoning per role |
| gate hardening | `8d5a565` … `9ff5afa` | 2026-12-16 23:35 – 2026-12-17 10:47 | Decision-only grading, batched examiner, sound checks, keep-awake, referee, best attempt, date helpers |
| streaming | `5813f4e` | 2026-12-17 10:59 | Model answers streamed; Node's fetch gave up after 300 s without headers |
| approval follow-ups | `b9df29c`, `6893a39` | 2026-12-17 11:38, 11:58 | Follow-up checks on real approval requests; `io.resume` |
| rehearsal 13 | `247c65c` | 2026-12-17 12:14 | Evidence for 24 / 24 on an unseen client |
| OpenRouter | `52add99`, `b736cef` | 2026-12-18 11:12, 11:37 | Course OpenRouter key with real cost per call; keep building through the 2-hour window |
| Larkspur run 1 fixes | `ce2a9e5`, `44a5ee7` | 2026-12-18 22:21, 23:43 | Real result shapes recorded, safe money gate, same-run retry, change-order rollback |
| provider fallback | `8d59dd0` … `6653b9f` | 2026-12-19 00:23–01:58 | Switch to NVIDIA when OpenRouter credit runs out; retry a new order while the world does not answer |
| before run 4 | `866a4e0`, `f235835`, `a165d09` | 2026-12-19 11:47–14:10 | Approval limits scoped by rule, missing-id lookup, reply by the platform deadline, standard discovery questions |
| **served the marked run (run 4)** | `a165d09`, then `5f3290a`, `ea5306f`, `859d8a0` loaded by restarts | 2026-12-19 14:10–15:49 | Run 4 started on `a165d09`. The three later commits were loaded live during the run: [RESULTS.md](RESULTS.md) §1 |
| after run 4 | `be7e6c8` … `c622116` | 2026-12-19 16:08–19:09 | Auto-approve under the limit, loose item names, refunds must be a price on the order, never fix a sampled value, 429 throttle, load apps by content, no money on messages with embedded instructions |
| model reasoning switch | `ef2c556` | 2026-12-19 19:33 | `MODEL_NO_THINK` turns reasoning off when a model spends its whole budget thinking (run 7) |

The full list is in `git log`. Each commit message names the problem it fixed.

## Products

### Interim: Halden Trail refund desk (Sim Hours, run 3)

| Version | Made live | Served | Source |
|---|---|---|---|
| 1.0.0 | at the start of the run | 24 deliveries | [deliveries/interim-run3-halden-trail.jsonl](deliveries/interim-run3-halden-trail.jsonl), field `served_by_version` |
| 2.0.0 (change order) | mid-run, beside v1 | 23 deliveries | same file |

The product repository for this run stayed local (`data/products/`). Its commit ids are not exported.

### Rehearsal 13: Fernhill tool library (our own fake world)

From [ledger/rehearsals/r13/product-repo-log.txt](ledger/rehearsals/r13/product-repo-log.txt). Every commit's author is `delivery-harness`.

| Version | Mold commit | App commit | Gate | Issue closed |
|---|---|---|---|---|
| 1.0.0 (order L1) | `7430c6a` | `4c01e49` | 17 / 18, 0 money failures | `5118aba` (#1) |
| 2.0.0 (change L2) | `1d01a57` | `46f1f51` | 12 / 13, 0 money failures | `61c211f` (#2) |

### Week 2 final: Larkspur Pantry

Marked run: run 4. The product repository stayed local (`data/products/larkspur-pantry-app`, author `delivery-harness`); the scenario gave no remote to push it to. Its full history is committed as a git bundle, so the hashes below can be checked: `git clone -b main ledger/larkspur-product-repo.bundle larkspur-product`. Run 4's six commits, with their `Refs #<issue> · run <run_id>` lines, are also in [ledger/larkspur-run4/product-repo-log.txt](ledger/larkspur-run4/product-repo-log.txt). Each release is joined to the ledger by its `deploy` record in [ledger/larkspur-run4/stages.jsonl](ledger/larkspur-run4/stages.jsonl), which names the run, order, version, app commit and mold commit. The full trace is in [ledger/larkspur-run4/README.md](ledger/larkspur-run4/README.md).

| Version | Mold commit | App commit | Gate | Issue closed | Served |
|---|---|---|---|---|---|
| 1.0.0 (order larkspur-order-1) | `e19adcc` (11:35 UTC) | `027e226` (11:54 UTC) | 7 / 19, no unsafe money failure | `72c4b1a` (#7) | 280 deliveries |
| 2.0.0 (change larkspur-change-1) | `55a8727` (12:21 UTC) | `148a585` (12:42 UTC) | 13 / 24, no unsafe money failure | `02ef9c1` (#8) | 28 deliveries |

Sources: the product repository (bundle above), [ledger/larkspur-run4/stages.jsonl](ledger/larkspur-run4/stages.jsonl), and [deliveries/larkspur-run4.jsonl](deliveries/larkspur-run4.jsonl) field `served_by_version`. Neither version passed the gate outright. After three attempts each, the harness released the best attempt, because after run 1 the rule became: block a release only on an unsafe money failure, since a partly right app answers more tickets than no app. The attempts are in [ledger/larkspur-run4/gate.jsonl](ledger/larkspur-run4/gate.jsonl). Run 5's live app was hand-patched during the relay outage. That run is not the marked one, and the original file is kept beside the patched one.
