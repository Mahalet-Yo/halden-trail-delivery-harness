// Front door: an MCP server (Streamable HTTP, JSON responses) implementing Factory contract v1.
import http from 'node:http';
import crypto from 'node:crypto';
import { describe, submitOrder, orderStatus, deliver } from './harness.js';
import { state, log, save } from './store.js';

const inflight = new Map(); // webhook-id -> Promise of the first response

const PORT = Number(process.env.PORT || 8787);
const SECRET = process.env.SIMHOURS_SECRET || '';
const MAX_SKEW = 300;

const obj = (props, required = []) => ({ type: 'object', properties: props, required });
const TOOLS = [
  { name: 'describe', description: 'Describe this harness (Factory contract v1).', inputSchema: obj({}), run: () => describe() },
  {
    name: 'submit_order', description: 'Accept a new_product or change order; works in the background. The same order_id twice is one order.',
    inputSchema: obj({ order_id: { type: 'string' }, run_id: { type: 'string' }, kind: { type: 'string', enum: ['new_product', 'change'] }, product_id: { type: 'string' }, client_name: { type: 'string' }, request_text: { type: 'string' }, world: { type: 'object' }, virtual_now: { type: 'string' }, model_gateway: { type: 'object' } }, ['order_id', 'kind', 'request_text']),
    run: (a) => submitOrder(a),
  },
  { name: 'order_status', description: 'State of an order.', inputSchema: obj({ order_id: { type: 'string' } }, ['order_id']), run: (a) => orderStatus(a) },
  {
    name: 'deliver', description: "Pass one live request to the product's live version. The same request_id twice returns the first result and changes nothing.",
    inputSchema: obj({ product_id: { type: 'string' }, request_id: { type: 'string' }, kind: { type: 'string' }, virtual_now: { type: 'string' }, payload: { type: 'object' } }, ['request_id', 'kind']),
    run: (a) => deliver(a),
  },
];

const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
// Keys to try for HMAC: the raw secret, and for "whsec_<base64>" (Standard Webhooks) the decoded bytes.
const KEYS = SECRET ? [Buffer.from(SECRET), ...(SECRET.startsWith('whsec_') ? [Buffer.from(SECRET.slice(6), 'base64')] : [])] : [];
const fresh = (t) => Math.abs(Date.now() / 1000 - Number(t)) <= MAX_SKEW;

function verify(req, raw) {
  if (!SECRET) return null; // local development only
  const auth = String(req.headers.authorization || '');
  // Scheme A: Standard Webhooks headers (webhook-id / webhook-timestamp / webhook-signature: "v1,<base64>").
  const wid = req.headers['webhook-id'], wts = req.headers['webhook-timestamp'], wsig = String(req.headers['webhook-signature'] || '');
  if (wid && wts && wsig) {
    if (!/^\d+$/.test(String(wts)) || !fresh(wts)) return 'stale signature';
    const sigs = wsig.split(' ').map((x) => x.split(',')).filter(([v]) => v === 'v1').map(([, b]) => b);
    for (const k of KEYS) {
      const mac = crypto.createHmac('sha256', k).update(`${wid}.${wts}.${raw}`).digest();
      if (sigs.some((b) => safeEq(mac.toString('base64'), b) || safeEq(mac.toString('hex'), b.toLowerCase()))) return null;
    }
    return 'bad signature';
  }
  // Scheme B: Bearer secret + X-SimHours-Signature: t=<unix>,v1=<hex HMAC of "<t>.<body>">.
  if (!safeEq(auth, `Bearer ${SECRET}`)) return 'bad bearer token';
  const sig = String(req.headers['x-simhours-signature'] || '');
  const t = (sig.match(/t=(\d+)/) || [])[1];
  const v1 = (sig.match(/v1=([0-9a-f]+)/i) || [])[1];
  if (!t || !v1) return 'missing signature';
  if (!fresh(t)) return 'stale signature';
  for (const k of KEYS) if (safeEq(crypto.createHmac('sha256', k).update(`${t}.${raw}`).digest('hex'), v1.toLowerCase())) return null;
  return 'bad signature';
}

async function handleRpc(msg) {
  const { id, method, params } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') return reply({ protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'halden-delivery-harness', version: '0.1.0' } });
  if (method?.startsWith('notifications/')) return null;
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return fail(-32602, `unknown tool ${params?.name}`);
    const t0 = Date.now();
    try {
      const out = await tool.run(params.arguments || {});
      log('frontdoor.jsonl', { tool: tool.name, ms: Date.now() - t0, args: tool.name === 'submit_order' ? { ...params.arguments, world: { mcp_url: params.arguments?.world?.mcp_url } } : params.arguments, out });
      return reply({ content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false });
    } catch (e) {
      log('frontdoor.jsonl', { tool: tool.name, ms: Date.now() - t0, error: e.stack });
      return reply({ content: [{ type: 'text', text: `error: ${e.message}` }], isError: true });
    }
  }
  return fail(-32601, `method not found: ${method}`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, products: Object.values(state.products).map((p) => ({ id: p.product_id, live: p.live })) })); }
  if (req.method === 'GET' && url.pathname === '/status' && (!SECRET || url.searchParams.get('key') === SECRET)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ orders: Object.values(state.orders).map(({ world, ...o }) => o), products: Object.values(state.products).map(({ world, ...p }) => p), deliveries: state.deliveries, approvals: state.approvals }, null, 1));
  }
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
  const chunks = []; for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  const bad = verify(req, raw);
  if (bad) { log('frontdoor.jsonl', { rejected: bad }); res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: bad })); }
  let body; try { body = JSON.parse(raw); } catch { res.writeHead(400); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })); }
  // A retry re-sends the same webhook-id with a new timestamp and signature: verify it, then answer with
  // the first result instead of acting twice. In-flight retries wait for the first attempt.
  const wid = req.headers['webhook-id'] ? String(req.headers['webhook-id']) : null;
  let out;
  if (wid && state.webhooks?.[wid]) { out = state.webhooks[wid]; log('frontdoor.jsonl', { duplicate_webhook: wid }); }
  else if (wid && inflight.has(wid)) { out = await inflight.get(wid); log('frontdoor.jsonl', { duplicate_webhook_inflight: wid }); }
  else {
    const work = (async () => {
      const msgs = Array.isArray(body) ? body : [body];
      const outs = (await Promise.all(msgs.map(handleRpc))).filter(Boolean);
      return outs.length ? { status: 200, body: Array.isArray(body) ? outs : outs[0] } : { status: 202 };
    })();
    if (wid) inflight.set(wid, work);
    try { out = await work; } finally { if (wid) inflight.delete(wid); }
    if (wid) { (state.webhooks ||= {})[wid] = out; save(); }
  }
  if (out.status === 202) { res.writeHead(202); return res.end(); }
  // Echo the caller's JSON-RPC id on a replayed response (the retry may carry a new id).
  let resBody = out.body;
  if (!Array.isArray(body) && body && 'id' in body && resBody && !Array.isArray(resBody)) resBody = { ...resBody, id: body.id };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(resBody));
});
server.requestTimeout = 0; server.headersTimeout = 0;
server.listen(PORT, () => console.log(`front door on http://localhost:${PORT}/mcp  (auth ${SECRET ? 'on' : 'OFF - set SIMHOURS_SECRET'})`));
