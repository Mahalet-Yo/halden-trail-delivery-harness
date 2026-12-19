// Front door, HTTPS transport: MCP over Streamable HTTP (JSON responses), Factory contract v1.
// Also receives the world's outbound webhooks at /webhook, and starts the Relay
// client when SIMHOURS_RELAY_KEY is set (then no public address is needed).
import http from 'node:http';
import { handleRpc, once, verifyStandard, handleWorldEvent } from './frontdoor.js';
import { startRelay } from './relay.js';
import { recoverFailed, retryOrder, redoApprovals, redoRequests } from './harness.js';
import { state, save, log } from './store.js';

// Larkspur run 6: the process stopped twice mid-run with nothing in the logs (an uncaught error
// ends Node). Log it and keep serving: one bad delivery must not take the endpoint down.
process.on('unhandledRejection', (e) => { try { log('errors.jsonl', { where: 'unhandledRejection', error: String(e?.stack || e).slice(0, 2000) }); } catch {} console.error('unhandledRejection', e); });
process.on('uncaughtException', (e) => { try { log('errors.jsonl', { where: 'uncaughtException', error: String(e?.stack || e).slice(0, 2000) }); } catch {} console.error('uncaughtException', e); });

const PORT = Number(process.env.PORT || 8787);
const SECRET = process.env.SIMHOURS_SIGNING_SECRET || process.env.SIMHOURS_SECRET || '';
const RELAY_KEY = process.env.SIMHOURS_RELAY_KEY || '';

const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? undefined : JSON.stringify(body)); };
const worldSecrets = () => [...Object.values(state.products), ...Object.values(state.orders)].map((x) => x.world?.webhook_secret).filter(Boolean);

function notePublicBase(req) {
  // The address Sim Hours reached us at becomes the release's webhook_url.
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!host) return;
  const local = /^(localhost|127\.|\[::1\])/.test(host);
  const base = `${local ? 'http' : 'https'}://${host}`;
  if (state.publicBase !== base && (!local || !state.publicBase || state.publicBase.startsWith('http://'))) { state.publicBase = base; save(); }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, relay: !!RELAY_KEY, products: Object.values(state.products).map((p) => ({ id: p.product_id, live: p.live })) });
  if (req.method === 'GET' && url.pathname === '/status' && (!SECRET || url.searchParams.get('key') === SECRET)) {
    return json(res, 200, { orders: Object.values(state.orders).map(({ world, view, ...o }) => o), products: Object.values(state.products).map(({ world, ...p }) => p), deliveries: state.deliveries, approvals: state.approvals });
  }
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
  const chunks = []; for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  const wid = req.headers['webhook-id'] ? String(req.headers['webhook-id']) : null;

  // World -> app webhooks (approval.decided, refund.settled), signed with world.webhook_secret.
  if (url.pathname === '/webhook') {
    const bad = verifyStandard(req.headers, raw, worldSecrets());
    if (bad) { log('frontdoor.jsonl', { webhook_rejected: bad, webhook_id: wid }); return json(res, 401, { error: bad }); }
    let ev; try { ev = JSON.parse(raw); } catch { return json(res, 400, { error: 'bad json' }); }
    try { return json(res, 200, await once(`hook:${wid}`, () => handleWorldEvent(ev, wid))); }
    catch (e) { log('errors.jsonl', { where: 'webhook', webhook_id: wid, error: e.stack }); return json(res, 500, { error: 'temporary failure' }); }
  }

  // Sim Hours -> front door (MCP), signed with the endpoint's whsec_ secret.
  if (SECRET) {
    const bad = verifyStandard(req.headers, raw, [SECRET]);
    if (bad) { log('frontdoor.jsonl', { rejected: bad, webhook_id: wid }); return json(res, 401, { error: bad }); }
  }
  notePublicBase(req);
  let body; try { body = JSON.parse(raw); } catch { return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
  const work = async () => {
    const msgs = Array.isArray(body) ? body : [body];
    const outs = (await Promise.all(msgs.map(handleRpc))).filter(Boolean);
    return outs.length ? { status: 200, body: Array.isArray(body) ? outs : outs[0] } : { status: 202 };
  };
  // A retry re-sends the same webhook-id with a new timestamp and signature: return the first result.
  const out = wid ? await once(`mcp:${wid}`, work) : await work();
  if (out.status === 202) { res.writeHead(202); return res.end(); }
  let resBody = out.body;
  if (!Array.isArray(body) && body && 'id' in body && resBody && !Array.isArray(resBody)) resBody = { ...resBody, id: body.id };
  json(res, 200, resBody);
});
server.requestTimeout = 0; server.headersTimeout = 0;
server.listen(PORT, () => console.log(`front door on http://localhost:${PORT}/mcp  (signing ${SECRET ? 'on' : 'OFF'}${RELAY_KEY ? ', relay on' : ''})`));
if (RELAY_KEY) startRelay(RELAY_KEY);
if (process.env.RETRY_ORDER) setTimeout(() => retryOrder(process.env.RETRY_ORDER), 2000);
setTimeout(() => redoApprovals().catch(() => {}), 8000);
// Operator redo of named deliveries (REDO_REQUESTS=LK-1,LK-2,...), once per run each, after the app loads.
if (process.env.REDO_REQUESTS) setTimeout(() => redoRequests(String(process.env.REDO_REQUESTS).split(/[ ,]+/).filter(Boolean)).catch((e) => log('errors.jsonl', { where: 'redo', error: e.message })), 15000);
// Finish deliveries that failed (after a restart, and every minute while running).
let recovering = false;
const recover = () => { if (recovering) return; recovering = true; recoverFailed().catch((e) => log('errors.jsonl', { where: 'recover', error: e.message })).finally(() => { recovering = false; }); };
setTimeout(recover, 3000);
setInterval(recover, 60000).unref();
