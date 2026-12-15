// Front door, Relay transport: the harness connects out to Sim Hours, so no public
// address is needed. Loop: endpoint_inbox_next -> endpoint_inbox_ack -> handle -> endpoint_reply.
// Nothing over the relay is Standard-Webhooks signed: the relay key is the authentication.
import { McpClient } from './mcpclient.js';
import { runTool, handleRpc, once, TOOL_NAMES, handleWorldEvent } from './frontdoor.js';
import { describe } from './harness.js';
import { log } from './store.js';

const BASE = (process.env.SIMHOURS_URL || 'https://simhours.10academy.org').replace(/\/$/, '');
const POLLERS = Math.min(Number(process.env.RELAY_POLLERS || 3), 4); // at most 4 concurrent polls
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const parse = (x) => { if (typeof x !== 'string') return x; try { return JSON.parse(x); } catch { return x; } };
const objs = (item) => {
  const out = [];
  const push = (x) => { x = parse(x); if (x && typeof x === 'object' && !out.includes(x)) out.push(x); };
  push(item);
  for (const k of ['payload', 'body', 'request', 'message', 'call', 'data', 'input', 'event', 'params']) push(item?.[k]);
  for (const x of [...out]) for (const k of ['params', 'payload', 'body', 'request', 'data']) push(x?.[k]);
  return out;
};
const pickId = (item, ...keys) => { for (const x of objs(item)) for (const k of keys) if (x[k] !== undefined && x[k] !== null) return String(x[k]); return null; };

function findCall(item) {
  for (const x of objs(item)) {
    const name = [x.tool, x.tool_name, x.name, x.method === 'tools/call' ? x.params?.name : undefined].find((n) => typeof n === 'string' && TOOL_NAMES.has(n));
    if (name) return { name, args: parse(x.arguments ?? x.args ?? x.input ?? x.params?.arguments) || {} };
  }
  return null;
}
const findRpc = (item) => objs(item).find((x) => typeof x.method === 'string' && x.method !== 'tools/call');
const findEvent = (item) => objs(item).find((x) => typeof x.type === 'string' && x.data && typeof x.data === 'object');

async function handle(item) {
  const kind = String(item.kind || item.type || '').toLowerCase();
  if (kind === 'health' || kind === 'probe') return { ok: true, ...describe() };
  if (kind === 'webhook') {
    const ev = findEvent(item);
    if (!ev) return { received: true, note: 'no event envelope found' };
    return handleWorldEvent(ev, pickId(item, 'webhook_id', 'webhook-id', 'event_id') || pickId(item, 'message_id'));
  }
  const call = findCall(item);
  if (call) return runTool(call.name, call.args);
  const rpc = findRpc(item);
  if (rpc) { const r = await handleRpc(rpc); return r?.result ?? r?.error ?? {}; }
  const e = new Error(`could not find a tool call in relay item (kind ${kind})`); e.code = 'bad_request'; throw e;
}

async function onItem(relay, item) {
  const mid = pickId(item, 'message_id');
  const redacted = JSON.parse(JSON.stringify(item, (k, v) => (/token|secret/i.test(k) ? '[redacted]' : v)));
  log('relay.jsonl', { item: redacted });
  if (mid) await relay.call('endpoint_inbox_ack', { message_id: mid }, { retries: 3 }).catch((e) => log('relay.jsonl', { ack_error: e.message, message_id: mid }));
  // A repeated message (same message_id, or the same webhook_id under a new message) returns the first result.
  const wid = pickId(item, 'webhook_id', 'webhook-id');
  const key = wid ? `mcp:${wid}` : `relay:${mid}`;
  let reply;
  try { reply = { message_id: mid, output: await once(key, () => handle(item)) }; }
  catch (e) { reply = { message_id: mid, error: { code: e.code || 'internal_error', message: String(e.message).slice(0, 300) } }; log('errors.jsonl', { where: 'relay', message_id: mid, error: e.stack }); }
  if (reply.output !== undefined && (reply.output === null || typeof reply.output !== 'object')) reply.output = { value: reply.output };
  const r = await relay.call('endpoint_reply', reply, { retries: 4 }).catch((e) => ({ error: e.message }));
  log('relay.jsonl', { replied: mid, status: r?.status ?? r?.error });
}

async function poll(relay, n) {
  for (;;) {
    let r;
    try { r = await relay.call('endpoint_inbox_next', { wait_s: 20 }, { retries: 2 }); }
    catch (e) { log('relay.jsonl', { poller: n, error: e.message }); await sleep(3000); continue; }
    if (r?.item) onItem(relay, r.item).catch((e) => log('errors.jsonl', { where: 'relay item', error: e.stack }));
  }
}

export function startRelay(key) {
  const relay = new McpClient(`${BASE}/api/mcp/relay`, key, 'relay', { quiet: true });
  console.log(`relay: connecting to ${BASE}/api/mcp/relay with ${POLLERS} pollers`);
  relay.init().then(() => console.log(`relay: connected (tools: ${Object.keys(relay.tools || {}).join(', ')})`)).catch((e) => console.log(`relay: connect failed, retrying (${e.message})`));
  for (let i = 0; i < POLLERS; i++) poll(relay, i);
}
