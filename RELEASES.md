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
| final | pending | | The commit that served the marked Larkspur Pantry run is recorded here after the run |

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

Pending. The product versions, commit ids and `repo_url` will be added here after the run.
