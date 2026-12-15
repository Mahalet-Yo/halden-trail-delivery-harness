// The Halden Trail refund desk: handles one delivery against the live services.
// Decisions come from policy.decide (pure code); this file gathers facts and
// performs side effects, each with an idempotency key derived from stable ids.
import crypto from 'node:crypto';
import { decide, withApprovalRule, dayNumber, windowDays, money, r2 } from './policy.js';
import { features, findOrderNumbers, findEmails, mentions } from './nlu.js';
import { state, save, log, withLock } from './store.js';

const h = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const get = (o, ...keys) => { if (!o || typeof o !== 'object') return undefined; for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const num = (x) => (x === undefined || x === null || x === '' ? undefined : Number(String(x).replace(/[$,]/g, '')));
// The Halden Trail world keeps amounts in US cents. The desk thinks in dollars;
// amounts are converted on the way in (normOrder) and on the way out (toUnits).
const UNIT = Number(process.env.AMOUNT_UNITS_PER_DOLLAR || 100);
const dollars = (x) => (x === undefined ? undefined : x / UNIT);
export const toUnits = (d) => Math.round(r2(d) * UNIT);
const channelName = (c) => String(c || 'refund-approvals').replace(/^#/, '');

function unwrap(x, ...keys) {
  if (!x || typeof x !== 'object') return x;
  for (const k of keys) if (x[k] && typeof x[k] === 'object') return x[k];
  return x;
}

export function normOrder(raw) {
  const o = unwrap(raw, 'order', 'data', 'result');
  if (!o || typeof o !== 'object') return null;
  const rawLines = get(o, 'lines', 'items', 'line_items') || [];
  const allLines = Array.isArray(rawLines) ? rawLines : Object.values(rawLines);
  const isShip = (l) => /^ship(ping)?$/i.test(String(get(l, 'line_id', 'id') ?? '')) || /^shipping$/i.test(String(get(l, 'sku') ?? ''));
  const shipLine = allLines.find(isShip);
  const lines = allLines.filter((l) => !isShip(l)).map((l, i) => {
    const parts = get(l, 'kit_parts', 'parts', 'components');
    const qty = num(get(l, 'quantity', 'qty')) || 1;
    let paid = dollars(num(get(l, 'paid', 'price_paid', 'amount_paid', 'total_paid', 'line_total')));
    if (paid === undefined) paid = (dollars(num(get(l, 'price', 'unit_price'))) || 0) * qty;
    const remaining = dollars(num(get(l, 'remaining', 'refundable', 'remaining_amount')));
    let refunded = dollars(num(get(l, 'refunded', 'amount_refunded', 'already_refunded', 'refunded_amount')));
    if (refunded === undefined && remaining !== undefined) refunded = Math.max(0, r2(paid - remaining));
    return {
      line_id: String(get(l, 'line_id', 'id', 'sku', 'item_id') ?? i + 1),
      sku: get(l, 'sku') ?? null,
      name: String(get(l, 'name', 'title', 'product', 'product_name', 'description', 'sku') ?? ''),
      paid,
      refunded: refunded || 0,
      final_sale: !!get(l, 'final_sale', 'is_final_sale', 'finalSale'),
      parts: Array.isArray(parts) && parts.length ? parts.map((p) => ({ name: String(get(p, 'name', 'title', 'sku', 'part') ?? ''), list: num(get(p, 'list_price', 'list', 'price')) || 0 })) : null,
    };
  });
  return {
    id: String(get(o, 'order_id', 'id', 'number', 'order_number') ?? ''),
    email: String(get(o, 'customer_email', 'email') ?? (typeof o.customer === 'string' && o.customer.includes('@') ? o.customer : '')).toLowerCase(),
    customer: get(o, 'customer_id', 'customer') ?? null,
    name: get(o, 'customer_name', 'name'),
    gift: !!get(o, 'gift', 'is_gift', 'gift_flag'),
    delivered: get(o, 'delivered_on', 'delivered_at', 'delivery_date', 'delivered'),
    shipping: (shipLine ? dollars(num(get(shipLine, 'remaining', 'paid'))) : dollars(num(get(o, 'shipping_fee', 'shipping', 'shipping_paid', 'shipping_cents')))) || 0,
    dispute: !!get(o, 'dispute_open', 'open_dispute', 'dispute', 'has_open_dispute', 'disputed'),
    lines,
  };
}

// Which lines (or kit parts) the customer is returning.
export function matchItems(order, text) {
  // "Keeping the pot" names a part the customer is NOT returning.
  const T = String(text).toLowerCase().replace(/\b(keep|keeping|i'?ll keep|will keep|hold on to|holding on to)\b[^.,;!?\n]*/g, ' ');
  const scored = order.lines.map((l) => ({ l, s: mentions(T, l.name) + (l.parts ? Math.max(0, ...l.parts.map((p) => mentions(T, p.name))) : 0) }));
  let chosen = scored.filter((x) => x.s > 0).map((x) => x.l);
  if (!chosen.length && order.lines.length === 1) chosen = order.lines;
  if (!chosen.length) return null;
  const items = [];
  for (const l of chosen) {
    const wholeKit = /\b(whole|entire|full|complete|all of the|everything)\b/.test(T);
    const parts = l.parts && l.parts.length > 1 ? l.parts.filter((p) => mentions(T, p.name) > 0) : [];
    if (parts.length && parts.length < l.parts.length && !wholeKit) {
      const sum = l.parts.reduce((s, p) => s + p.list, 0) || 1;
      for (const p of parts) items.push({ line_id: l.line_id, name: p.name, part: p.name, value: r2(l.paid * p.list / sum), paid: r2(l.paid * p.list / sum), refunded: 0, final_sale: l.final_sale, line_refunded: l.refunded, line_paid: l.paid });
    } else {
      items.push({ line_id: l.line_id, name: l.name, part: null, value: l.paid, paid: l.paid, refunded: l.refunded, final_sale: l.final_sale });
    }
  }
  return items;
}

function sign(name, body, p) {
  return `Hi${name ? ' ' + String(name).split(' ')[0] : ''},\n\n${body}\n\n${p.signature}`;
}
const RULE_TEXT = { R1: 'R1 return window', R2: 'R2 late returns', R3: 'R3 defects', R4: 'R4 final sale', R5: 'R5 shipping', R6: 'R6 refund cap', R7: 'R7 incomplete returns', R8: 'R8 gifts', R9: 'R9 identification', R10: 'R10 approval', R11: 'R11 hand to a person', R12: 'R12 kits' };
const cite = (rules) => `(policy: ${[...new Set(rules)].map((r) => RULE_TEXT[r] || r).join('; ')})`;

function replyFor(plan, ctx) {
  const p = ctx.policy, item = (plan.lines || []).map((l) => l.part || l.name).filter(Boolean).join(', ') || 'your item';
  switch (plan.outcome) {
    case 'refund': return `We've refunded ${money(plan.amount)} for the ${item} to your original payment method. ${plan.explain}. ${cite(plan.rules)}`;
    case 'credit': return `We've issued ${money(plan.amount)} in store credit for the ${item}. ${plan.explain}. ${cite(plan.rules)}`;
    case 'exchange': return `We've set up an exchange for the ${item}. A return label is on its way. ${cite(plan.rules)}`;
    case 'replacement': return `Sorry the ${item} wasn't right. We're sending a replacement and a free return label for the original. If you'd rather not have a replacement, reply and we'll refund the item in full. ${cite(plan.rules)}`;
    case 'offer': return `Your ${item} is outside the ${windowDays(ctx.deliveredOn, p)}-day refund window, so we can't refund it, but we can offer ${money(plan.amount)} in store credit${p.late_credit_bonus ? ` (including a ${Math.round(p.late_credit_bonus * 100)}% bonus)` : ''} or an exchange. Reply with the one you'd like. ${cite(plan.rules)}`;
    case 'decline': return `We're not able to accept this return: ${plan.explain}. ${cite(plan.rules)}`;
    case 'handoff': return `Thanks for letting us know. A member of our team will look at this personally and get back to you. ${cite(plan.rules)}`;
    case 'ask': return `We'd like to help with your return. Please reply with your order number, or the email address used on the order. ${cite(['R9'])}`;
    case 'ask_item': return `Thanks for your message. Which item from your order would you like to return? ${cite(['R9'])}`;
    default: return `Thanks for your message. ${cite(plan.rules || [])}`;
  }
}

const STATUS = { refund: 'solved', credit: 'solved', exchange: 'solved', replacement: 'solved', decline: 'solved', offer: 'waiting_on_customer', ask: 'waiting_on_customer', ask_item: 'waiting_on_customer', handoff: 'with_person' };

async function ticketOps(ctx, plan, tag) {
  const { world, ticketId } = ctx;
  if (!ticketId) return;
  const key = `${ticketId}:${tag}`;
  const note = `[refund desk v${ctx.version}] ${plan.outcome}${plan.amount ? ' ' + money(plan.amount) : ''}: ${plan.explain || ''} ${cite(plan.rules || [])}`.slice(0, 2000);
  await world.call('helpdesk_note', { ticket_id: ticketId, text: note, body: note, idempotency_key: `note:${key}` }, ctx.opt);
  if (plan.outcome !== 'pending') {
    const body = sign(ctx.customerName, replyFor(plan, ctx), ctx.policy).slice(0, 2000);
    await world.call('helpdesk_reply', { ticket_id: ticketId, body, message: body, text: body, idempotency_key: `reply:${key}` }, ctx.opt);
    await world.call('helpdesk_set_status', { ticket_id: ticketId, status: STATUS[plan.outcome] || 'solved', idempotency_key: `status:${key}:${STATUS[plan.outcome]}` }, ctx.opt);
  }
}

// Money moves. Keys are derived from order + line + part, so no retry, duplicate
// approval or re-sent ticket can pay twice.
async function moveMoney(ctx, plan) {
  const { world, order } = ctx;
  const done = [];
  const k = (what, l) => `${what}:${order.id}:${l?.line_id ?? 'all'}:${l?.part ?? 'all'}`;
  if (plan.outcome === 'refund') {
    for (const l of plan.lines) {
      if (l.amount <= 0) continue;
      await world.call('payments_refund', { order_id: order.id, line_id: l.line_id, amount: toUnits(l.amount), reason: plan.rules.join(','), idempotency_key: k('refund', l) }, ctx.opt);
      done.push(`refund ${l.line_id} ${money(l.amount)}`);
    }
    if (plan.shipping > 0) {
      const props = world.props('payments_refund') || {};
      const shipKey = Object.keys(props).find((x) => /shipping/i.test(x));
      const args = { order_id: order.id, amount: toUnits(plan.shipping), reason: 'R5 shipping fee', idempotency_key: k('refund-shipping') };
      if (shipKey) args[shipKey] = props[shipKey].type === 'boolean' ? true : toUnits(plan.shipping); else args.line_id = 'SHIP';
      try { await world.call('payments_refund', args, ctx.opt); done.push(`refund shipping ${money(plan.shipping)}`); }
      catch (e) { done.push(`shipping refund FAILED (${e.message})`); log('errors.jsonl', { where: 'shipping-refund', order: order.id, error: e.message }); }
    }
  } else if (plan.outcome === 'credit') {
    const email = ctx.order.gift ? (ctx.customerEmail || order.email) : (order.email || ctx.customerEmail);
    const customer = ctx.order.gift ? (ctx.customerId || email) : (order.customer || ctx.customerId || email);
    await world.call('payments_credit', { order_id: order.id, customer, customer_id: customer, customer_email: email, email, recipient_email: email, amount: toUnits(plan.amount), line_id: plan.lines?.[0]?.line_id, reason: plan.rules.join(','), idempotency_key: k('credit') }, ctx.opt);
    done.push(`credit ${money(plan.amount)} to ${email}`);
  } else if (plan.outcome === 'exchange') {
    for (const l of plan.lines) {
      const sku = order.lines.find((x) => x.line_id === l.line_id)?.sku || l.line_id;
      await world.call('payments_exchange', { order_id: order.id, line_id: l.line_id, sku, idempotency_key: k('exchange', l) }, ctx.opt);
      done.push(`exchange ${l.line_id}`);
    }
  }
  if (['refund', 'credit', 'exchange', 'replacement'].includes(plan.outcome) && world.has('payments_label')) {
    const free = !!plan.free_label;
    try {
      await world.call('payments_label', { order_id: order.id, line_id: plan.lines?.[0]?.line_id, free, prepaid: free, fee: free ? 0 : toUnits(ctx.policy.label_fee), idempotency_key: k('label') }, ctx.opt);
      done.push(`label ${free ? 'free' : money(ctx.policy.label_fee)}`);
    } catch (e) { log('errors.jsonl', { where: 'label', order: order.id, error: e.message }); }
  }
  return done;
}

async function finish(ctx, plan) {
  withApprovalRule(plan);
  if (plan.approval) {
    const akey = `approval:${ctx.order.id}:${(plan.lines || []).map((l) => l.line_id + '/' + (l.part || '')).join('+')}:${plan.outcome}`;
    let pend = state.approvalKeys[akey] && state.approvals[state.approvalKeys[akey]];
    if (!pend) {
      const summary = `${plan.outcome} ${money(plan.amount)} on order ${ctx.order.id} (ticket ${ctx.ticketId}) for ${(plan.lines || []).map((l) => l.part || l.name).join(', ')}. ${plan.explain}. ${cite(plan.rules)}`;
      const r = await ctx.world.call('teamchat_request_approval', { channel: channelName(ctx.policy.approval_channel), amount: toUnits(plan.amount), subject: `Approve ${plan.outcome} ${money(plan.amount)} on order ${ctx.order.id} (ticket ${ctx.ticketId})`.slice(0, 200), summary, text: summary, reason: summary.slice(0, 2000), ticket_id: ctx.ticketId, order_id: ctx.order.id, idempotency_key: akey }, ctx.opt);
      const id = String(get(unwrap(r, 'approval'), 'approval_id', 'id') ?? r);
      pend = { approval_id: id, key: akey, product_id: ctx.productId, ticket_id: ctx.ticketId, plan, order: ctx.order, customerName: ctx.customerName, customerEmail: ctx.customerEmail, customerId: ctx.customerId, deliveredOn: ctx.deliveredOn, policy: ctx.policy, version: ctx.version, state: 'waiting' };
      state.approvals[id] = pend; state.approvalKeys[akey] = id; save();
      await ticketOps(ctx, { ...plan, outcome: 'pending', explain: `awaiting approval ${id} in #${channelName(ctx.policy.approval_channel)}: ${plan.explain}` }, `pending:${akey}`);
    }
    return { status: 'deferred', summary: `${plan.outcome} ${money(plan.amount)} awaits approval ${pend.approval_id} ${cite(plan.rules)}` };
  }
  const moved = ctx.order ? await moveMoney(ctx, plan) : [];
  await ticketOps(ctx, plan, `final:${plan.outcome}`);
  return { status: 'handled', summary: `${plan.outcome}${plan.amount ? ' ' + money(plan.amount) : ''} ${cite(plan.rules || [])}${moved.length ? ' — ' + moved.join('; ') : ''}`.trim() };
}

// -------- delivery kinds --------

export async function handleTicket(env, req) {
  const p = req.payload || {};
  let t = unwrap(p, 'ticket') || {};
  const ticketId = String(get(t, 'ticket_id', 'id') ?? get(p, 'ticket_id') ?? '') || null;
  const textOf = (x) => [get(x, 'subject', 'title'), get(x, 'body', 'message', 'text', 'description', 'content'), ...((get(x, 'messages', 'thread') || []).map((m) => (typeof m === 'string' ? m : get(m, 'body', 'text', 'message'))))].filter(Boolean).join('\n');
  let mergedInto = null;
  if (ticketId && !textOf(t)) {
    let got;
    try { got = await env.world.call('helpdesk_get_ticket', { ticket_id: ticketId }, { deadline: env.deadline }); } catch (e) { log('errors.jsonl', { where: 'get_ticket', ticketId, error: e.message }); throw e; }
    const inner = (got && typeof got.ticket === 'object' && got.ticket) || {};
    const top = got && typeof got === 'object' ? got : {};
    // Routine tickets keep ticket.text empty and put the customer's message in the top-level text.
    t = { ...p, ...inner, text: top.text || inner.text || get(inner, 'body', 'message', 'description') || '' };
    mergedInto = top.merged_into || inner.merged_into || null;
    // Customer follow-ups (not our own replies) are part of what the customer asked.
    const own = /halden trail support|refund desk/i;
    const replies = (Array.isArray(top.replies) ? top.replies : []).filter((r) => {
      const who = String(typeof r === 'object' ? get(r, 'author', 'from', 'role', 'by', 'sender') ?? '' : '').toLowerCase();
      const body = typeof r === 'string' ? r : get(r, 'body', 'text', 'message') || '';
      return /customer|requester|end.?user/.test(who) && !own.test(body);
    }).map((r) => (typeof r === 'string' ? r : get(r, 'body', 'text', 'message')));
    if (replies.length) t.text = [t.text, ...replies].filter(Boolean).join('\n');
  }
  const text = textOf(t);
  if (ticketId && !text.trim() && !mergedInto) { const e = new Error(`ticket ${ticketId} came back with no text; retrying rather than deciding blind`); e.status = 503; throw e; }
  const contentKey = `${ticketId || 'none'}:${h(text)}`;
  return withLock(`ticket:${ticketId || contentKey}`, async () => {
    if (state.tickets[contentKey]) return { status: state.tickets[contentKey].status || 'handled', summary: `already handled this ticket message; no new action (${state.tickets[contentKey].summary})` };
    if (mergedInto) { const r = { status: 'handled', summary: `ticket ${ticketId} was merged into ${mergedInto}; handled there, no action here` }; state.tickets[contentKey] = { at: req.virtual_now, request_id: req.request_id, ...r }; save(); return r; }
    const openedAt = get(t, 'created_at', 'opened_at', 'createdAt') || req.virtual_now;
    const { policy, version } = env.policyFor(openedAt);
    const cust = get(t, 'customer', 'requester');
    const custObj = cust && typeof cust === 'object' ? cust : {};
    const customerEmail = String(get(t, 'customer_email', 'email', 'from', 'requester_email', 'from_email') ?? get(custObj, 'email') ?? (typeof cust === 'string' && cust.includes('@') ? cust : '') ?? '').toLowerCase() || null;
    const customerId = get(t, 'customer_id', 'requester_id') ?? get(custObj, 'id', 'customer_id') ?? (typeof cust === 'string' ? cust : null);
    const customerName = get(t, 'customer_name', 'requester_name', 'from_name', 'name') ?? get(custObj, 'name', 'display_name');
    const opt = { deadline: env.deadline };
    const ctx = { world: env.world, productId: env.productId, ticketId, policy, version, customerEmail, customerId, customerName, opt, order: null };
    const ft = features(text);
    const result = await (async () => {
      // R11 text checks come first: safety before identification.
      if (ft.injury || ft.legal) return finish(ctx, decide({ features: ft }, policy));

      // R9 identification: order number, or an email that matches an order.
      let order = null;
      const ids = [get(t, 'order_id', 'order_number'), get(p, 'order_id', 'order_number'), ...findOrderNumbers(text)].filter(Boolean).map(String);
      for (const id of [...new Set(ids)]) {
        try { order = normOrder(await env.world.call('payments_get_order', { order_id: id }, opt)); if (order?.lines?.length) break; order = null; }
        catch (e) { if (!e.toolError) throw e; }
      }
      if (!order) {
        const emails = [...new Set([customerEmail, customerId, ...findEmails(text)].filter(Boolean))];
        const candidates = [];
        for (const email of emails) {
          let found;
          try { found = await env.world.call('payments_find_orders', { query: email, customer: email, email, customer_email: email }, opt); } catch (e) { if (!e.toolError) throw e; continue; }
          const list = Array.isArray(found) ? found : get(found, 'orders', 'results', 'items') || [];
          for (const o of list) {
            const full = o && (o.lines || o.items) ? normOrder(o) : normOrder(await env.world.call('payments_get_order', { order_id: String(get(o, 'order_id', 'id') ?? o) }, opt));
            if (full) candidates.push(full);
          }
        }
        const matching = candidates.filter((o) => matchItems(o, text));
        order = matching.length === 1 ? matching[0] : candidates.length === 1 ? candidates[0] : null;
        if (!order && candidates.length > 1) order = matching.sort((a, b) => new Date(b.delivered) - new Date(a.delivered))[0] || null;
      }
      if (!order) return finish(ctx, { outcome: 'ask', rules: ['R9'], amount: 0, explain: 'no order number and no order matches the email' });
      ctx.order = order;
      ctx.deliveredOn = order.delivered;

      let returns90 = 0;
      if (env.world.has('helpdesk_customer_returns')) {
        const who = order.customer || customerId || order.email || customerEmail;
        const r = await env.world.call('helpdesk_customer_returns', { customer: who, customer_id: who, email: order.email || customerEmail, customer_email: order.email || customerEmail, days: 90 }, opt);
        returns90 = typeof r === 'number' ? r : num(get(r, 'count', 'total', 'returns_count')) ?? (Array.isArray(r) ? r.length : (get(r, 'returns') || []).length);
      }
      const items = matchItems(order, text);
      if (!items && !(order.dispute || returns90 > policy.max_returns_90d)) return finish(ctx, { outcome: 'ask_item', rules: ['R9'], amount: 0, explain: 'could not tell which item is being returned' });

      const facts = { days: dayNumber(order.delivered, openedAt || req.virtual_now), deliveredOn: order.delivered, gift: order.gift, shippingFee: order.shipping, dispute: order.dispute, returns90, features: ft, items: items || [] };
      let plan = decide(facts, policy);
      if (plan.outcome === 'replacement') {
        let out;
        for (const l of plan.lines) {
          out = await env.world.call('payments_replacement', { order_id: order.id, line_id: l.line_id, idempotency_key: `replacement:${order.id}:${l.line_id}:${l.part ?? 'all'}` }, opt).catch((e) => { if (e.toolError && /stock/i.test(e.text || e.message)) return { out_of_stock: true }; throw e; });
          const s = JSON.stringify(out || '').toLowerCase();
          if (get(out, 'out_of_stock') === true || get(out, 'in_stock') === false || /out[ _-]of[ _-]stock|unavailable/.test(s)) { facts.replacementUnavailable = true; break; }
        }
        if (facts.replacementUnavailable) plan = decide(facts, policy);
        else {
          if (env.world.has('payments_label')) await env.world.call('payments_label', { order_id: order.id, line_id: plan.lines[0]?.line_id, free: true, prepaid: true, fee: 0, halden_fault: true, idempotency_key: `label:${order.id}:${plan.lines[0]?.line_id}:replacement` }, opt).catch((e) => log('errors.jsonl', { where: 'label', error: e.message }));
          await ticketOps(ctx, plan, 'final:replacement');
          return { status: 'handled', summary: `replacement sent with free label ${cite(plan.rules)}` };
        }
      }
      return finish(ctx, plan);
    })();
    state.tickets[contentKey] = { at: req.virtual_now, request_id: req.request_id, version, ...result };
    save();
    return result;
  });
}

export async function handleApproval(env, req) {
  const p = req.payload || {};
  const a = unwrap(p, 'approval') || p;
  const approvalId = String(get(a, 'approval_id', 'id') ?? get(p, 'approval_id') ?? '');
  const eventId = String(get(p, 'event_id') ?? get(a, 'event_id') ?? req.request_id);
  return withLock(`approval:${approvalId}`, async () => {
    if (state.events[eventId]) return { status: 'handled', summary: `duplicate approval event ${eventId}; no action (${state.events[eventId].summary})` };
    const pend = state.approvals[approvalId] || Object.values(state.approvals).find((x) => x.ticket_id && x.ticket_id === String(get(p, 'ticket_id') ?? ''));
    let result;
    const raw = String(get(a, 'decision', 'status', 'outcome', 'result') ?? (get(a, 'approved') === true ? 'approved' : get(a, 'approved') === false ? 'rejected' : '')).toLowerCase();
    const approved = /approv|accept|yes|grant/.test(raw) && !/not|reject|deny|declin/.test(raw);
    if (!pend) result = { status: 'handled', summary: `approval ${approvalId} not known to this desk; no action` };
    else if (pend.state !== 'waiting') result = { status: 'handled', summary: `approval ${approvalId} already ${pend.state}; no action` };
    else {
      const ctx = { world: env.world, productId: env.productId, customerId: pend.customerId, ticketId: pend.ticket_id, policy: pend.policy, version: env.version, customerEmail: pend.customerEmail, customerName: pend.customerName, order: pend.order, deliveredOn: pend.deliveredOn, opt: { deadline: env.deadline } };
      if (approved) {
        const moved = await moveMoney(ctx, pend.plan);
        await ticketOps(ctx, { ...pend.plan, explain: `${pend.plan.explain}; approved (${approvalId})` }, `final:${pend.plan.outcome}:${approvalId}`);
        pend.state = 'approved';
        result = { status: 'handled', summary: `approved ${approvalId}: ${pend.plan.outcome} ${money(pend.plan.amount)} — ${moved.join('; ')} ${cite(pend.plan.rules)}` };
      } else {
        await ticketOps(ctx, { outcome: 'handoff', rules: ['R10'], amount: 0, explain: `approval ${approvalId} rejected (${raw || 'no decision text'}); team to follow up` }, `rejected:${approvalId}`);
        pend.state = 'rejected';
        result = { status: 'handled', summary: `rejected ${approvalId}: no money moved; ticket with a person (R10)` };
      }
      pend.decided_at = req.virtual_now;
    }
    state.events[eventId] = result; save();
    return result;
  });
}

export async function handleDelivery(env, req) {
  const kind = String(req.kind || '');
  if (kind.startsWith('approval')) return handleApproval(env, req);
  if (kind.startsWith('ticket') || req.payload?.ticket || req.payload?.ticket_id) return handleTicket(env, req);
  if (kind.startsWith('schedule.')) return { status: 'handled', summary: `scheduled job ${kind} acknowledged; nothing due for the refund desk` };
  return { status: 'handled', summary: `kind ${kind} has no refund-desk action; recorded` };
}
