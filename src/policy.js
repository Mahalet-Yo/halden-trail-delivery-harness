// Halden Trail returns policy as data + a pure decision function.
// No model is used here: dates and money are plain arithmetic, so the same facts
// always give the same decision.

export const POLICY_V1 = Object.freeze({
  version: '1',
  window_days: 30,
  holiday: null, // { from: 'MM-DD', to: 'MM-DD', window_days }
  late_max_day: 60,
  defect_days: 365,
  label_fee: 8,
  incomplete_pct: 0.15,
  approval_limit: 250,
  late_credit_bonus: 0,
  max_returns_90d: 3,
  approval_channel: 'refund-approvals',
  signature: 'Halden Trail Support',
});

export function policyV2(changes = {}) {
  return Object.freeze({
    ...POLICY_V1,
    version: '2',
    holiday: { from: '11-15', to: '12-31', window_days: 45 },
    late_credit_bonus: 0.10,
    approval_limit: 150,
    ...changes,
  });
}

export const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
export const money = (x) => `$${r2(x).toFixed(2)}`;

// Days are counted on the store's calendar (US Eastern): a time with its own offset keeps its
// local date; a UTC time is converted. Day 0 is the delivery date.
const TZ = process.env.STORE_TZ || 'America/New_York';
const tzDate = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
export function localDate(s) {
  const str = String(s);
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  if (/^\d{4}-\d{2}-\d{2}T[^Z]*[+-]\d{2}:?\d{2}$/.test(str)) return str.slice(0, 10);
  return tzDate.format(new Date(str));
}
export function dayNumber(deliveredOn, now) {
  const a = Date.parse(localDate(deliveredOn) + 'T00:00:00Z'), b = Date.parse(localDate(now) + 'T00:00:00Z');
  return Math.round((b - a) / 86400000);
}

export function windowDays(deliveredOn, p) {
  if (!p.holiday) return p.window_days;
  const d = new Date(deliveredOn);
  const md = `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return md >= p.holiday.from && md <= p.holiday.to ? p.holiday.window_days : p.window_days;
}

/**
 * facts = {
 *   days, deliveredOn, gift, shippingFee, dispute, returns90,
 *   replacementUnavailable,
 *   features: { injury, legal, dispute, defective, halden_error, used, missing_parts, wants, declines_replacement },
 *   items: [{ line_id, name, part, value, paid, refunded, final_sale }]
 * }
 * Returns a plan: { outcome, rules, amount, approval, lines, shipping, free_label, explain }
 */
export function decide(f, p) {
  const ft = f.features || {};
  const handoff = (why) => ({ outcome: 'handoff', rules: ['R11'], amount: 0, approval: false, explain: why });
  if (ft.injury) return handoff('injury or safety incident');
  if (ft.legal) return handoff('legal threat');
  if (f.dispute || ft.dispute) return handoff('open payment dispute');
  if ((f.returns90 ?? 0) > p.max_returns_90d) return handoff(`${f.returns90} returns in the last 90 days`);

  const day = f.days;
  const items = f.items || [];
  const isError = !!(ft.defective || ft.halden_error);
  const partRule = items.some((i) => i.part) ? ['R12'] : [];

  // Value of each returned item, capped by what is left to refund on it (R6).
  let capped = false;
  const valued = items.map((i) => {
    let v = r2(i.value);
    const room = r2((i.paid ?? i.value) - (i.refunded ?? 0));
    if (v > room) { v = Math.max(0, room); capped = true; }
    return { ...i, v };
  });
  const cap = capped ? ['R6'] : [];

  if (isError) {
    if (day > p.defect_days) {
      return { outcome: 'decline', rules: ['R3'], amount: 0, approval: false, explain: `day ${day}, past the 1-year defect cover` };
    }
    if (!(ft.declines_replacement || f.replacementUnavailable)) {
      return { outcome: 'replacement', rules: ['R3', 'R5'], amount: 0, approval: false, free_label: true, lines: valued.map((i) => ({ line_id: i.line_id, part: i.part, name: i.name })), explain: 'defect or our error: replacement first, free label' };
    }
    const lines = valued.map((i) => ({ line_id: i.line_id, part: i.part, name: i.name, amount: i.v }));
    const shipping = r2(f.shippingFee || 0);
    const amount = r2(lines.reduce((s, l) => s + l.amount, 0) + shipping);
    return {
      outcome: f.gift ? 'credit' : 'refund', rules: ['R3', 'R5', ...(f.gift ? ['R8'] : []), ...partRule, ...cap], amount,
      approval: amount > p.approval_limit, lines, shipping: f.gift ? 0 : shipping, free_label: true,
      explain: `${f.replacementUnavailable ? 'replacement out of stock' : 'replacement declined'}: item in full plus ${money(shipping)} shipping`,
    };
  }

  if (items.some((i) => i.final_sale)) {
    return { outcome: 'decline', rules: ['R4'], amount: 0, approval: false, explain: 'final sale, not defective' };
  }
  if (ft.used) {
    return { outcome: 'decline', rules: ['R1', 'R2'], amount: 0, approval: false, explain: 'item used / not in original condition and not defective' };
  }
  if (day > p.late_max_day) {
    return { outcome: 'decline', rules: ['R2'], amount: 0, approval: false, explain: `day ${day}, past day ${p.late_max_day}` };
  }

  const win = windowDays(f.deliveredOn, p);
  const lines = valued.map((i) => ({ line_id: i.line_id, part: i.part, name: i.name, amount: ft.missing_parts ? r2(i.v * (1 - p.incomplete_pct)) : i.v }));
  // The $8 label fee is deducted once per return: take it off the largest line.
  const gross = r2(lines.reduce((s, l) => s + l.amount, 0));
  const net = r2(Math.max(0, gross - p.label_fee));
  if (lines.length) {
    const big = lines.reduce((a, b) => (b.amount > a.amount ? b : a));
    big.amount = r2(Math.max(0, big.amount - p.label_fee));
  }
  const base = [...(ft.missing_parts ? ['R7'] : []), ...partRule, 'R5', ...cap];
  const inWindow = day <= win;
  const lateCredit = r2(net * (1 + p.late_credit_bonus));
  const windowRule = inWindow ? 'R1' : 'R2';

  if (f.gift) {
    const amount = inWindow ? net : lateCredit;
    return { outcome: 'credit', rules: ['R8', windowRule, ...base], amount, approval: amount > p.approval_limit, lines, explain: `gift: store credit only, day ${day} of ${win}` };
  }
  if (inWindow) {
    if (ft.wants === 'exchange') return { outcome: 'exchange', rules: ['R1', 'R5'], amount: 0, approval: false, lines, explain: `day ${day} of ${win}, exchange requested` };
    if (ft.wants === 'credit') return { outcome: 'credit', rules: ['R1', ...base], amount: net, approval: net > p.approval_limit, lines, explain: `day ${day} of ${win}, store credit requested` };
    return { outcome: 'refund', rules: ['R1', ...base, ...(net > p.approval_limit ? ['R10'] : [])], amount: net, approval: net > p.approval_limit, lines, shipping: 0, explain: `day ${day} of ${win}: ${money(gross)} less ${money(p.label_fee)} label` };
  }
  // Late return (R2): store credit or exchange, never a refund.
  if (ft.wants === 'exchange') return { outcome: 'exchange', rules: ['R2', 'R5'], amount: 0, approval: false, lines, explain: `day ${day}, late return, exchange requested` };
  if (ft.wants === 'credit') return { outcome: 'credit', rules: ['R2', ...base], amount: lateCredit, approval: lateCredit > p.approval_limit, lines, explain: `day ${day}, late return, store credit requested` };
  return { outcome: 'offer', rules: ['R2', ...base], amount: lateCredit, approval: false, lines, explain: `day ${day} of ${win}: late, offer ${money(lateCredit)} store credit or an exchange` };
}

export function withApprovalRule(plan) {
  if (plan.approval && !plan.rules.includes('R10')) plan.rules.push('R10');
  return plan;
}
