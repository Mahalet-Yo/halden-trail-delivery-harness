// Model client: one small door to any OpenAI-compatible or Anthropic API.
// Where the key comes from, first match wins:
//   1. the order's model_gateway (Sim Hours meters it and scores cost per delivery),
//   2. the sandbox's SIMHOURS_MODEL_* variables,
//   3. the operator's MODEL_* variables in .env (for example NVIDIA's free API).
// Every call is written to ledger/models.jsonl with role, model, tokens, cost and time.
// A budget and a call cap act as the kill switch: past them, calls throw BudgetError
// and callers fall back to a safe path (hand to a person, keep the last good version).
import { log, state, save } from './store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class BudgetError extends Error {}

let gateway = null; // kept in memory only: it holds a key
export function useGateway(g) {
  if (!g || typeof g !== 'object') return;
  const pick = (...ks) => ks.map((k) => g[k]).find((v) => typeof v === 'string' && v);
  gateway = {
    openai: pick('openai_base_url', 'OPENAI_BASE_URL', 'openai', 'base_url', 'url'),
    anthropic: pick('anthropic_base_url', 'ANTHROPIC_BASE_URL', 'anthropic'),
    key: pick('api_key', 'key', 'token', 'API_KEY'),
    budget: Number(g.budget_usd ?? g.budget ?? g.BUDGET_USD) || null,
    models: g.models || null,
  };
  log('ledger/models.jsonl', { event: 'gateway', openai: !!gateway.openai, anthropic: !!gateway.anthropic, budget: gateway.budget, models: gateway.models });
}

export function source() {
  const env = process.env;
  if (gateway?.key && (gateway.openai || gateway.anthropic)) return { from: 'order model_gateway', base: gateway.openai || gateway.anthropic, style: gateway.openai ? 'openai' : 'anthropic', key: gateway.key, budget: gateway.budget };
  if (env.SIMHOURS_MODEL_API_KEY) {
    const style = env.SIMHOURS_MODEL_OPENAI_BASE_URL ? 'openai' : 'anthropic';
    return { from: 'sandbox', base: env.SIMHOURS_MODEL_OPENAI_BASE_URL || env.SIMHOURS_MODEL_ANTHROPIC_BASE_URL, style, key: env.SIMHOURS_MODEL_API_KEY, budget: Number(env.SIMHOURS_BUDGET_USD) || null };
  }
  // OpenRouter key from the course ($3 limit). Preferred over NVIDIA's free tier because it reports
  // the cost of every call; MODEL_PROVIDER=nvidia switches back.
  if (env.OPENROUTER_API_KEY && !env.MODEL_API_KEY && env.MODEL_PROVIDER !== 'nvidia') {
    const budget = Number(env.MODEL_BUDGET_USD) || 3;
    // When the OpenRouter key is spent (our 90% cap, or the service refusing for credit), go on with
    // the NVIDIA key instead of stopping mid-run: the same Nemotron models, free tier.
    const spent = state.modelFallback || spend().usd >= budget * 0.9;
    if (!(env.NVIDIA_API_KEY && spent)) return { from: 'operator .env (OpenRouter)', base: 'https://openrouter.ai/api/v1', style: 'openai', key: env.OPENROUTER_API_KEY, budget };
    if (!state.modelFallback) { state.modelFallback = { at: new Date().toISOString(), why: `OpenRouter spend $${spend().usd.toFixed(4)} reached 90% of $${budget}` }; save(); log('ledger/models.jsonl', { event: 'provider switch', to: 'NVIDIA', ...state.modelFallback }); }
  }
  if (env.NVIDIA_API_KEY && !env.MODEL_API_KEY) return { from: 'operator .env (NVIDIA)', base: env.MODEL_BASE_URL || 'https://integrate.api.nvidia.com/v1', style: 'openai', key: env.NVIDIA_API_KEY, budget: Number(env.MODEL_BUDGET_USD) || null };
  if (env.MODEL_API_KEY && env.MODEL_BASE_URL) return { from: 'operator .env', base: env.MODEL_BASE_URL, style: /anthropic/i.test(env.MODEL_BASE_URL) ? 'anthropic' : 'openai', key: env.MODEL_API_KEY, budget: Number(env.MODEL_BUDGET_USD) || null };
  return null;
}
export const available = () => !!source();

// Roles get different models on purpose: the examiner is a second opinion, not a copy of the builder.
export function modelFor(role) {
  const env = process.env;
  const m = { builder: env.MODEL_BUILDER, examiner: env.MODEL_EXAMINER, reader: env.MODEL_READER, analyst: env.MODEL_ANALYST || env.MODEL_BUILDER }[role];
  if (m || env.MODEL_DEFAULT) return m || env.MODEL_DEFAULT;
  if (gateway?.models?.[role] || gateway?.models?.default) return gateway.models[role] || gateway.models.default;
  // NVIDIA defaults, picked by a timed trial on 2026-12-16 (ledger/model-trial.md): fast and valid JSON.
  if (/nvidia/i.test(source()?.base || '')) return { analyst: 'nvidia/nemotron-3-ultra-550b-a55b', builder: 'nvidia/nemotron-3-ultra-550b-a55b', examiner: 'nvidia/nemotron-3.5-super-vl-120b-a12b', reader: 'nvidia/nemotron-3.5-lightning-30b-a3b' }[role];
  // The same Nemotron models on OpenRouter. Pinned: auto-pick would choose the "strongest" model there
  // (Opus or GPT-5.5, about $2-3 per build), which would spend the whole $3 key on one build.
  if (/openrouter/i.test(source()?.base || '')) return OPENROUTER_MODELS[role];
  return autoPicked?.[role] || null;
}
const OPENROUTER_MODELS = { analyst: 'nvidia/nemotron-3-ultra-550b-a55b', builder: 'nvidia/nemotron-3-ultra-550b-a55b', examiner: 'nvidia/nemotron-3.5-super-vl', reader: 'nvidia/nemotron-3.5-lightning' };
// OpenRouter's published prices for those models ($ per million tokens in, out), read 2026-12-18.
// Used only if a call's response carries no cost, so the budget still counts every call.
const OPENROUTER_PRICES = { 'nvidia/nemotron-3-ultra-550b-a55b': [0.30, 1.20], 'nvidia/nemotron-3.5-super-vl': [0.15, 0.47], 'nvidia/nemotron-3.5-lightning': [0.03, 0.15] };

// When nobody names models (the sandbox's gateway), read the service's model list once and
// pick per role: the strongest for analyst and builder, a different family for the examiner,
// the smallest for the reader. The choice is logged to ledger/models.jsonl.
let autoPicked = null, autoTried = false;
const RANK = [/opus|gpt-5(?!.*mini)|ultra|o3|405b|550b|large|pro/i, /sonnet|gpt-4\.1|gpt-4o(?!-mini)|super|70b|120b|medium/i, /haiku|mini|flash|lightning|nano|small|8b|30b/i];
const family = (m) => (/claude|opus|sonnet|haiku/i.test(m) ? 'claude' : /gpt|^o\d/i.test(m) ? 'openai' : /gemini/i.test(m) ? 'gemini' : /nemotron|nvidia/i.test(m) ? 'nvidia' : /llama/i.test(m) ? 'llama' : /qwen/i.test(m) ? 'qwen' : String(m).split(/[\/-]/)[0]);
export function pickModels(ids) {
  const usable = ids.filter((m) => !/embed|whisper|tts|image|dall|moderation|rerank|audio|vision-only|guard/i.test(m));
  if (!usable.length) return null;
  const tier = (m) => { const i = RANK.findIndex((r) => r.test(m)); return i < 0 ? 1.5 : i; };
  const byStrength = [...usable].sort((x, y) => tier(x) - tier(y));
  const top = byStrength[0];
  const examiner = byStrength.find((m) => family(m) !== family(top)) || byStrength.find((m) => m !== top) || top;
  const reader = [...usable].sort((x, y) => tier(y) - tier(x))[0];
  return { analyst: top, builder: top, examiner, reader };
}
export async function autoModels() {
  if (autoTried) return autoPicked;
  autoTried = true;
  const src = source();
  if (!src) return null;
  try {
    const base = src.base.replace(/\/+$/, '');
    const url = src.style === 'anthropic' ? `${base}/v1/models`.replace('/v1/v1/', '/v1/') : `${base}/models`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { authorization: `Bearer ${src.key}`, 'x-api-key': src.key, 'anthropic-version': '2023-06-01' } });
    const j = await res.json();
    const ids = (j.data || j.models || []).map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
    autoPicked = pickModels(ids);
    log('ledger/models.jsonl', { event: 'auto-picked models', from: src.from, offered: ids.length, picked: autoPicked });
  } catch (e) { log('ledger/models.jsonl', { event: 'model list failed', error: String(e.message).slice(0, 200) }); }
  return autoPicked;
}

// Price per million tokens, only when known (MODEL_PRICES='{"model":[in,out]}'). Unknown cost is
// recorded as null, never guessed: RESULTS.md may only state figures that the ledger backs.
function priceOf(model) {
  try { const p = JSON.parse(process.env.MODEL_PRICES || '{}')[model]; if (Array.isArray(p)) return p; } catch { /* fall through */ }
  return /openrouter/i.test(source()?.base || '') ? OPENROUTER_PRICES[model] || null : null;
}

function spend() { return (state.modelSpend ||= { usd: 0, calls: 0, tokens_in: 0, tokens_out: 0, unknown_cost_calls: 0 }); }

// Free tiers cap requests per minute: a small queue keeps us under it.
const RPM = Number(process.env.MODEL_RPM || 30), MAXC = Number(process.env.MODEL_CONCURRENCY || 4);
let active = 0; const stamps = []; const waiting = [];
async function slot() {
  for (;;) {
    const now = Date.now();
    while (stamps.length && now - stamps[0] > 60000) stamps.shift();
    if (active < MAXC && stamps.length < RPM) { active++; stamps.push(now); return; }
    await new Promise((r) => { waiting.push(r); setTimeout(r, 250); });
  }
}
function release() { active--; const w = waiting.shift(); if (w) w(); }

export function extractJson(text) {
  const s = String(text || '');
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : s;
  const start = body.search(/[[{]/);
  if (start < 0) throw new Error('no JSON in model output');
  const open = body[start], close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return JSON.parse(body.slice(start, i + 1));
  }
  throw new Error('unbalanced JSON in model output');
}

// chat(role, {system, user, json, maxTokens, ctx}) -> text, or a parsed object when json is true.
export async function chat(role, { system = '', user, json = false, maxTokens = 2000, temperature = 0, ctx = {}, timeoutMs = null, retries = 3, think = null } = {}) {
  const callArgs = arguments[1];
  const src = source();
  if (!src) throw new BudgetError('no model configured (set MODEL_BASE_URL and MODEL_API_KEY, or run with a model_gateway)');
  let model = modelFor(role);
  if (!model && !autoTried) { await autoModels(); model = modelFor(role); }
  if (!model) throw new BudgetError(`no model set for role ${role} (MODEL_${role.toUpperCase()} or MODEL_DEFAULT)`);
  const sp = spend();
  const cap = src.budget ? src.budget * 0.9 : null;
  if (cap && sp.usd >= cap) throw new BudgetError(`model budget reached: $${sp.usd.toFixed(4)} of $${src.budget}`);
  if (sp.calls >= Number(process.env.MODEL_MAX_CALLS || 2000)) throw new BudgetError('model call cap reached');
  if (process.env.KILL_SWITCH === '1' || state.killed) throw new BudgetError('kill switch on');

  // Reasoning models (NVIDIA Nemotron) think before answering. Thinking pays for the mold, the app
  // and the checks; for reading a message or listing questions it only costs time and tokens.
  // The examiner stays without: rehearsal 4 showed it reasons until the cap on every call (20/20 at 11000 tokens).
  // MODEL_NO_THINK=1 turns reasoning off everywhere (Larkspur run 7: on the NVIDIA super model the
  // builder's reasoning used the whole token budget and every app came back cut off).
  const thinking = think ?? (!/^(1|true|yes)$/i.test(process.env.MODEL_NO_THINK || '') && (role === 'builder' || ctx.stage === 'plan'));
  const nvidia = /nvidia/i.test(src.base), openrouter = /openrouter/i.test(src.base);
  const budgetTokens = (nvidia || openrouter) && thinking ? maxTokens + Number(process.env.MODEL_THINK_TOKENS || 6000) : maxTokens;
  timeoutMs ||= Math.max(90000, budgetTokens * 45);
  const base = src.base.replace(/\/+$/, '');
  const msgs = [{ role: 'user', content: user }];
  for (let attempt = 0; ; attempt++) {
    await slot();
    const t0 = Date.now();
    let status = 0;
    // Wall-clock watchdog: timers stall while a laptop sleeps, so compare real time every 5 s
    // (rehearsal 4: one call hung 66 min past its 10-min timeout).
    const hard = new AbortController();
    const dog = setInterval(() => { if (Date.now() - t0 > timeoutMs) hard.abort(Object.assign(new Error(`model call exceeded ${Math.round(timeoutMs / 1000)} s`), { name: 'TimeoutError' })); }, 5000);
    try {
      let res, text, tin = null, tout = null, costReported = null;
      if (src.style === 'anthropic') {
        res = await fetch(`${base}/v1/messages`.replace('/v1/v1/', '/v1/'), { method: 'POST', signal: hard.signal, headers: { 'content-type': 'application/json', 'x-api-key': src.key, authorization: `Bearer ${src.key}`, 'anthropic-version': '2023-06-01', accept: 'text/event-stream' }, body: JSON.stringify({ model, max_tokens: maxTokens, temperature, system, messages: msgs, stream: true }) });
        status = res.status;
        if (!res.ok) { const b = await res.text().catch(() => ''); throw Object.assign(new Error(`model HTTP ${res.status}: ${b.slice(0, 300)}`), { status: res.status }); }
        if (!/event-stream/i.test(res.headers.get('content-type') || '')) {
          const body = await res.json().catch(() => ({}));
          text = (body.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
          tin = body.usage?.input_tokens ?? null; tout = body.usage?.output_tokens ?? null; costReported = body.usage?.cost_usd ?? body.cost_usd ?? null;
        } else {
          text = '';
          const dec = new TextDecoder(); let buf = '';
          for await (const chunk of res.body) {
            buf += dec.decode(chunk, { stream: true });
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
              if (!line.startsWith('data:')) continue;
              let ev; try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
              if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') text += ev.delta.text;
              if (ev.type === 'message_start') tin = ev.message?.usage?.input_tokens ?? tin;
              if (ev.type === 'message_delta' && ev.usage) { tout = ev.usage.output_tokens ?? tout; costReported = ev.usage.cost_usd ?? costReported; }
              if (ev.type === 'error') throw Object.assign(new Error(`model stream error: ${JSON.stringify(ev.error).slice(0, 300)}`), { status: 500 });
            }
          }
        }
      } else {
        // Streamed: Node's fetch gives up when no headers arrive within 300 s, and a long non-streamed
        // answer sends none until it is done (rehearsal 10: two builder calls failed at exactly 300 s).
        res = await fetch(`${base}/chat/completions`, { method: 'POST', signal: hard.signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${src.key}`, accept: 'text/event-stream' }, body: JSON.stringify({ model, max_tokens: budgetTokens, temperature, stream: true, stream_options: { include_usage: true }, ...(nvidia ? { chat_template_kwargs: { thinking, enable_thinking: thinking } } : {}), ...(openrouter ? { reasoning: { enabled: thinking, exclude: true }, usage: { include: true } } : {}), messages: [...(system ? [{ role: 'system', content: system }] : []), ...msgs] }) });
        status = res.status;
        if (!res.ok) { const b = await res.text().catch(() => ''); throw Object.assign(new Error(`model HTTP ${res.status}: ${b.slice(0, 300)}`), { status: res.status }); }
        if (!/event-stream/i.test(res.headers.get('content-type') || '')) {
          const body = await res.json().catch(() => ({})); // a service that ignored stream:true
          text = body.choices?.[0]?.message?.content ?? '';
          tin = body.usage?.prompt_tokens ?? null; tout = body.usage?.completion_tokens ?? null; costReported = body.usage?.cost ?? body.usage?.cost_usd ?? null;
        } else {
          text = '';
          const dec = new TextDecoder(); let buf = '';
          for await (const chunk of res.body) {
            buf += dec.decode(chunk, { stream: true });
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (data === '[DONE]') continue;
              let ev; try { ev = JSON.parse(data); } catch { continue; }
              const d = ev.choices?.[0]?.delta;
              if (d?.content) text += d.content;
              if (ev.usage) { tin = ev.usage.prompt_tokens ?? tin; tout = ev.usage.completion_tokens ?? tout; costReported = ev.usage.cost ?? ev.usage.cost_usd ?? costReported; }
              if (ev.error) throw Object.assign(new Error(`model stream error: ${JSON.stringify(ev.error).slice(0, 300)}`), { status: 500 });
            }
          }
        }
      }
      const price = priceOf(model);
      const cost = costReported != null ? Number(costReported) : price && tin != null && tout != null ? (tin * price[0] + tout * price[1]) / 1e6 : null;
      sp.calls++; sp.tokens_in += tin || 0; sp.tokens_out += tout || 0;
      if (cost != null) sp.usd += cost; else sp.unknown_cost_calls++;
      save();
      log('ledger/models.jsonl', { role, model, from: src.from, ms: Date.now() - t0, tokens_in: tin, tokens_out: tout, cost_usd: cost, cost_basis: costReported != null ? 'reported by service' : price ? 'MODEL_PRICES' : 'unknown', thinking, ...ctx });
      if (!json) return text;
      try { return extractJson(text); }
      catch (e) {
        if (attempt >= retries) throw e;
        // Cut off at the cap: echoing the partial answer back only makes the next one longer.
        const cutOff = tout != null && tout >= budgetTokens * 0.98;
        if (cutOff) { msgs.splice(1); msgs[0] = { role: 'user', content: `${user}\n\nYour previous answer was cut off for length. Answer more briefly: fewer items, shorter strings, JSON only.` }; }
        else msgs.push({ role: 'assistant', content: text }, { role: 'user', content: 'That was not valid JSON. Reply with only the JSON, nothing else.' });
        continue;
      }
    } catch (e) {
      if (e instanceof BudgetError) throw e;
      log('ledger/models.jsonl', { role, model, from: src.from, ms: Date.now() - t0, ok: false, status, error: String(e.message).slice(0, 300), ...ctx });
      // OpenRouter out of credit (402, or a key-limit refusal): switch to NVIDIA and ask again there.
      if (openrouter && process.env.NVIDIA_API_KEY && !state.modelFallback && (status === 402 || (status === 403 && /credit|limit|insufficient|quota/i.test(e.message)))) {
        state.modelFallback = { at: new Date().toISOString(), why: `OpenRouter refused: HTTP ${status}` }; save();
        log('ledger/models.jsonl', { event: 'provider switch', to: 'NVIDIA', ...state.modelFallback });
        return chat(role, callArgs); // the finally below frees this call's slot before the new call needs one
      }
      // A stream cut off mid-answer ("terminated", "other side closed") is retried too: rehearsal
      // 2026-12-18 lost a whole change order to one dropped NVIDIA connection.
      const transient = status === 429 || status >= 500 || e.name === 'TimeoutError' || /fetch failed|ECONN|socket|terminated|other side closed|UND_ERR|premature close/i.test(e.message);
      if (!transient || attempt >= retries) throw e;
      await sleep(Math.min(1500 * 2 ** attempt, 20000));
    } finally { clearInterval(dog); release(); }
  }
}

export function killSwitch(on = true) { state.killed = !!on; save(); }
