# Halden delivery harness (TRP2 Week 2 interim)

A Factory contract v1 front door for Sim Hours that takes the Halden Trail refund-desk order through to close.
It runs on Node ≥ 20 and has no dependencies.

```
npm start            # front door on http://localhost:8787/mcp (set SIMHOURS_SECRET first)
npm run check        # holdout checks against policy v1 and v2
npm run sim          # full rehearsal against a fake Sim Hours world
```

Environment: `SIMHOURS_SECRET` (the registration secret: turns on Bearer and HMAC checks), `PORT`, `REPO_URL` (sent in `describe` and in the release record), `DATA_DIR`.

## The path of one delivery

1. Sim Hours calls `deliver` on `/mcp`. [server.js](src/server.js) checks the Bearer secret and the `X-SimHours-Signature` HMAC of `t.body` (5-minute freshness).
2. [harness.js](src/harness.js) `deliver`: if this `request_id` already has a result, it returns that result and changes nothing. Otherwise it captures the product's **live version** once, so a delivery that is in flight during a switch finishes on the version it started on. Then it runs the desk with the **app token**, within a 50 s budget. If the budget runs out it answers `deferred` and keeps working.
3. [desk.js](src/desk.js) reads the ticket and turns the text into flags ([nlu.js](src/nlu.js)). It identifies the order (R9), loads the order and the customer's 90-day returns, and matches the line or kit part. Then it calls `decide()`.
4. [policy.js](src/policy.js) `decide()` is pure code: dates, money, caps and approvals. Customer text can only set flags. It can never set an amount or an approval.
5. The desk performs the side effects. Every call has an idempotency key built from stable ids (`refund:<order>:<line>:<part>`, `reply:<ticket>:...`), so a retry, a duplicate approval or a re-sent ticket never pays twice. Above the limit it calls `teamchat_request_approval` and answers `deferred`. Later, `approval.decided` executes the stored plan once, and a duplicate `event_id` is a no-op.
6. Results and logs are written to `data/`: `deliveries.jsonl`, `world.jsonl` (every world call, plus the world's tool schemas), `ledger.jsonl` (stage runs), `orders.jsonl`, `errors.jsonl` and `state.json`. You can view them live at `GET /status?key=<secret>`.

## Orders

- **new_product**: discovery asks rosa, tomas, ivy and sam 6 questions. The answers go into a mold, `molds/<product>/mold-v1.0.0.json`, which marks each value as confirmed or default. The mold is committed to git. The holdout checks run, then the version is started and health-checked, made live, and `mark_build_complete` is called.
- **change**: the change text is parsed into mold v2.0.0 (holiday window, credit bonus, approval limit) and committed. v2 starts beside v1 and runs the holdout checks. Traffic switches only when v2 is healthy, then `report_change_live` is called. Tickets opened before the change's `virtual_now` keep v1 rules.

## Checks

[checks/holdout.js](checks/holdout.js) holds 22 checks. They are E1–E10, the change examples, and edge cases (day 30/31/61, $250 exactly, R6, R7, R11, prompt injection). The desk code never reads them. A version only goes live if they all pass.

## Known gaps (for Friday)

- No coding agents yet. The "build" configures a hand-written desk from the mold. Friday's client needs a real stage loop: agents generate the app from the mold, a separate examiner model writes the holdouts, and the ledger records per-stage token cost.
- Discovery uses fixed questions. It should generate questions from the request and follow up on gaps.
- The NLU is keyword rules. A model (via `model_gateway`) should extract the flags, while the decisions stay in code.
- Field names in the world's services are guessed and then filtered against each tool's schema. Check `data/world.jsonl` after the contract check.
- The repo and issues are not yet created under the harness's own identity (GitHub App).

## Credits

All code in this repository is mine, written with Claude Code. The policy and examples come from the TRP2 Week 2 brief.
