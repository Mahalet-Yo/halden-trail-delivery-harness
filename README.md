# Halden delivery harness (TRP2 Week 2 interim)

A Factory contract v1 front door for Sim Hours that takes the Halden Trail refund-desk order through to close.
It runs on Node ≥ 20 and has no dependencies.

```
npm start            # front door on http://localhost:8787/mcp; relay client too if SIMHOURS_RELAY_KEY is set
npm run check        # holdout checks against policy v1 and v2
npm run sim          # full rehearsal against a fake Sim Hours world
```

Environment: `SIMHOURS_RELAY_KEY` (the `swrelay.v1.…` key for the Relay transport), or `SIMHOURS_SIGNING_SECRET` (the `whsec_…` secret for the HTTPS transport). Also `PORT`, `REPO_URL` (sent in `describe` and in the release record), `DATA_DIR` and `SIMHOURS_URL`.

## The path of one delivery

1. Sim Hours calls `deliver`. Over the Relay, [relay.js](src/relay.js) takes it from `endpoint_inbox_next`, acks it, and answers with `endpoint_reply`. Over HTTPS, [server.js](src/server.js) checks the Standard Webhooks signature (`webhook-id.webhook-timestamp.body`, refused if more than 5 minutes off). A repeated `webhook-id` (or relay message) gets the first result back and nothing runs twice ([frontdoor.js](src/frontdoor.js) `once`).
2. [harness.js](src/harness.js) `deliver`: if this `request_id` already has a result, it returns that result and changes nothing. Otherwise it captures the product's **live version** once, so a delivery that is in flight during a switch finishes on the version it started on. Then it runs the desk with the **app token**, within a 50 s budget. If the budget runs out it answers `deferred` and keeps working.
3. [desk.js](src/desk.js) reads the ticket (the top-level `text` of `helpdesk_get_ticket`, plus the customer's own replies) and turns the text into flags ([nlu.js](src/nlu.js)). It identifies the order (R9), loads the order and the customer's 90-day returns, and matches the line or kit part. Then it calls `decide()`.
4. [policy.js](src/policy.js) `decide()` is pure code: dates, money, caps and approvals. Customer text can only set flags. It can never set an amount or an approval.
5. The desk performs the side effects. Every call has an idempotency key built from stable ids (`refund:<order>:<line>:<part>`, `reply:<ticket>:...`), so a retry, a duplicate approval or a re-sent ticket never pays twice. Amounts go to the world in US cents. Above the limit it calls `teamchat_request_approval` in `refund-approvals` and answers `deferred`. The decision arrives as an `approval.decided` webhook (to `/webhook`, or as a relay item). If that is lost, a poller asks `teamchat_get_approval` every 15 s. Either way the stored plan runs once: a duplicate event, or a webhook after a poll, is a no-op.
6. Results and logs are written to `data/`: `deliveries.jsonl`, `world.jsonl` (every world call, plus the world's tool schemas), `ledger.jsonl` (stage runs), `orders.jsonl`, `errors.jsonl` and `state.json`. You can view them live at `GET /status?key=<secret>`.

## Orders

- **new_product**: discovery reads `view`, asks Rosa, Tomás, Ivy and Sam 6 targeted questions plus their suggested questions, and reads the policy pages. The answers go into a mold, which marks each value as confirmed or default. The harness opens an issue in the product's home, commits the mold and a snapshot of the app code there, and runs the holdout checks. Then the version is started and health-checked, made live, `mark_build_complete` is called, and the issue is closed.
- **change**: the change text is parsed into mold v2.0.0 (holiday window, credit bonus, approval limit), with its own issue and commit. v2 starts beside v1 and runs the holdout checks. Traffic switches only when v2 is healthy, then `report_change_live` is called. Tickets opened before the change's `virtual_now` keep v1 rules.

## A home per product

Each product gets its own git repository, separate from this harness repository ([home.js](src/home.js)). It holds `mold.json`, `molds/mold-v<version>.json`, `app/` (the desk code that version runs) and issues. Every commit names its issue and the run (`Refs #2 · run <run_id>`). The holdout checks are never copied there.

The harness never uses a person's credentials.

- **Without a GitHub App** (the default), the repo stays local in `data/products/<product_id>`, the issues are kept in `ISSUES.json`, and the author is `halden-harness`.
- **With a GitHub identity of its own**, the harness creates the repo and its issues on GitHub and pushes as that identity. The release record's `repo_url` then points at that repo. If GitHub refuses (for example, an expired token), the harness logs it and keeps the repo local, so a run never stops on GitHub.

There are two ways to give the harness that identity. Use one, never your personal account.

**A. A bot account.** This is the quicker option.
1. Sign up a separate GitHub account for the harness, for example `<you>-harness-bot`. GitHub allows one free machine account per person.
2. Signed in as the bot, go to Settings → Developer settings → Personal access tokens → Fine-grained tokens. Choose All repositories, and set Administration, Contents and Issues to Read and write.
3. In `.env`, set `GH_BOT_TOKEN=<token>`. Repos are created under the bot's account. To put them in an organisation the bot belongs to, also set `GH_ORG=<organisation>`.

**B. A GitHub App.**
1. Create a free organisation on GitHub. App tokens can create repositories in an organisation, but not in a personal account.
2. Go to Settings → Developer settings → GitHub Apps → New GitHub App. Untick Webhook. Under Repository permissions, set Administration, Contents and Issues to Read and write. Create the app.
3. Generate a private key (a `.pem` file) and keep it outside this repository. Install the app on the organisation, for All repositories.
4. In `.env`, set `GH_APP_ID=<app id>`, `GH_APP_KEY_FILE=<path to .pem>` and `GH_ORG=<organisation>`.

For either option, set `GH_REPO_PRIVATE=true` if you want private repos.

## Hosting

`start.ps1` runs the harness on this machine.

- **Relay** (recommended): put `SIMHOURS_RELAY_KEY=swrelay.v1.…` in `.env`. The harness connects out to Sim Hours, so it needs no public address and no tunnel. The release leaves out `webhook_url`, and webhooks arrive as relay items.
- **HTTPS**: put `SIMHOURS_SIGNING_SECRET=whsec_…` in `.env`. `start.ps1` opens a Cloudflare quick tunnel and prints the address to register. The release's `webhook_url` is that address plus `/webhook`.

During Check contract, `world.mcp_url` is synthetic. The harness then makes no world calls and still answers all four tools.

## Checks

[checks/holdout.js](checks/holdout.js) holds 22 checks (`npm run sim` adds 33 end-to-end checks). They are E1–E10, the change examples, and edge cases (day 30/31/61, $250 exactly, R6, R7, R11, prompt injection). The desk code never reads them. A version only goes live if they all pass.

## Known gaps (for Friday)

- No coding agents yet. The "build" configures a hand-written desk from the mold. Friday's client needs a real stage loop: agents generate the app from the mold, a separate examiner model writes the holdouts, and the ledger records per-stage token cost.
- Discovery uses fixed questions. It should generate questions from the request and follow up on gaps.
- The NLU is keyword rules. A model (via `model_gateway`) should extract the flags, while the decisions stay in code.
- Some service field names (shipping fee, delivery date) aren't in the contract. The harness tries likely names and filters them against each tool's schema. Check `data/world.jsonl` after the first practice run.
- The relay item format is read defensively, because the contract doesn't spell it out. Raw items are logged to `data/relay.jsonl`, with tokens redacted.
- The GitHub path in `home.js` (bot account or App) has not yet run against a real GitHub identity. Only the fallback has been tested, with a bad token.

## Credits

All code in this repository is mine, written with Claude Code. The policy and examples come from the TRP2 Week 2 brief.
