// The front door's tools (Factory contract v1), shared by both transports:
// HTTPS (server.js) and Relay (relay.js).
import crypto from 'node:crypto';
import { describe, submitOrder, orderStatus, deliver, handleWorldEvent } from './harness.js';
import { state, save, log } from './store.js';

const obj = (props, required = []) => ({ type: 'object', properties: props, required });
export const TOOLS = [
  { name: 'describe', description: 'Describe this harness (Factory contract v1).', inputSchema: obj({}), run: () => describe() },
  {
    name: 'submit_order', description: 'Accept a new_product or change order; works in the background. The same order_id twice is one order.',
    inputSchema: obj({ order_id: { type: 'string' }, run_id: { type: 'string' }, kind: { type: 'string', enum: ['new_product', 'change'] }, product_id: { type: 'string' }, client_name: { type: 'string' }, request_text: { type: 'string' }, world: { type: 'object' }, virtual_now: { type: 'string' }, model_gateway: { type: 'object' } }, ['order_id', 'run_id', 'kind', 'client_name', 'request_text', 'world', 'virtual_now']),
    run: (a) => submitOrder(a),
  },
  { name: 'order_status', description: 'State of an order.', inputSchema: obj({ order_id: { type: 'string' } }, ['order_id']), run: (a) => orderStatus(a) },
  {
    name: 'deliver', description: "Pass one live request to the product's live version. The same request_id twice returns the first result and changes nothing.",
    inputSchema: obj({ product_id: { type: 'string' }, request_id: { type: 'string' }, kind: { type: 'string' }, virtual_now: { type: 'string' }, payload: { type: 'object' } }, ['product_id', 'request_id', 'kind', 'virtual_now', 'payload']),
    run: (a) => deliver(a),
  },
];
export const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

const redact = (name, args) => (name === 'submit_order' ? { ...args, world: { mcp_url: args?.world?.mcp_url, expires_at: args?.world?.expires_at } } : args);

export async function runTool(name, args = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) { const e = new Error(`unknown tool ${name}`); e.code = 'unknown_tool'; throw e; }
  const t0 = Date.now();
  try {
    const out = await tool.run(args);
    log('frontdoor.jsonl', { tool: name, ms: Date.now() - t0, args: redact(name, args), out });
    return out;
  } catch (e) {
    log('frontdoor.jsonl', { tool: name, ms: Date.now() - t0, args: redact(name, args), error: e.stack });
    throw e;
  }
}

export async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') return reply({ protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'halden-delivery-harness', version: '0.1.0' } });
  if (method?.startsWith('notifications/')) return null;
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (method === 'tools/call') {
    if (!TOOL_NAMES.has(params?.name)) return fail(-32602, `unknown tool ${params?.name}`);
    try {
      const out = await runTool(params.name, params.arguments || {});
      return reply({ content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false });
    } catch (e) { return reply({ content: [{ type: 'text', text: `error: ${e.message}` }], isError: true }); }
  }
  return fail(-32601, `method not found: ${method}`);
}

// The first result for a key (a webhook-id or relay message), kept across restarts.
// A repeat waits for the first attempt if it is still running, and never acts twice.
const inflight = new Map();
export function once(key, fn) {
  if (state.webhooks[key]) { log('frontdoor.jsonl', { duplicate: key }); return Promise.resolve(state.webhooks[key]); }
  if (inflight.has(key)) { log('frontdoor.jsonl', { duplicate_inflight: key }); return inflight.get(key); }
  const p = (async () => { const out = await fn(); state.webhooks[key] = out; save(); return out; })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// Standard Webhooks: webhook-signature is "v1,<base64 HMAC-SHA256 of {id}.{timestamp}.{body}>",
// keyed with the whsec_ secret's base64-decoded bytes. Timestamps more than 5 minutes off are refused.
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const keyOf = (secret) => (secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret));
export function verifyStandard(headers, raw, secrets) {
  const id = headers['webhook-id'], ts = String(headers['webhook-timestamp'] || ''), sig = String(headers['webhook-signature'] || '');
  if (!id || !ts || !sig) return 'missing webhook headers';
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return 'timestamp too far off';
  const given = sig.split(' ').map((x) => x.split(',')).filter(([v]) => v === 'v1').map(([, b]) => b || '');
  for (const s of secrets.filter(Boolean)) {
    const mac = crypto.createHmac('sha256', keyOf(s)).update(`${id}.${ts}.${raw}`).digest('base64');
    if (given.some((b) => safeEq(mac, b))) return null;
  }
  return 'bad signature';
}

export { handleWorldEvent };
