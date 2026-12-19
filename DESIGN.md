# Design

This harness takes an order from a client it has never seen, builds a product for that client, and runs it through the shift.
It lets models write code, but it does not trust that code with anything it can't take back.
Every figure quoted about how it performed is in [RESULTS.md](RESULTS.md), and each one points to a file under `ledger/`, `conversations/` or `deliveries/`.

## The one decision everything rests on

**The model decides, but only the runtime can act, and the runtime holds every guard that would cost money if it were wrong.**

The builder model writes `app.mjs` from the mold. That code reaches the world only through the `io` object in [src/runtime.js](src/runtime.js). Five guards in that object don't depend on the generated code being right:

| Guard | What it stops | Where |
|---|---|---|
| Tool allow-list from the mold | A call to a tool the client never agreed to | `io.read`, `io.act` |
| Idempotency key built from the action, not the request | Paying twice when a delivery is re-sent under a new id, or retried after a 503 | `io.act`: `product:tool:sha(business key or canonical args)` |
| Approval limit | A charge above the limit with no matching approved decision | `io.act` for tools marked `moves_money` |
| Free text read as data | A customer message that tries to instruct the software | `io.extract` / `io.signals`: fixed fields, cached by text hash |
| Code vetting | Generated code that imports, reads the environment or calls the network | `vetCode` before load |
| Approval redirect | Generated code that calls the approval tool itself and skips the stored resume step | `io.act` on the approval tool goes through `io.requestApproval`, which keeps the app's own fields and stores what to do once someone decides |

The runtime also gives the app `io.date` and `io.daysBetween`, so every date rule counts days the same way. Rehearsal 11 lost a check to generated code that built a date by gluing `T00:00:00` onto a timestamp.

**How this serves the brief:** the brief pays for correct outcomes and disqualifies anything fabricated or unsafe. A model can misread a rule, and the gate below catches most of those misreadings. A misreading that moves money twice, or past a limit, can't be undone, so those cases are blocked in code that the model never writes.

## Pipeline

```
order ──► analyse ──► plan ──► examine ──► implement ⇄ evaluate ──► deploy ──► serve
          discovery   mold     holdout     builder     gate +        beside,    runtime
          (people,    (rules   checks      writes      mutants       switch     guards
          docs,       + source,(examiner   app.mjs
          probes)     defaults)model)
```

1. **Analyse** ([src/discover.js](src/discover.js)). The harness reads `view`, the tool catalog and any document tools. It makes read-only probe calls on the practice copy so the builder sees real data shapes. If the analyst plans no probes, it calls the read tools that need no arguments and follows the ids they return. It asks questions in two rounds: targeted questions first, then follow-ups on gaps and conflicts, staying under the world's 60-question cap. Every question and answer is logged to `conversations/`.
2. **Plan.** The analyst compiles a **mold**: purpose, delivery kinds with their exact event names, tools (with money tools and their units), the approval rule, signals read from free text, rules (each with id, source and confidence), handoffs, replies, statuses and money units. Anything nobody answered goes under `defaults` with the reason it is the safe choice.
3. **Examine** ([src/examiner.js](src/examiner.js)). A different model from the builder writes checks from the mold's rules, four rules per batch, with the batches running in parallel and one extra batch for cross-cutting cases. It never sees the code. The checks are stored outside the product repo, in this harness's working directory at `data/holdout/<product>/checks-v<version>.json`, with planted-bug mutants under `mutants/`. `data/` is not committed, and each new run overwrites the files, so the repository keeps the gate results instead: per-attempt pass counts, failed check ids and mutation scores, written while running to `data/ledger/gate.jsonl` and exported per run as `ledger/<run>/gate.jsonl` (rehearsal 13: [ledger/rehearsals/r13/](ledger/rehearsals/r13/), which also keeps its check files; Larkspur run 4: [ledger/larkspur-run4/](ledger/larkspur-run4/)). Run 4's check files were overwritten by later runs, so its gate log keeps only the failed checks with their rule ids. A full Larkspur check file, with the rule ids each check covers, is kept from run 7: [ledger/larkspur-run7/checks-v1.0.0.json](ledger/larkspur-run7/checks-v1.0.0.json). No separate checks repository is used. The examiner's configuration (model, batch size of four rules, the dropping rules) is in [src/examiner.js](src/examiner.js) and the role routing in [src/llm.js](src/llm.js). The examiner gives only decision fields (ids, amounts, statuses), so a correct app that phrases a reply differently doesn't fail. Checks that cite ids the probes never returned are dropped, and so are approval decisions tested without an approval request first. Records a check needs but didn't supply are filled from the probe data.
4. **Implement** ([src/build.js](src/build.js)). The builder writes `app.mjs` against a fixed `io` API. Every builder prompt is saved word for word while running (under `data/ledger/prompts/`). The committed copies show that the checks never reach the builder: Larkspur run 4's six builder prompts are in [ledger/larkspur-run4/prompts/](ledger/larkspur-run4/prompts/), and rehearsal 13's are in [ledger/rehearsals/r13/prompts/](ledger/rehearsals/r13/prompts/). When the gate fails, the builder is told only which rule ids failed and the kind of failure (wrong status, missing call, forbidden call). It never sees the values. It gets its best attempt so far back to fix, and the harness keeps the best attempt (fewest money failures, then the most passes), not the last.
5. **Evaluate.**
   - The gate runs every check with recorded tools. Checks that move money run twice, and the second run may not add a payment.
   - Release needs **every money check to pass** and at least 85% overall (`GATE_MIN`).
   - **Referee.** When the gate fails, the analyst model (reasoning on) reads each failed check against the mold and rules it `app_wrong` or `check_wrong`, citing a rule. A check ruled wrong is marked `disputed` in the checks file, logged (exported per run as `ledger/<run>/referee.jsonl`, e.g. [ledger/larkspur-run4/referee.jsonl](ledger/larkspur-run4/referee.jsonl)), and not scored. Without this, the examiner's impossible checks blocked correct builds. Its cost: a lenient ruling can let a real bug through. That bug still cannot get past the money guards above (see [CLAIMS.md](CLAIMS.md), gap 2).
   - **Deadline.** The product must be live within 2 hours of the run starting. The builder gets 3 attempts. If the best one still fails a money check, so that nothing could be released, it keeps trying, up to 8 attempts and only until 75 minutes after the order. In rehearsal 13, v1 went live about 9 minutes after the order.
   - **Approval follow-ups.** For every input where the app really asked for approval, the gate adds two checks with no referee: approved means the money tool runs, and rejected means it does not.
   - After release, mutation testing plants small bugs (a limit compared with `>` instead of `>=`, a flipped condition, a number off by one, an approval request dropped). It records which checks catch them, as evidence of how strong the checks are, not as a claim.
6. **Deploy and serve.**
   - **New product:** the app is committed to the product's own repo (mold, molds/, conversations/, app/, issues). Then `mark_build_complete` is called.
   - **Change order:** the analyst changes only what the change says, and marks the changed rules. The examiner writes checks for those rules; the old checks on unchanged rules stay as regression checks. The new version loads beside the old one, and traffic switches only after it passes the gate. A delivery in flight finishes on the version it started on.

## Reliability

- **`request_id` and `webhook-id`:** a repeat of either returns the first result and runs nothing again ([src/frontdoor.js](src/frontdoor.js), [src/harness.js](src/harness.js)).
- **Approvals:** a decision is acted on once per approval id, under a lock, by the version that asked. It arrives by webhook, relay item or polling, whichever comes first, and the rest are no-ops.
- **New runs:** a new `run_id` archives the previous run's state, so ids reused across runs can't answer from an old run. This was learned from losing run 2 of the interim.
- **Tool errors and timeouts:**
  - 503s and timeouts are retried with backoff.
  - If a delivery is still unfinished after its 50 s budget, the harness answers `deferred` and keeps working.
  - A safety refusal answers `deferred` with the reason ("stopped safely"); the harness never guesses.
- **Long model calls** ([src/llm.js](src/llm.js)):
  - answers are streamed, because Node's `fetch` gives up after 300 s without response headers, and a reasoning model can think for longer than that;
  - a wall-clock watchdog aborts a call past its time limit, which scales with the tokens allowed;
  - an answer cut off at its token limit is retried with "answer more briefly", never used as it is.
- **The host stays awake.** On this laptop, Windows Modern Standby put the machine to sleep when the screen turned off, which killed rehearsals 4–6. `start.ps1` and the rehearsal script hold the system and the display awake for as long as they run.
- **Budget and kill switch** ([src/llm.js](src/llm.js)):
  - every model call is logged with tokens and time;
  - calls stop at 90% of `SIMHOURS_BUDGET_USD`, at a call cap, or when `KILL_SWITCH` is set;
  - cost is recorded as `null` when the service doesn't report it, and never estimated.

## Models

There are four roles: analyst, builder, examiner and reader. The examiner is deliberately a different model from the builder, so a misreading the builder makes isn't graded by a model likely to make the same one. Models come from, in priority order:
1. the order's `model_gateway`;
2. `SIMHOURS_MODEL_*`, if a sandbox provides models;
3. the operator's `.env`.

On the course's OpenRouter key ($3 limit), the Nemotron models tested in rehearsal 13 are pinned per role, with no automatic pick: there, the "strongest" model would be Opus or GPT-5.5, at about $2–3 per build, so one build would spend the whole key. Rehearsal 13's tokens (146k in, 74k out) price at roughly $0.10–0.20 per run on the pinned models. OpenRouter reports each call's cost, so the ledger records spend instead of `null`. When no model names are given anywhere else, the harness reads the service's model list and picks per role. It takes the strongest for analyst and builder, a different family for the examiner where one exists, and the smallest for the reader. The pick is logged. Reasoning is on only for the builder, the mold (plan stage) and the referee. The examiner runs without it: with reasoning on, its answers were cut off at 11k–18k tokens. Reading a message and listing questions also run without it. That trade-off is measured in `ledger/model-trial.md`.

## Hosting and the container image

The Friday submission is hosted like the interim: the harness runs on our machine (`start.ps1`) and connects out to Sim Hours over Relay, so it needs no public address. No sandbox is provided. The container image below is kept, and was checked on 2026-12-17 ([ledger/sandbox-check.md](ledger/sandbox-check.md)), as a second way to run the same code.

[Dockerfile](Dockerfile): linux/amd64, node:22-slim plus git, running as a non-root user. The entrypoint serves the front door on `$PORT`.
- No credentials are in the image; [.dockerignore](.dockerignore) excludes `.env` and all run data.
- Working files go to `SIMHOURS_WORKDIR`.
- Product repos are pushed to `SIMHOURS_GIT_REMOTE` (`<remote>/<product>.git`, or the remote with `{product}` replaced).
- Credentials in a remote URL are masked in every log and release record.

## What the gate actually tests

The gate has a stated threshold and a weaker release condition. They are different, and every release below the threshold is recorded.
- **Stated threshold**, `verdict()` in [src/examiner.js](src/examiner.js) line 262: every money check passes and at least 85% of all checks pass (`GATE_MIN`).
- **Release condition**, `releasable()` in [src/generic.js](src/generic.js) line 24, after `MAX_BUILDS` (3) attempts. The best attempt is released if it has no *unsafe* money failure (paid where it must not, or paid the wrong amount) and at least one check passed. A missed payment (`money_missed`) does not block it. In Larkspur run 4, v1.0.0 was released at 7 of 19 (37%) and v2.0.0 at 13 of 24 (54%). The release is written to the error log ([ledger/larkspur-run4/gate-release.jsonl](ledger/larkspur-run4/gate-release.jsonl)), and the product commit message carries the gate score.
- **Why the condition is weaker.** The tutor required a live product within 2 hours of the order. A release that can only fail by not doing something, with the money guards still on, was judged better than no product. Its cost: a released app can fail most of the client's rules, as run 4's outcome score (45) shows.
- **A rule with no check cannot fail the gate.** The examiner is *asked* to cover every rule ([src/examiner.js](src/examiner.js) line 96), but no code checks that it did. In run 7, 38 checks covered 19 of the 22 rules; R1, R4 and R14 had none. A rule nobody mentioned in discovery is not in the mold at all, so it cannot have a check. Such rules are protected only by the runtime guards, which apply to every delivery whatever the checks say: price, approval limit, once-per-run payment and injection taint ([src/runtime.js](src/runtime.js)).

A worked example from run 4, R4 from conversation to the failed checks, is in [ledger/larkspur-run4/README.md](ledger/larkspur-run4/README.md).

## During a switch (for the client's operators)

What a client's operator can expect while a new version goes live:
- **No downtime.** The new version is built, gated and loaded beside the old one. The switch is one assignment, `product.live = version` ([src/generic.js](src/generic.js) line 204), made only once the new version has loaded. If it fails to load, the old version stays live.
- **Every delivery finishes on the version it started on.** A delivery reads `product.live` once, at its start ([src/harness.js](src/harness.js) line 382), and its reply carries `served_by_version`. So a request in flight at the moment of the switch is answered by the old version, and one that arrives a moment later by the new one. In run 4, LR-184 started 11 s before the switch and finished on v1.0.0. LR-185 started 7 s after it and was served by v2.0.0 ([deliveries/larkspur-run4.jsonl](deliveries/larkspur-run4.jsonl)).
- **A delivery that takes longer than the deadline still finishes on its version.** It answers "accepted; still working" and completes in the background.
- **Repeats are answered once.** The same `request_id` gets the stored result, or joins the delivery already running ([src/harness.js](src/harness.js) lines 364–371). Payments carry idempotency keys, so a repeat cannot pay twice.
- **The switch is recorded** in `ledger/<run>/stages.jsonl` (`outcome: switched`, from, to, commit) and closes the change issue.
- **Rollback** is the same assignment back to the old version, used when a change order is retried ([src/harness.js](src/harness.js) line 230).
- **What is not handled.** A request that started on the old version and needs an approval that arrives after the switch is resumed on the version that asked for it. There is no way to drain the old version first, and nothing warns the operator before a switch.

## Known limits

These are disclosed here and in [CLAIMS.md](CLAIMS.md):
- Event names are mapped by shared words when the world's names differ from the mold's. A world whose names share no words with what discovery learned falls through to `rejected`.
- The examiner's checks are only as complete as the mold. A rule nobody mentioned in discovery is neither built nor checked. It shows up in the mold only as a default.
- The referee is a model and can rule a real failure `check_wrong`.
- Both rehearsal worlds were written by us; see [RESULTS.md](RESULTS.md) for what was tested where.
- Mutation testing samples at most 14 mutants per version. A surviving mutant is reported, not fixed automatically.
