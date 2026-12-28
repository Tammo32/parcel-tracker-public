/**
 * Parcel Tracker — Gmail → Home Assistant → 17TRACK
 *
 * Every 15 minutes, looks for shipping emails, pulls out tracking numbers and
 * posts them to a Home Assistant webhook, which adds them to 17TRACK.
 *
 * Setup (one-off) — see README.md for the full walkthrough:
 *   1. Fill in the "Your settings" section of CONFIG below.
 *   2. Project Settings → Script Properties → add HA_WEBHOOK_URL
 *   3. Run installTrigger() once and approve the permissions.
 *
 * Handy functions to run from the editor:
 *   testExtract()  – dry run over recent shipping emails; logs what it WOULD send, sends nothing
 *   testWebhook()  – posts one known, already-tracked number to HA (should be skipped by HA)
 *   run()          – the real job (the trigger calls this)
 */

const CONFIG = {
  // ---------- Your settings (the example values below are fake — replace them) ----------
  // Your own email address(es). Anything sent from these is ignored, so your own
  // emails and forwards never get treated as shipping notifications.
  MY_ADDRESSES: ['you@example.com'],
  // A tracking number that is ALREADY in your 17TRACK list. Only used by testWebhook().
  TEST_TRACKING_NUMBER: 'AB123456789AU',

  // ---------- Tuning (defaults are fine for most people) ----------
  // How far back each run looks. Processed threads get a label, so overlap is harmless.
  SEARCH_WINDOW: 'newer_than:2d',
  PROCESSED_LABEL: 'Parcel Tracker/Done',
  // Senders whose "shipped" emails never contain the tracking number — don't nag about them.
  NO_ALERT_SENDERS: [/@ebay\./i, /amazon\.com/i],
  MAX_REMEMBERED: 300,
};

const QUERY_TERMS =
  '(subject:(shipped OR dispatched OR "on its way" OR "on the way" OR tracking OR "track advice" OR shipment OR "out for delivery" OR "ready to collect" OR "collection notification") ' +
  'OR from:(auspost.com.au OR startrack.com.au OR ups.com OR dhl.com OR aramex OR fastway OR couriersplease OR sendle OR tnt.com OR fedex.com OR aliexpress.com OR "shipment-tracking@amazon.com.au")) ' +
  '-in:sent -in:chats -subject:(receipt OR invoice OR confirmed OR confirmation OR survey OR review OR refund OR "auto reply")';

// URL patterns that carry the tracking number (checked against the HTML body).
const URL_PATTERNS = [
  /auspost\.com\.au\/(?:mypost\/)?track\/(?:#\/)?details\/([A-Z0-9]{8,40})/i,
  /auspost\.com\.au\/[^"'\s]*[?&](?:id|trackIds|articleId)=([A-Z0-9]{8,40})/i,
  /startrack\.com\.au\/track\/(?:details\/|search\?id=)([A-Z0-9]{8,40})/i,
  /aramex\.com\.au\/tools\/track\?l=([A-Z0-9]{8,40})/i,
  /couriersplease\.com\.au\/[^"'\s]*[?&](?:id|ticketNumber|consignment)=([A-Z0-9]{8,40})/i,
  /sendle\.com\/tracking\?ref=([A-Z0-9]{6,40})/i,
  /ups\.com\/[^"'\s]*[?&](?:tracknum|trackNums|InquiryNumber1)=(1Z[A-Z0-9]{16})/i,
  /dhl\.com\/[^"'\s]*[?&](?:AWB|tracking-id|trackingNumber)=([A-Z0-9]{8,40})/i,
  /17track\.net\/[^"'\s]*[?&#]nums=([A-Z0-9]{8,40})/i,
];

// Text patterns (checked against subject + plain body).
const TEXT_PATTERNS = [
  /track(?:ing)?\s*advice\s*article\s+([A-Z0-9]{8,40})/i,
  /tracking\s*(?:number|no\.?|#|id|code|ref(?:erence)?)\s*(?:is)?\s*[:#\-|*]*\s*[\[*]*\s*([A-Z0-9][A-Z0-9\-]{6,39})/i,
  /consignment\s*(?:number|no\.?|#)?\s*[:#\-|]*\s*([A-Z0-9][A-Z0-9\-]{6,39})/i,
  /tracking number[^.\n|]{0,30}?\bis\s+([A-Z0-9]{8,40})\b/i,
  /tracking number\s*\|[\s\S]{0,80}?\[\s*([A-Z0-9]{8,40})\s*\]/i,
  /\b(1Z[A-Z0-9]{16})\b/,
];

function run() {
  const label = getOrCreateLabel_(CONFIG.PROCESSED_LABEL);
  const threads = GmailApp.search(`${CONFIG.SEARCH_WINDOW} ${QUERY_TERMS} -label:${labelQuery_(CONFIG.PROCESSED_LABEL)}`, 0, 50);
  const sent = loadSent_();
  for (const thread of threads) {
    try {
      for (const msg of thread.getMessages()) {
        processMessage_(msg, sent, false);
      }
      thread.addLabel(label);
    } catch (e) {
      console.error(`Thread ${thread.getId()} failed, will retry next run: ${e}`);
    }
  }
  saveSent_(sent);
}

function processMessage_(msg, sent, dryRun) {
  const subject = msg.getSubject() || '';
  const from = msg.getFrom() || '';
  // Ignore person-to-person chatter (replies/forwards, or anything you sent yourself).
  if (/^\s*(re|fwd?|aw)\s*:/i.test(subject)) return;
  if (CONFIG.MY_ADDRESSES.some(a => from.toLowerCase().indexOf(a.toLowerCase()) !== -1)) return;
  const nums = extractNumbers_(msg);
  const name = itemLabel_(msg, from, subject);

  if (nums.length === 0) {
    const looksLikeShipping = /shipped|dispatched|on its way|on the way|tracking|shipment/i.test(subject);
    const muted = CONFIG.NO_ALERT_SENDERS.some(re => re.test(from));
    // Only nag for automated senders, not a person emailing about 'tracking'.
    const automated = /no-?reply|noreply|notif|orders?@|shop|store|support|info@|dispatch|shipping|despatch|hello@|sales@|mailer|team@/i.test(from);
    if (looksLikeShipping && automated && !muted) {
      if (dryRun) { console.log(`NO NUMBER  | ${name} | ${subject}`); return; }
      const key = 'nonum:' + msg.getId();
      if (!sent.includes(key)) {
        postToHA_({ type: 'no_number', name: name, subject: subject });
        sent.push(key);
      }
    }
    return;
  }

  const eta = extractEta_(msg);
  for (const num of nums) {
    if (dryRun) { console.log(`WOULD ADD  | ${num} | ${name}${eta ? ` | ETA ${eta.from}${eta.to !== eta.from ? ' to ' + eta.to : ''}` : ''}`); continue; }
    // Re-send an already-added number only when the email brings a new delivery estimate.
    const etaKey = eta ? `eta:${num}:${eta.from}:${eta.to}` : null;
    if (sent.includes(num) && (!etaKey || sent.includes(etaKey))) continue;
    postToHA_({ type: 'add', tracking_number: num, name: name, subject: subject,
                eta_from: eta ? eta.from : '', eta_to: eta ? eta.to : '' });
    if (!sent.includes(num)) sent.push(num);
    if (etaKey) sent.push(etaKey);
  }
}

function extractNumbers_(msg) {
  const found = new Set();
  const html = (msg.getBody() || '') + '\n' + (msg.getPlainBody() || '');
  const text = (msg.getSubject() || '') + '\n' + (msg.getPlainBody() || '');
  const orderNums = new Set((text.match(/order\s*(?:number|no\.?|#|id)?\s*[:#]?\s*([A-Z0-9\-]{5,})/gi) || [])
    .map(s => s.replace(/order\s*(?:number|no\.?|#|id)?\s*[:#]?\s*/i, '').replace(/-/g, '').toUpperCase()));

  for (const re of URL_PATTERNS) {
    const g = new RegExp(re.source, 'gi');
    let m;
    while ((m = g.exec(html)) !== null) found.add(clean_(m[1]));
  }
  if (found.size === 0) {
    for (const re of TEXT_PATTERNS) {
      const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
      let m;
      while ((m = g.exec(text)) !== null) found.add(clean_(m[1]));
    }
  }
  return [...found].filter(n => isPlausible_(n) && !orderNums.has(n));
}

function clean_(s) { return String(s).toUpperCase().replace(/[^A-Z0-9]/g, ''); }

function isPlausible_(n) {
  if (n.length < 8 || n.length > 40) return false;
  const digits = (n.match(/\d/g) || []).length;
  return digits >= 4;
}

function shopName_(from) {
  let d = (from.match(/^\s*"?([^"<]+?)"?\s*</) || [])[1] || from.replace(/<.*>/, '').trim() || 'Parcel';
  d = d.replace(/\.com(\.au)?$/i, '').replace(/\s+(Pty\.?\s*)?Ltd\.?$/i, '').trim();
  return d;
}

// Builds a readable 17TRACK name: "<first item> +N (<shop>)", falling back to "<shop>: <subject>".
function itemLabel_(msg, from, subject) {
  const MAX = 60;
  const shop = shopName_(from);
  const cleanSubj = subject.replace(/^(re|fwd?):\s*/i, '').replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]/gu, '').trim();
  const body = msg.getPlainBody() || '';
  const items = [];

  // Shopify-style "Item name × 1" (names can wrap over lines, so work per paragraph).
  const parts = body.split(/Items in this shipment|Items shipped|Shipment items|Order summary/i);
  const section = parts.length > 1 ? parts[1] : body;
  for (const para of section.split(/\n\s*\n/)) {
    const t = para.replace(/\s+/g, ' ').trim();
    const m = t.match(/^(.{3,120}?)\s+(?:\u00d7|x)\s*\d+\b/);
    if (m && !/total|subtotal|shipping|tax|discount/i.test(m[1])) items.push(m[1].trim());
  }
  // Table style: "| Items | Qty |" then "| <item> | 1 |".
  if (!items.length) {
    const tb = body.match(/\|\s*Items?\s*\|\s*Qty\s*\|[^\n]*\n(?:\|[\s\-|:]+\|\s*\n)?\|\s*([^|\n]{3,120}?)\s*\|\s*\d+\s*\|/i);
    if (tb) items.push(tb[1].replace(/\s+SKU:.*$/i, ''));
  }
  // Heading style: "<item>\n-----\n\nQuantity: 1".
  if (!items.length) {
    const re = /([^\n]{3,120})\n-{3,}\s*\n\s*Quantity:\s*\d+/gi;
    let m; while ((m = re.exec(body)) !== null) items.push(m[1].trim());
  }
  // Item named in the subject: Amazon 'Shipped: "X"' / 'order of "X"', eBay/AliExpress 'Order update: X'.
  if (!items.length) {
    const q = cleanSubj.match(/["\u201c]([^"\u201d]{3,})["\u201d]/);
    const c = cleanSubj.match(/(?:order update|shipped|posted|on its way|dispatched)\s*:\s*(.{3,})$/i);
    if (q) items.push(q[1]); else if (c) items.push(c[1]);
  }
  if (!items.length) {
    const ord = cleanSubj.match(/order\s*#?\s*([A-Z0-9][A-Z0-9\-]{3,})/i);
    return (ord ? `${shop} order ${ord[1]}` : `${shop}: ${cleanSubj}`).slice(0, MAX);
  }

  const first = items[0].replace(/^\*[^*]*\*\s*/, '').replace(/(\.\.\.|\u2026)$/, '').trim();
  const suffix = `${items.length > 1 ? ' +' + (items.length - 1) : ''} (${shop})`;
  return first.slice(0, Math.max(15, MAX - suffix.length)).trim() + suffix;
}

// ---------- Delivery estimates ----------
const MONTHS_FULL = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const DATE_RE = "(?:today|tomorrow|(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\\.?,?\\s+)?(?:\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?[a-z]{3,9}\\.?|[a-z]{3,9}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?)(?:,?\\s+\\d{4})?|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?)";
const RANGE_RE = "(?:\\s*(?:-|–|to|and)\\s*(" + DATE_RE + "))?";
const ETA_PATTERNS = [
  "(?:estimated|expected|scheduled)\\s+(?:delivery|arrival)(?:\\s+date)?(?:\\s+(?:by|on|between|is))?\\s*:?\\s*(" + DATE_RE + ")" + RANGE_RE,
  "expect(?:ed)?\\s+(?:it|your\\s+(?:parcel|order|delivery|item))?\\s*(?:to\\s+arrive\\s+)?(?:by|on|between)\\s+(" + DATE_RE + ")" + RANGE_RE,
  "(?:arriving|arrives|due|delivery|delivered)\\s*(?:by|on|between)?\\s*:?\\s*(" + DATE_RE + ")" + RANGE_RE,
];

function monthIndex_(w) {
  w = w.replace(/\./g, '');
  if (w.length < 3) return -1;
  return MONTHS_FULL.findIndex(m => m.startsWith(w));
}

function parseDate_(s, ref) {
  s = s.toLowerCase().replace(/\s+/g, ' ').trim();
  const base = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate());
  if (s === 'today') return base;
  if (s === 'tomorrow') return new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1);
  let d, m, y = null, r;
  if ((r = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/))) {
    d = +r[1]; m = +r[2] - 1; if (r[3]) { y = +r[3]; if (y < 100) y += 2000; }
  } else {
    s = s.replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,? /, '');
    if ((r = s.match(/^(\d{1,2})(?:st|nd|rd|th)? (?:of )?([a-z.]{3,10})(?:,? (\d{4}))?$/))) {
      d = +r[1]; m = monthIndex_(r[2]); if (r[3]) y = +r[3];
    } else if ((r = s.match(/^([a-z.]{3,10}) (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?$/))) {
      m = monthIndex_(r[1]); d = +r[2]; if (r[3]) y = +r[3];
    } else return null;
  }
  if (!(m >= 0 && m <= 11 && d >= 1 && d <= 31)) return null;
  let dt = new Date(y || base.getFullYear(), m, d);
  if (dt.getDate() !== d) return null;
  if (!y && (dt - base) / 864e5 < -30) dt = new Date(base.getFullYear() + 1, m, d);
  const diff = (dt - base) / 864e5;
  return (diff < -7 || diff > 120) ? null : dt;
}

function fmtDate_(dt) {
  const p = n => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`;
}

// Returns {from, to} as YYYY-MM-DD, or null when the email gives no usable estimate.
function extractEta_(msg) {
  const text = ((msg.getSubject() || '') + '\n' + (msg.getPlainBody() || '')).replace(/[*|]/g, ' ').replace(/\s+/g, ' ');
  const ref = msg.getDate();
  for (const src of ETA_PATTERNS) {
    const g = new RegExp(src, 'gi');
    let m;
    while ((m = g.exec(text)) !== null) {
      const a = parseDate_(m[1], ref);
      if (!a) continue;
      let b = m[2] ? parseDate_(m[2], ref) : null;
      if (!b || b < a) b = a;
      return { from: fmtDate_(a), to: fmtDate_(b) };
    }
  }
  return null;
}

function postToHA_(payload) {
  const url = PropertiesService.getScriptProperties().getProperty('HA_WEBHOOK_URL');
  if (!url) throw new Error('HA_WEBHOOK_URL script property is not set');
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  if (code >= 300) throw new Error(`HA webhook returned ${code}: ${res.getContentText().slice(0, 200)}`);
  console.log(`Sent to HA (${code}): ${JSON.stringify(payload)}`);
}

function loadSent_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('SENT') || '[]'); }
  catch (e) { return []; }
}

function saveSent_(sent) {
  PropertiesService.getScriptProperties().setProperty('SENT', JSON.stringify(sent.slice(-CONFIG.MAX_REMEMBERED)));
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function labelQuery_(name) { return name.toLowerCase().replace(/[ \/]/g, '-'); }

function installTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'run')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('run').timeBased().everyMinutes(15).create();
  console.log('Trigger installed: run() every 15 minutes');
}

// ---------- Tests ----------

function testExtract() {
  const threads = GmailApp.search(`newer_than:4y ${QUERY_TERMS}`, 0, 60);
  console.log(`Checking ${threads.length} threads (dry run, nothing sent)`);
  for (const t of threads) {
    for (const m of t.getMessages()) processMessage_(m, [], true);
  }
}

function testWebhook() {
  // Already tracked in 17TRACK, so HA should skip it quietly.
  postToHA_({ type: 'add', tracking_number: CONFIG.TEST_TRACKING_NUMBER, name: 'Webhook test', subject: 'Webhook test',
              eta_from: '2026-12-16', eta_to: '2026-12-22' });
}
