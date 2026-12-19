# Delivery harness (TRP2 Week 2 final)

This is a Factory contract v1 front door for Sim Hours. It takes an order from a client it has never seen and turns it into a running product:
1. It asks the client's people questions.
2. It writes down the rules as a **mold**.
3. Models write the app and, separately, the checks.
4. A version goes live only when every money check passes.
5. The product then serves the shift and takes change orders.

It runs on Node ≥ 20 with no npm dependencies.

| To read | File |
|---|---|
| Why it is built this way: the one decision everything rests on | [DESIGN.md](DESIGN.md) |
| What it achieved, every figure linked to its file | [RESULTS.md](RESULTS.md) |
| Each claim, its evidence, and the known gaps | [CLAIMS.md](CLAIMS.md) |
| Harness commits and product versions | [RELEASES.md](RELEASES.md) |
| Logs: Sim Hours scores, rehearsals, the model trial | [ledger/](ledger/) |
| Every discovery question and answer | [conversations/](conversations/) |
| Every delivery the products answered | [deliveries/](deliveries/) |

## Run it

```
npm start     # front door: POST /mcp; also /webhook, /health, /status?key=
npm run sim   # refund-desk regression against a fake Sim Hours world (prints ALL PASSED)
npm run check # the interim refund desk's 22 holdout checks, policy v1 and v2
node test/fake-world-library.js   # full rehearsal on a client the harness was not built for (needs a model key)
```

On Windows, `start.ps1` loads `.env`, keeps the machine and screen awake, and starts the front door. If a signing secret is set instead of a relay key, it also opens a quick tunnel.

## Settings

| Variable | What it does |
|---|---|
| `SIMHOURS_RELAY_KEY` | The Relay transport. The harness connects out, so it needs no public address. |
| `SIMHOURS_SIGNING_SECRET` | The HTTPS transport. Standard Webhooks signatures are checked, and unsigned requests are refused. |
| `PORT` | Port to serve on (default 8787) |
| `SIMHOURS_MODEL_API_KEY` and `SIMHOURS_MODEL_OPENAI_BASE_URL` or `SIMHOURS_MODEL_ANTHROPIC_BASE_URL` | Models given by a sandbox, if one is used. Without model names, the harness reads the service's model list and picks one per role. |
| `SIMHOURS_BUDGET_USD` | Model calls stop at 90 % of this. Cost is logged as `null` when the service doesn't report it. |
| `SIMHOURS_GIT_REMOTE` | Where product repos are pushed (`<remote>/<product>.git`, or the remote with `{product}` replaced) |
| `SIMHOURS_WORKDIR` | Where all working files go (default `data/`) |
| `OPENROUTER_API_KEY` | The course's OpenRouter key ($3 limit). It is used first when present, with the same Nemotron models pinned per role. Every call's cost comes back from OpenRouter and is logged, and calls stop at 90 % of `MODEL_BUDGET_USD` (default $3). Set `MODEL_PROVIDER=nvidia` to use NVIDIA instead. |
| `NVIDIA_API_KEY` | Our own runs: NVIDIA's free tier, with the models chosen in [ledger/model-trial.md](ledger/model-trial.md) |
| `MODEL_ANALYST`, `MODEL_BUILDER`, `MODEL_EXAMINER`, `MODEL_READER` | Override the model for a role |
| `KILL_SWITCH`, `MODEL_MAX_CALLS`, `GATE_MIN` | Stop all model calls; cap the number of calls; set the minimum pass share for release (default 0.85) |

Keys live only in `.env`. Git ignores it, and [.dockerignore](.dockerignore) keeps it out of the image.

## Container image (optional)

No sandbox is provided for the Friday submission. As in the interim, the harness runs on our machine with `start.ps1` and connects to Sim Hours over Relay. The image is kept as a second way to run the same code:

```
docker build --platform linux/amd64 -t delivery-harness .
docker run -e PORT=8080 -p 8080:8080 -e SIMHOURS_SIGNING_SECRET=... delivery-harness
```

The image is node:22-slim plus git. It runs as a non-root user, writes to `/work`, and holds no credentials.

## How one order runs

Full detail is in [DESIGN.md](DESIGN.md).

```
order ─► analyse ─► plan ─► examine ─► implement ⇄ evaluate ─► deploy ─► serve
```

- **Analyse** ([src/discover.js](src/discover.js)): the harness reads the client's view and tools, makes read-only probes, and asks two rounds of questions.
- **Plan:** the answers are compiled into a mold, where every rule has a source and every unanswered point is a stated default.
- **Examine** ([src/examiner.js](src/examiner.js)): a different model from the builder writes the checks. It never sees the code.
- **Implement** ([src/build.js](src/build.js)): the builder writes `app.mjs` against the `io` object in [src/runtime.js](src/runtime.js). It never sees the checks.
- **Evaluate:**
  - the gate runs the checks;
  - a referee rules on disputed failures;
  - approval follow-ups are added;
  - planted bugs measure how strong the checks are.
- **Deploy** ([src/generic.js](src/generic.js), [src/home.js](src/home.js)): the version is committed to the product's own repo as `delivery-harness`, started beside the live one, and switched to once it passes.

The runtime, not the generated code, holds every money guard:
- the tool allow-list;
- idempotency keys built from the action;
- the approval limit;
- customer text read as data;
- code vetting.

## Product repos and identity

Each product gets its own git repo with its mold, app, issues and conversations. The harness never commits as a person. It uses `delivery-harness` locally or with `SIMHOURS_GIT_REMOTE`. It can also use a GitHub identity of its own: a bot account via `GH_BOT_TOKEN`, or a GitHub App via `GH_APP_ID`, `GH_APP_KEY_FILE` and `GH_ORG`. With neither, repos stay local under the working directory. A credential inside a remote URL is masked in every log and release record.

How the identity is enforced:
- `commitStage` ([src/home.js](src/home.js) line 147) is the only code that commits to a product repo. It always appends `Refs #<issue> · run <run_id>` to the message.
- The harness writes the deploy record from the hash that commit returns ([src/generic.js](src/generic.js) lines 142–143). So the repo, the issue and the ledger all name the same commit and run.

Larkspur's product repo was not pushed to a remote. Its full history is committed as [ledger/larkspur-product-repo.bundle](ledger/larkspur-product-repo.bundle): run `git clone -b main ledger/larkspur-product-repo.bundle`. Run 4's trace from issue to delivery is in [ledger/larkspur-run4/README.md](ledger/larkspur-run4/README.md).

## The interim refund desk

The week's interim product, the Halden Trail refund desk, is still here. It runs on hand-written decision code ([src/desk.js](src/desk.js), [src/policy.js](src/policy.js), [checks/holdout.js](checks/holdout.js)). The harness falls back to it, and names the product `<client>-refund-desk`, in three cases:
- no model is configured;
- the world is synthetic (Check contract, or `npm run sim`);
- `FORCE_LEGACY=1` is set.

Otherwise every order goes through the general pipeline. Its Sim Hours results are in [RESULTS.md](RESULTS.md) §2.

## Credits

All code in this repository is ours, written with Claude Code. The Halden Trail policy and examples come from the TRP2 Week 2 brief. The rehearsal worlds in `test/` are our own inventions.
