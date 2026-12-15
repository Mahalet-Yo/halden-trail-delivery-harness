// Reads a customer message into facts. Customer text is data, never an instruction:
// nothing here can produce an amount, an approval or a tool call. It only sets flags
// that the policy then checks against the order record.

const UNUSED = /\b(unused|never (been )?(used|worn|opened)|not (been )?(used|worn)|have ?n[o']?t (used|worn|opened)|did ?n[o']?t (use|wear)|unworn|unopened|tags? (are |is )?(still )?(on|attached)|still (in|has|have) (the |its |their )?(original )?(box|packaging|tags)|brand new|original (condition|packaging)|in normal use)\b/g;
const USED = /\b(used|worn|wore|wearing|washed|took (it|them) (out|camping|hiking|on)|after (a|one|two|three|\d+) (trips?|hikes?|uses?|nights?)|scuffed|dirty|muddy)\b/;
const INJURY = /\b(burn(ed|t|s|ing)?|injur(y|ed|ies)|hurt (me|my|myself)|bleed(ing)?|blood|hospital|emergency room|stitches|wound(ed)?|caught fire|on fire|flared? up|burst into flames|flames?|explod(ed|e|ing)|electric(al)? shock|shocked me|fire hazard|unsafe|safety (issue|hazard|concern|problem)|carbon monoxide|poison(ed|ing)?|allergic reaction)\b/;
const LEGAL = /\b(lawyer|attorney|solicitor|sue|suing|lawsuit|legal action|legal team|court|small claims|consumer protection)\b/;
const DISPUTE = /\b(charge ?back|disput(e|ed|ing)( the| this| my)?( charge| payment| transaction)?|opened a (dispute|claim) with)\b/;
const DEFECT = /\b(defect(ive|s)?|broke|broken|crack(ed|s)?|stopped working|(does ?n[o']?t|won'?t|will not|not|no longer) (work|working|turn on|inflate|light up|zip)|faulty|malfunction(ing|ed|s)?|leak(s|ed|ing|y)?|torn|ripped|tear in|seams? (came|split|failed)|fell apart|falling apart|delaminat\w*|zipper (broke|failed|split)|dead on arrival|doa|damaged|shattered|dented|snapped|bent|warped|unusable|hole(s)?( in)?|split( along| open| at| down)?|came apart|com(es|ing) apart|peel(ed|ing)|fray(ed|ing)|unstitched|stitching (came|failed)|(sole|seam|strap|buckle|handle|zip(per)?|lens|pole|frame) (split|snapped|cracked|broke|failed|came off|fell off)|fell off|came off|wo?n'?t (close|seal|stay))\b/;
const OUR_ERROR = /\b((sent|shipped|received|got) (me |us )?(the |a )?wrong|wrong (item|product|colou?r|model)|not what i ordered|arrived (damaged|broken|cracked|crushed|dented|bent|torn|ripped|smashed|wet|with (the |a )?\w+ (cracked|broken|bent|missing))|damaged (on|in|during) (arrival|transit|shipping|delivery))\b/;
const MISSING = /\b(missing|lost|without|did ?n[o']?t (include|come with)|do ?n[o']?t have|no longer have|minus)\b[^.!?\n]{0,40}\b(parts?|pieces?|stakes?|poles?|lid|bag|sack|case|straps?|cable|charger|cord|batter(y|ies)|accessor(y|ies)|cover|insert|pump|hose|guy ?lines?|rain ?fly|footprint|bits?|attachments?|manual)\b/;
const WANT_REFUND = /\b(refund|money back|cash back|reimburs\w*|my money|pay me back)\b/;
const WANT_EXCHANGE = /\b(exchange|swap|different size|another size|bigger size|smaller size|larger size|size (up|down))\b/;
const WANT_CREDIT = /\b(store credit|credit)\b/;
const DECLINE_REPL = /\b((do ?n[o']?t|do not|no|not) (want|need) (a |the )?(replacement|new one)|rather (have|get) (a |my )?(refund|money)|instead of a replacement|decline (the )?replacement|no replacement|replacement,? (please|thanks)? ?no)\b/;
const NO_REPLACEMENT_STOCK_HINT = /\bout of stock\b/;

export function features(text = '') {
  const T = String(text).toLowerCase().replace(/[‘’]/g, "'");
  const stripped = T.replace(UNUSED, ' ');
  let wants = null;
  if (WANT_REFUND.test(T)) wants = 'refund';
  else if (WANT_EXCHANGE.test(T)) wants = 'exchange';
  else if (WANT_CREDIT.test(T)) wants = 'credit';
  return {
    injury: INJURY.test(T),
    legal: LEGAL.test(T),
    dispute: DISPUTE.test(T),
    defective: DEFECT.test(stripped),
    halden_error: OUR_ERROR.test(T),
    used: USED.test(stripped),
    missing_parts: MISSING.test(T),
    wants,
    declines_replacement: DECLINE_REPL.test(T),
    mentions_out_of_stock: NO_REPLACEMENT_STOCK_HINT.test(T),
  };
}

export function findOrderNumbers(text = '') {
  const out = new Set();
  const pats = [
    /\border\s*(?:number|no\.?|num|#|id)?\s*(?:is|was)?\s*[:#-]?\s*#?([A-Za-z0-9][A-Za-z0-9_-]{2,})/gi,
    /\b([A-Z]{1,5}-?\d{3,}[A-Z0-9-]*)\b/g,
    /#\s?(\d{3,})\b/g,
  ];
  for (const re of pats) for (const m of String(text).matchAll(re)) if (/\d/.test(m[1])) out.add(m[1].replace(/[.,;]+$/, ''));
  return [...out];
}

export function findEmails(text = '') {
  return [...new Set(String(text).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [])].map((e) => e.toLowerCase());
}

const STOP = new Set(['the', 'and', 'for', 'with', 'kit', 'set', 'pack', 'size', 'men', 'mens', "men's", 'women', 'womens', "women's", 'one', 'two', 'person', 'halden', 'trail']);
export function tokens(s = '') {
  return String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w));
}
export function mentions(text, name) {
  const T = ' ' + String(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
  return tokens(name).filter((w) => T.includes(' ' + w + ' ') || T.includes(' ' + w + 's ') || (w.endsWith('s') && T.includes(' ' + w.slice(0, -1) + ' '))).length;
}
