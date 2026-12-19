// Minimal MCP client over Streamable HTTP (JSON or SSE responses), no dependencies.
// Used to call the Sim Hours world's tools with the factory or app token.
import { log } from './store.js';
import { recordShape } from './shapes.js';

const TRANSIENT = /\b(503|502|504|429|unavailable|temporar|timeout|timed out|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up|try again|overloaded)\b/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One throttle per token for world tool calls (Larkspur run 6: the world answered 429 "too many
// requests; slow down" and every delivery and recovery retried within half a second, so almost
// every call was refused). At most WORLD_CONCURRENCY calls in flight; a 429 pauses all of them,
// longer each time, and successes shorten the pause again.
const THROTTLES = new Map();
function throttleFor(token) {
  if (!THROTTLES.has(token)) THROTTLES.set(token, { inflight: 0, max: Number(process.env.WORLD_CONCURRENCY || 4), until: 0, strikes: 0 });
  return THROTTLES.get(token);
}
async function acquire(t, deadline) {
  for (;;) {
    const wait = Math.max(0, t.until - Date.now());
    if (!wait && t.inflight < t.max) { t.inflight++; return; }
    if (deadline && Date.now() + Math.max(wait, 100) > deadline - 3000) { const e = new Error('world busy: no slot before the deadline (rate limited)'); e.name = 'TimeoutError'; throw e; }
    await sleep(wait || 100);
  }
}

export class McpClient {
  constructor(url, token, label = 'world', { quiet = false, timeoutMs = 30000 } = {}) {
    this.url = url; this.token = token; this.label = label; this.quiet = quiet; this.timeoutMs = timeoutMs;
    this.sid = null; this.protocol = null; this.nextId = 1; this.tools = null; this.initP = null;
  }

  async rpc(method, params, notify = false, timeoutMs = this.timeoutMs) {
    const body = notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: this.nextId++, method, params };
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${this.token}` };
    if (this.sid) headers['mcp-session-id'] = this.sid;
    if (this.protocol) headers['mcp-protocol-version'] = this.protocol;
    const res = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sid = sid;
    const text = await res.text();
    if (!res.ok && !(notify && res.status < 300)) {
      const e = new Error(`HTTP ${res.status} from ${this.label} ${method}: ${text.slice(0, 400)}`);
      e.status = res.status; throw e;
    }
    if (notify) return null;
    let msg;
    if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
      for (const block of text.split(/\r?\n\r?\n/)) {
        const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (!data) continue;
        try { const m = JSON.parse(data); const arr = Array.isArray(m) ? m : [m]; const hit = arr.find((x) => x.id === body.id); if (hit) msg = hit; } catch { /* skip */ }
      }
    } else {
      const m = JSON.parse(text);
      msg = Array.isArray(m) ? m.find((x) => x.id === body.id) : m;
    }
    if (!msg) throw new Error(`No JSON-RPC response for ${method}: ${text.slice(0, 300)}`);
    if (msg.error) { const e = new Error(`RPC ${msg.error.code} ${method}: ${msg.error.message}`); e.rpc = msg.error; throw e; }
    return msg.result;
  }

  init() {
    if (!this.initP) {
      this.initP = (async () => {
        const r = await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'halden-harness', version: '0.1.0' } });
        this.protocol = r?.protocolVersion || '2025-06-18';
        await this.rpc('notifications/initialized', {}, true).catch(() => {});
        const tools = {}; let cursor;
        do {
          const t = await this.rpc('tools/list', cursor ? { cursor } : {});
          for (const x of t.tools || []) tools[x.name] = x;
          cursor = t.nextCursor;
        } while (cursor);
        this.tools = tools;
        log('world.jsonl', { label: this.label, event: 'tools', tools: Object.values(tools).map((x) => ({ name: x.name, schema: x.inputSchema })) });
      })().catch((e) => { this.initP = null; throw e; });
    }
    return this.initP;
  }

  has(name) { return !!this.tools?.[name]; }
  props(name) { return this.tools?.[name]?.inputSchema?.properties || null; }

  // Keep only arguments the tool declares (when it declares any). Callers pass a
  // superset of likely names because each scenario's services name fields their own way.
  shape(name, args) {
    const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== null));
    const schema = this.tools?.[name]?.inputSchema;
    if (!schema?.properties || schema.additionalProperties === true) return clean;
    const out = {};
    for (const k of Object.keys(schema.properties)) if (k in clean) out[k] = clean[k];
    const missing = (schema.required || []).filter((k) => !(k in out));
    if (missing.length) log('world.jsonl', { label: this.label, event: 'missing-required', tool: name, missing, given: Object.keys(clean) });
    return out;
  }

  async call(name, args = {}, { retries = 6, deadline, timeoutMs } = {}) {
    let attempt = 0;
    for (;;) {
      const t0 = Date.now();
      const th = this.quiet ? null : throttleFor(this.token);
      let held = false;
      try {
        await this.init();
        const shaped = this.shape(name, args);
        if (th) { await acquire(th, deadline); held = true; }
        let r;
        try { r = await this.rpc('tools/call', { name, arguments: shaped }, false, timeoutMs || this.timeoutMs); }
        finally { if (held) { th.inflight--; held = false; } }
        if (th && th.strikes) th.strikes = Math.max(0, th.strikes - 1);
        const text = (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        if (r?.isError) { const e = new Error(`${name} error: ${text.slice(0, 500)}`); e.toolError = true; e.text = text; throw e; }
        let out = r?.structuredContent;
        if (out === undefined) { try { out = JSON.parse(text); } catch { out = text; } }
        // Sim Hours wraps results: {ok, data: {status, replayed, response}, error, grade}.
        if (out && typeof out === 'object' && 'ok' in out && ('data' in out || 'error' in out)) {
          if (out.ok === false) { const e = new Error(`${name} error: ${JSON.stringify(out.error).slice(0, 400)}`); e.toolError = true; e.text = JSON.stringify(out.error); e.code = out.error?.code; throw e; }
          out = out.data && typeof out.data === 'object' && 'response' in out.data ? out.data.response : out.data;
        }
        // During outages the world can answer {error: "service_unavailable", status: 503} as a plain result.
        if (out && typeof out === 'object' && out.error && (out.status >= 400 || typeof out.error === 'string') && Object.keys(out).length <= 4) {
          const e = new Error(`${name} error: ${JSON.stringify(out).slice(0, 300)}`);
          e.status = Number(out.status) || undefined; e.toolError = !(e.status >= 500); e.text = JSON.stringify(out); throw e;
        }
        if (!this.quiet) { log('world.jsonl', { label: this.label, tool: name, args: shaped, ms: Date.now() - t0, ok: true, out }); recordShape(this.label, name, shaped, out); }
        return out;
      } catch (e) {
        log(this.quiet ? 'relay.jsonl' : 'world.jsonl', { label: this.label, tool: name, ms: Date.now() - t0, ok: false, error: String(e.message || e), ...(this.quiet ? {} : { args }) });
        if (e.status === 404 || /session/i.test(e.message || '')) { this.sid = null; this.initP = null; }
        const transient = TRANSIENT.test(e.message || '') || e.status >= 500 || e.name === 'TimeoutError';
        const limited = /\b429\b|rate_limited|too many requests/i.test(e.message || '');
        if (th && limited) { th.strikes = Math.min(th.strikes + 1, 6); th.until = Math.max(th.until, Date.now() + Math.min(500 * 2 ** th.strikes, 15000)); }
        if (!transient || attempt >= retries || (deadline && Date.now() > deadline - 3000)) throw e;
        await sleep(limited ? 200 : Math.min(500 * 2 ** attempt, 5000));
        attempt++;
      }
    }
  }
}
