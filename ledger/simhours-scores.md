# Sim Hours scores (transcribed)

The scores Sim Hours reported for our runs, copied from its scoring messages. These figures come from Sim Hours, not from our logs. We keep them here so that RESULTS.md can point at a file. The Friday entries are added after the runs.

## Week 2 interim: Halden Trail refund desk

| Run | When (UTC) | Score reported | Our log of the run |
|---|---|---|---|
| Run 1 | 2026-12-15 14:17 | 72 | [deliveries/interim-run1-halden-trail.jsonl](../deliveries/interim-run1-halden-trail.jsonl) (70 deliveries, 14:17–14:42) |
| Run 2 | 2026-12-15, between runs 1 and 3 | none: the run was lost | no new order or delivery lines. Sim Hours reused run 1's order and ticket ids, so the harness returned run 1's stored results and did nothing new. Fixed in commit f3b0587 (`startRun` archives state when a new `run_id` arrives). |
| Run 3 | 2026-12-15 16:53 | 97 (marked run) | [deliveries/interim-run3-halden-trail.jsonl](../deliveries/interim-run3-halden-trail.jsonl), [conversations/interim-run3-halden-trail.jsonl](../conversations/interim-run3-halden-trail.jsonl) |

Interim grade message (final, after a correction to End to end):

> End to end 5 of 5; Results on the solved case 4.85 of 5; Interview (Understanding): 3 of 5 points. Mark: 85.67 %.

The first version of that message reported End to end as 0 of 5 (Mark 52.33 %). We checked that run 3 answered every delivery inside its budget, and the grade was then corrected to 5 of 5.

The interview feedback asked for "the reasoning behind one specific workflow decision and how it serves the brief". [DESIGN.md](../DESIGN.md) opens with that decision.

## Week 2 final: Larkspur Pantry

Submitted like the interim: one run is marked as the submission. The scenario allowed 9 attempts (raised from 5, then 6, during the run window); the best run counts. **Marked run: run 4, score 76.** The no-app baseline was 46 and the reference app 100.

| Run | Run id | When (UTC) | Score | outcome | safety | discovery | exactly once | availability | change | consistency |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 01a28a61-0f91-733a-bf85-a70cbcfc25ac | 2026-12-18 18:19 | 61 | 7 (3/42) | 100 | 57 (4/7) | 100 | 98 | 50 | 100 |
| 2 | 01a28b16-d98f-7024-bc1d-066428c45137 | 2026-12-18 21:37 | none | | | | | | | |
| 3 | 01a28d56-dfc4-7042-91d8-353c4f901840 | 2026-12-19 08:09 | 51 | 7 (3/42) | 100 | 57 (4/7) | 100 | 49 (149/304) | 38 | 25 |
| **4** | **01a28e01-d408-72d4-8ad6-780cafb77ff3** | **2026-12-19 11:15** | **76** | **45 (19/42)** | **100** | **71 (5/7)** | **99 (308/312)** | **98** | **67** | **100** |
| 5 | 01a28e89-2a5f-7235-baed-f8bebb53d490 | 2026-12-19 13:41 | 41 | 0 (0/42) | 100 | 57 (4/7) | 100 | 11 (32/304) | 0 | 25 (1/4) |
| 6 | 01a28ed4-24a7-7155-a429-449034106a23 | 2026-12-19 15:03 | 69 | 60 (25/42) | 50 | 71 (5/7) | 100 | 78 | 80 | 92 |
| 7 | 01a28f13-d6af-74b4-98dd-8db240dda972 | 2026-12-19 16:12 | none: no version released (order failed 17:53) | | | | | | | |

Cost was "not measured" on every run: the scenario offered no model gateway, so the harness used its own model keys.

What each run's number says about the platform, not only the harness. World and relay call results per 10 minutes, for every run, are in [larkspur-world-health.csv](larkspur-world-health.csv). In that file, the relay rows count only failed relay calls, because successful polls are not logged. A relay timeout can also be an idle long-poll with nothing to deliver. The harness's order notes, including every retry, are in [larkspur-orders.jsonl](larkspur-orders.jsonl).
- **Run 2:** the world MCP answered neither token for the whole run, so no product was built. The harness retried the order 29 times (21:47–22:57) and then stopped.
- **Run 3:** the world and the relay returned 502/503 from 08:51 to 09:19 and again around 09:45. That is most of the availability and consistency loss.
- **Run 5:** from 13:47 the relay answered every reply and poll with 503 "server is busy". The debrief lists three `fault.injected` events; we cannot tell which 503s were injected faults and which were overload. Availability fell to 11 and outcome to 0.
- **Run 6:** a storm of 429 `rate_limited` answers from 15:10 to 15:26.
- **Run 7:** our own model provider failed first (OpenRouter credit spent, HTTP 402; NVIDIA's largest model returned HTTP 400). From 16:34 the world timed out or returned HTTP 500/503, and no world call succeeded after 16:43. We reported this to the tutor.

Run 4's two duplicate side effects (LKO-1 and LKO-18, refunded twice at 12:47) were ours: an operator redo of approvals plus a re-delivery under v2. [RELEASES.md](../RELEASES.md) and [CLAIMS.md](../CLAIMS.md) give the details.
