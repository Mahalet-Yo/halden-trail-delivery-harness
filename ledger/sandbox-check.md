# Container image check, 2026-12-17

No sandbox is provided for the Friday submission, which is hosted from our machine over Relay, as in the interim. This check shows the image works as a second way to run the harness.

Image `delivery-harness:final`, built from commit `302de38` with `docker build --platform linux/amd64` (created 2026-12-17T11:06:52Z). The host is arm64, so the image ran under emulation. The test signing secret was a throwaway value made for this test only.

| Check | Result |
|---|---|
| Platform | `linux/amd64` |
| User | `node` (uid 1000), not root |
| Environment baked in | `NODE_ENV=production`, `PORT=8080`, `SIMHOURS_WORKDIR=/work`. No keys. |
| Files in `/app` | `checks/`, `package.json`, `src/` only. No `data/`, `ledger/`, `test/` or `node_modules/`. |
| `.env` anywhere in the image | none (`find / -name ".env*"` returned nothing) |
| `.pem` files | only the public CA certificates from the base image (`/etc/ssl/certs`) |
| `GET /health` | 200 `{"ok":true,"relay":false,"products":[]}` |
| Unsigned `POST /mcp` | 401 `{"error":"missing webhook headers"}` |
| Wrong signature | 401 `{"error":"bad signature"}` |
| Correctly signed `describe` | 200, `contract_version` "1" |
| Working files | written to `/work` (`frontdoor.jsonl`, `state.json`), owned by `node`; the secret appears in none of them |
| Startup log | `front door on http://localhost:8080/mcp  (signing on)` |
