# Sim Hours scores (transcribed)

The scores Sim Hours reported for our runs, copied from its scoring messages. These figures come from Sim Hours, not from our logs. We keep them here so that RESULTS.md can point at a file. The Friday entries are added after the runs.

## Week 2 interim: Halden Trail refund desk

| Run | When (UTC) | Score reported | Our log of the run |
|---|---|---|---|
| Run 1 | 2026-12-15 14:17 | 72 | the 14:17–14:42 lines of `data/deliveries.jsonl` (70 deliveries; not exported) |
| Run 2 | 2026-12-15, between runs 1 and 3 | none: the run was lost | no new order or delivery lines. Sim Hours reused run 1's order and ticket ids, so the harness returned run 1's stored results and did nothing new. Fixed in commit f3b0587 (`startRun` archives state when a new `run_id` arrives). |
| Run 3 | 2026-12-15 16:53 | 97 (marked run) | [deliveries/interim-run3-halden-trail.jsonl](../deliveries/interim-run3-halden-trail.jsonl), [conversations/interim-run3-halden-trail.jsonl](../conversations/interim-run3-halden-trail.jsonl) |

Interim grade message (final, after a correction to End to end):

> End to end 5 of 5; Results on the solved case 4.85 of 5; Interview (Understanding): 3 of 5 points. Mark: 85.67 %.

The first version of that message reported End to end as 0 of 5 (Mark 52.33 %). We checked that run 3 answered every delivery inside its budget, and the grade was then corrected to 5 of 5.

The interview feedback asked for "the reasoning behind one specific workflow decision and how it serves the brief". [DESIGN.md](../DESIGN.md) opens with that decision.

## Week 2 final

| Run | When (UTC) | Score reported | Our log of the run |
|---|---|---|---|
| Friday run 1 | 2026-12-18 | pending | pending |
| Friday run 2 | 2026-12-18 | pending | pending |
| Sandbox run | | pending | pending |
