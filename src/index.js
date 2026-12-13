// BTL Label Autopilot
// Buys and prints shipping labels by itself when you make a sale.
//
//   Sale on Etsy / eBay / Shopify / ...  ->  Shippo imports the order
//   Every 5 minutes this Worker asks Shippo for new paid orders, buys the cheapest label
//   (under your price cap) and puts it in a print queue: the "mailbox".
//   A BTL Print Bridge next to your label printer checks the mailbox every few seconds
//   and prints whatever is in it, with your item codes stamped on the label.
//
// Settings live on the Worker's own page (/admin), so nothing here needs editing.
// Secrets (Cloudflare -> this Worker -> Settings -> Variables and Secrets):
//   SHIPPO_API_KEY          required. Your live Shippo API key (starts with shippo_live_).
//   ADMIN_PASSWORD          required. Password for the settings page.
//   STRIPE_WEBHOOK_SECRET   optional, only for your own Stripe checkout (starts with whsec_).
//   STRIPE_API_KEY          optional, with STRIPE_WEBHOOK_SECRET: a restricted key with
//                           "Checkout Sessions: Read" (starts with rk_live_).
// Storage: a KV namespace bound as LABELS (the Deploy button makes it for you).
//
// https://github.com/BTLtech1/btl-label-autopilot   Made by BTL.

const VERSION = "1.4.0";
const DAY = 60 * 60 * 24;
const KEEP_ORDERS = DAY * 60;   // how long "already handled" markers are kept
const KEEP_JOBS = DAY * 14;     // printed or not, labels leave the queue after this
const MAX_PER_CHECK = 8;        // orders handled per check (keeps inside the free plan's limits)
const SKIP_APPS = ["Shippo", "CSV_Import"]; // orders made by hand or by this Worker itself

const DEFAULTS = {
  autoBuy: false,
  capCents: 800,
  carriers: "usps",                   // "usps" or "any"
  packages: [{ name: "6x9 bubble mailer", length: 9, width: 6, height: 1 }],
  printers: [{ id: "main", name: "Label printer" }],   // each has its own bridge and queue token
  mixedPrinter: "main",               // orders whose items belong to different printers
  defaultOz: 4,
  from: { name: "", street1: "", street2: "", city: "", state: "", zip: "", email: "", phone: "" },
  stores: "",                         // blank = every store connected in Shippo
  rules: [],                          // [{ match: "gen 3", code: "G3", oz: 1.5 }]
  showSite: true,
  siteTags: { Etsy: "ET", eBay: "EB", Shopify: "SH", Amazon: "AZ", WooCommerce: "WC", Stripe: "ST" },
  testKey: "",
  // When labels are bought: "now" (as soon as an order is seen), "delay" (wait so buyers can
  // cancel), or "times" (in batches at set times of day, in your time zone).
  timing: { mode: "now", delayMin: 60, times: "07:00", tz: "America/Los_Angeles" },
  heldSlips: true,   // print a "NEEDS YOU" slip when a label isn't bought
  saturdaySlip: false, // on Saturdays, print a "NO MAIL SUNDAY" reminder after the day's first label (off unless ticked)
};

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkOrders(env).catch((e) => console.log("check error", e.message)));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (!env.LABELS) return text("The LABELS storage (KV namespace) isn't connected to this Worker. See the README.", 500);
    if (p.startsWith("/print/")) return printRoute(request, url, env);
    if (p === "/stripe" && request.method === "POST") return stripeHook(request, env);
    if (p === "/admin" || p.startsWith("/admin/")) return adminRoute(request, url, env);
    if (p === "/") return Response.redirect(url.origin + "/admin", 302);
    return text("Not found", 404);
  },
};

// ---------------------------------------------------------------- settings
async function getSettings(env) {
  const s = (await env.LABELS.get("settings", "json")) || {};
  return {
    ...DEFAULTS, ...s,
    printers: s.printers?.length ? s.printers : DEFAULTS.printers,
    packages: s.packages?.length ? s.packages : s.parcel ? [{ name: "Package", ...s.parcel }] : DEFAULTS.packages,
    from: { ...DEFAULTS.from, ...(s.from || {}) },
    siteTags: { ...DEFAULTS.siteTags, ...(s.siteTags || {}) },
    timing: { ...DEFAULTS.timing, ...(s.timing || {}) },
  };
}

// KV keys per printer: the first printer ("main") keeps the original names.
const pk = (base, id) => (!id || id === "main" ? base : `${base}:${id}`);

async function printToken(env, id = "main") {
  let t = await env.LABELS.get(pk("print_token", id));
  if (!t) { t = randomToken(); await env.LABELS.put(pk("print_token", id), t); }
  return t;
}

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" }[c]));
}

const fromReady = (s) => !!(s.from.name && s.from.street1 && s.from.city && s.from.state && s.from.zip && s.from.email && s.from.phone);

// ---------------------------------------------------------------- codes and weights
// A rule matches when the item title contains its words. "a|b" means a OR b. First match wins.
function ruleFor(title, rules) {
  const t = (title || "").toLowerCase();
  return rules.find((r) => r.match && r.match.toLowerCase().split("|").some((m) => m.trim() && t.includes(m.trim())));
}

function codesFor(lines, rules) {
  return lines.map((li) => {
    const r = ruleFor(li.title, rules);
    const code = r ? r.code : (li.title || "ITEM").split(/\s+/).slice(0, 2).join(" ").toUpperCase();
    return (li.quantity > 1 ? `${li.quantity}x ` : "") + code;
  }).join(", ");
}

// The package for an order: the biggest one any of its items needs (items with no rule use package 1).
function packageFor(lines, s) {
  const pk = s.packages;
  let best = pk[0];
  for (const li of lines) {
    const r = ruleFor(li.title, s.rules);
    const p = pk[r && Number.isInteger(r.pkg) ? r.pkg : 0] || pk[0];
    if (p.length * p.width * p.height > best.length * best.width * best.height) best = p;
  }
  return best;
}

// The printer for an order: the one its items belong to, or the "mixed orders" printer.
function printerFor(lines, s) {
  const ids = new Set(s.printers.map((p) => p.id));
  const want = new Set(lines.map((li) => { const r = ruleFor(li.title, s.rules); return r && ids.has(r.prn) ? r.prn : s.printers[0].id; }));
  if (want.size === 1) return [...want][0];
  return ids.has(s.mixedPrinter) ? s.mixedPrinter : s.printers[0].id;
}

function ouncesFor(lines, rules, fallbackOz) {
  let total = 0, known = true;
  for (const li of lines) {
    const r = ruleFor(li.title, rules);
    if (r && Number(r.oz) > 0) total += Number(r.oz) * (li.quantity || 1);
    else known = false;
  }
  return known && total > 0 ? total : fallbackOz;
}

// Store tag: built-in ones, then your own (matched ignoring case), else the first two letters.
function tagFor(app, s) {
  if (s.siteTags[app]) return s.siteTags[app];
  const own = (s.customTags || []).find((c) => c.store.toLowerCase() === app.toLowerCase());
  return own ? own.tag : app.slice(0, 2).toUpperCase();
}

function labelText(codes, siteTag) {
  return [codes, siteTag].filter(Boolean).join(" / ").replace(/[^\x20-\x7e]/g, "").slice(0, 60);
}

// ---------------------------------------------------------------- Shippo
async function shippo(path, key, body) {
  const res = await fetch(`https://api.goshippo.com${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `ShippoToken ${key}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function shippoError(data) {
  const msgs = [];
  const walk = (v) => {
    if (!v) return;
    if (typeof v === "string") msgs.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object") { if (v.text) msgs.push(v.text); else Object.values(v).forEach(walk); }
  };
  walk(data.messages || data.detail || data);
  return msgs.slice(0, 3).join("; ");
}

// Rates the parcel, buys the cheapest allowed label, downloads the picture and queues it.
async function buyAndQueue(env, s, key, { addressTo, oz, orderId, ref, labelWords, capCents, pkg, printer }) {
  const box = pkg || s.packages[0];
  const from = { ...s.from, country: "US" };
  const shipment = await shippo("/shipments/", key, {
    address_from: from,
    address_to: addressTo,
    parcels: [{ length: String(box.length), width: String(box.width), height: String(box.height),
                distance_unit: "in", weight: Number(oz).toFixed(2), mass_unit: "oz" }],
    async: false,
    metadata: ref,
  });
  if (!shipment.ok) return { ok: false, reason: `Shippo couldn't price this shipment: ${shippoError(shipment.data) || shipment.status}` };
  let rates = shipment.data.rates || [];
  if (s.carriers === "usps") rates = rates.filter((r) => /usps/i.test(r.provider || ""));
  if (!rates.length) {
    return { ok: false, reason: s.carriers === "usps" ? "Shippo offered no USPS rates for this address" : "Shippo offered no rates for this address" };
  }
  rates.sort((a, b) => parseFloat(a.amount) - parseFloat(b.amount));
  const rate = rates[0];
  const cents = Math.round(parseFloat(rate.amount) * 100);
  const cap = capCents ?? s.capCents;
  if (cents >= cap) return { ok: false, reason: `cheapest label is $${rate.amount}, at or over your $${(cap / 100).toFixed(2)} limit` };

  const tx = await shippo("/transactions/", key, {
    rate: rate.object_id, label_file_type: "PNG", async: false, metadata: ref, ...(orderId ? { order: orderId } : {}),
  });
  if (!tx.ok || tx.data.status !== "SUCCESS" || !tx.data.label_url) {
    return { ok: false, reason: `label purchase failed: ${shippoError(tx.data) || tx.status}` };
  }
  const img = await fetch(tx.data.label_url);
  if (!img.ok) return { ok: false, reason: "label bought, but it couldn't be downloaded; print it from Shippo", tracking: tx.data.tracking_number };
  await queueJob(env, await img.arrayBuffer(), labelWords, printer || s.printers[0].id);
  if (!String(key).startsWith("shippo_test_")) await saturdaySlip(env, s, printer || s.printers[0].id);
  return { ok: true, tracking: tx.data.tracking_number, cost: rate.amount, service: `${rate.provider} ${rate.servicelevel?.name || ""}`.trim() };
}

// ---------------------------------------------------------------- marketplace orders (via Shippo)
// ---------------------------------------------------------------- timing
// Minutes from UTC to the given time zone right now (e.g. -480 for Pacific standard time).
function tzOffsetMin(tz, now = new Date()) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric",
      day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(now).map((x) => [x.type, x.value]));
    return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - now.getTime()) / 60000);
  } catch { return 0; }
}
const batchTimes = (t) => String(t.times || "").split(/[,\s]+/).map((x) => /^(\d{1,2}):(\d{2})$/.exec(x)).filter(Boolean).map((m) => +m[1] * 60 + +m[2]).filter((m) => m < 1440);

// The most recent scheduled batch time at or before now (as a timestamp), or 0.
function lastBatchTime(t, now = Date.now()) {
  const off = tzOffsetMin(t.tz, new Date(now)) * 60000, local = now + off, day = Math.floor(local / 86400000) * 86400000;
  let best = 0;
  for (const m of batchTimes(t)) for (const d of [day, day - 86400000]) { const at = d + m * 60000 - off; if (at <= now && at > best) best = at; }
  return best;
}
function nextBatchText(t, now = Date.now()) {
  const off = tzOffsetMin(t.tz, new Date(now)) * 60000, local = now + off, day = Math.floor(local / 86400000) * 86400000;
  let next = Infinity;
  for (const m of batchTimes(t)) for (const d of [day, day + 86400000]) { const at = d + m * 60000 - off; if (at > now && at < next) next = at; }
  return next === Infinity ? "no batch times set" : new Date(next).toLocaleString("en-US", { timeZone: t.tz, weekday: "short", hour: "numeric", minute: "2-digit" });
}

// May an order placed at placedMs be bought now? "times" mode opens a 30-minute window at each batch time.
async function mayBuy(env, s, placedMs, now = Date.now()) {
  const t = s.timing;
  if (t.mode === "delay") return now - placedMs >= Math.max(0, Number(t.delayMin) || 0) * 60000;
  if (t.mode === "times") {
    const at = lastBatchTime(t, now);
    return !!at && now - at < 30 * 60000 && placedMs <= at;
  }
  return true;
}

// Fixes a common buyer typo before the address goes to Shippo: the house number alone on the first
// street line and the street on the second ("2019" + "E Silver St", often from typing "2019, E Silver St").
// Shippo then reads the street as an apartment and can't verify it. Also drops a comma right after the
// house number. Anything else is left exactly as the buyer typed it. Accepts a Shippo address object
// (or its id, which is passed through untouched).
const UNIT_WORD = /^(apt|apartment|unit|ste|suite|#|bldg|building|fl|floor|rm|room|lot|spc|space|trlr|pmb|po box|p\.?o\.? box)\b/i;
function tidyAddress(a) {
  if (!a || typeof a !== "object") return a;
  let s1 = String(a.street1 || "").trim(), s2 = String(a.street2 || "").trim();
  const numOnly = /^(\d+[A-Za-z]?(-\d+)?)\s*,?$/.exec(s1);
  if (numOnly && s2 && /^[A-Za-z]/.test(s2) && !UNIT_WORD.test(s2)) { s1 = `${numOnly[1]} ${s2}`; s2 = ""; }
  s1 = s1.replace(/^(\d+[A-Za-z]?)\s*,\s+/, "$1 ");
  if (s1 === String(a.street1 || "").trim() && s2 === String(a.street2 || "").trim()) return a.object_id || a;
  const out = {};
  for (const k of ["name", "company", "street1", "street2", "city", "state", "zip", "country", "email", "phone"]) if (a[k] != null) out[k] = a[k];
  out.street1 = s1; out.street2 = s2;
  return out;
}

// A big "NEEDS YOU" slip for an order whose label wasn't bought, so it isn't forgotten.
// It's a blank picture plus a note the bridge prints large (bridge firmware 1.9.6+).
const BLANK_PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
async function queueHeldNote(env, s, { ref, codes, reason, country, app, printer }) {
  if (!s.heldSlips) return;
  const intl = country && String(country).toUpperCase() !== "US";
  const price = /\$(\d+\.\d\d)/.exec(reason || "");
  const bought = /^label bought/.test(reason || "");
  const head = intl ? "INTERNATIONAL" : /limit/.test(reason || "") && price ? `LABEL $${price[1]}` : bought ? "NOT PRINTED" : "NOT BOUGHT";
  const fit = (x) => String(x || "").replace(/[^\x20-\x7e]/g, "").replace(/\|/g, "/").slice(0, 18);
  const where = bought ? "Print it in Shippo" : intl && /etsy/i.test(app || "") ? "Buy it on Etsy" : "Buy it in Shippo";
  const why = intl || /limit/.test(reason || "") ? "" : slipReason(reason);
  await queueJob(env, BLANK_PNG, "", printer || s.printers[0].id, ["NEEDS YOU", head, why, fit(ref), fit(codes), where].filter(Boolean).join("|"));
}

// On a Saturday (in your time zone, from the settings page), the first label bought for each printer is
// followed by one "NO MAIL SUNDAY" slip, so packages aren't left waiting for a pickup that won't come.
// No labels on a Saturday, no slip. (Two labels within a minute of each other can, rarely, both get one.)
async function saturdaySlip(env, s, printer) {
  if (!s.saturdaySlip) return;
  const tz = validTz(s.timing.tz) ? s.timing.tz : DEFAULTS.timing.tz, now = new Date();
  if (new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(now) !== "Sat") return;
  const key = pk(`satslip:${new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now)}`, printer);
  if (await env.LABELS.get(key)) return;
  await env.LABELS.put(key, "1", { expirationTtl: DAY * 3 });
  await queueJob(env, BLANK_PNG, "", printer, "NO MAIL SUNDAY|Post office is|closed tomorrow");
}

// The reason a label wasn't bought, in 18 characters or less, for the NEEDS YOU slip.
// The full reason is on the settings page under Recent labels.
function slipReason(reason) {
  const r = String(reason || "");
  if (/^label bought/.test(r)) return "Download failed";
  if (/no (USPS )?rates/i.test(r)) return "No rates offered";
  if (/card|payment|billing|balance|fund|credit|declin/i.test(r)) return "Payment failed";
  if (/address|street|zip|postal|city|state|country|recipient|deliverable/i.test(r)) return "Address problem";
  if (/couldn't price/.test(r)) return "Shippo can't price";
  if (/purchase failed/.test(r)) return "Purchase failed";
  return r ? "See Recent labels" : "";
}

async function checkOrders(env) {
  const s = await getSettings(env);
  if (!s.autoBuy) return { skipped: "Auto-buy is switched off on the settings page." };
  if (!env.SHIPPO_API_KEY || exampleKey(env.SHIPPO_API_KEY)) return { skipped: "The SHIPPO_API_KEY secret is missing or still the example value." };
  if (!fromReady(s)) return { skipped: "Fill in your return address on the settings page first." };

  let since = await env.LABELS.get("orders_since");
  if (!since) { since = new Date().toISOString(); await env.LABELS.put("orders_since", since); }
  const only = s.stores.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

  const q = `/orders/?order_status[]=PAID&start_date=${encodeURIComponent(since)}&results=50`;
  const list = await shippo(q, env.SHIPPO_API_KEY);
  if (!list.ok) return { error: `Couldn't read orders from Shippo (${list.status}). Check the SHIPPO_API_KEY secret.` };

  const handled = [];
  for (const o of list.data.results || []) {
    if (handled.length >= MAX_PER_CHECK) break;
    const app = o.shop_app || "";
    if (SKIP_APPS.includes(app)) continue;
    if (only.length && !only.includes(app.toLowerCase())) continue;
    if ((o.transactions || []).length) continue;               // already has a label
    const placed = Date.parse(o.placed_at || o.object_created || "") || Date.now();
    if (!(await mayBuy(env, s, placed))) continue;              // not time yet (delay or batch times)
    const doneKey = `order:${o.object_id}`;
    if (await env.LABELS.get(doneKey)) continue;
    await env.LABELS.put(doneKey, "buying", { expirationTtl: KEEP_ORDERS });

    const lines = (o.line_items || []).map((li) => ({ title: li.title || "", quantity: li.quantity || 1 }));
    const codes = codesFor(lines, s.rules);
    const orderOz = o.weight && /oz/i.test(o.weight_unit || "") ? Number(o.weight) : o.weight && /lb/i.test(o.weight_unit || "") ? Number(o.weight) * 16 : 0;
    const oz = ouncesFor(lines, s.rules, orderOz > 0 ? orderOz : s.defaultOz);
    const tag = s.showSite ? tagFor(app, s) : "";
    const ref = `${app || "Order"} ${o.order_number || o.object_id.slice(-8)}`;

    const r = await buyAndQueue(env, s, env.SHIPPO_API_KEY, {
      addressTo: tidyAddress(o.to_address), oz, orderId: o.object_id, ref, labelWords: labelText(codes, tag), pkg: packageFor(lines, s), printer: printerFor(lines, s),
    });
    await env.LABELS.put(doneKey, JSON.stringify(r), { expirationTtl: KEEP_ORDERS });
    const entry = { at: new Date().toISOString(), order: ref, codes, ...(r.ok ? { tracking: r.tracking, cost: r.cost, service: r.service } : { held: r.reason }) };
    await logEntry(env, entry);
    if (!r.ok) await queueHeldNote(env, s, { ref, codes, reason: r.reason, country: o.to_address?.country, app, printer: printerFor(lines, s) });
    handled.push(entry);
  }
  handled.push(...(await buyPendingStripe(env, s)));
  return { since, handled };
}

// ---------------------------------------------------------------- your own Stripe checkout (optional)
async function stripeHook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET || !env.STRIPE_API_KEY) return text("Stripe isn't set up on this Worker.", 404);
  const body = await request.text();
  if (!(await verifyStripe(body, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET))) return text("Invalid signature", 400);
  const event = JSON.parse(body);
  if (event.type !== "checkout.session.completed") return text("Ignored event");
  const session = event.data.object;
  if (session.payment_status !== "paid") return text("Not paid yet");
  const ship = session.collected_information?.shipping_details || session.shipping_details;
  if (!ship?.address) return text("No shipping address on this order");

  const doneKey = `stripe:${session.id}`;
  if (await env.LABELS.get(doneKey)) return text("Already handled");
  const s = await getSettings(env);
  const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(session.id)}/line_items?limit=100`,
                          { headers: { Authorization: `Bearer ${env.STRIPE_API_KEY}` } });
  if (!res.ok) return text(`Stripe line items error ${res.status}`, 502);   // Stripe will retry
  const lines = ((await res.json()).data || []).map((li) => ({ title: li.description || "", quantity: li.quantity || 1 }));
  const a = ship.address;
  const order = {
    id: session.id, placed: Date.now(), lines,
    addressTo: tidyAddress({ name: ship.name, street1: a.line1, street2: a.line2 || "", city: a.city, state: a.state,
                 zip: a.postal_code, country: a.country, email: session.customer_details?.email || s.from.email }),
  };
  if (s.timing.mode !== "now" && s.autoBuy) {
    // Wait for the delay or the next batch: keep it in a list the 15-minute check works through.
    const pending = (await env.LABELS.get("pending_stripe", "json")) || [];
    if (!pending.some((p) => p.id === order.id)) pending.push(order);
    await env.LABELS.put("pending_stripe", JSON.stringify(pending.slice(-100)));
    await env.LABELS.put(doneKey, "waiting", { expirationTtl: KEEP_ORDERS });
    return text("Order saved; its label will be bought at the scheduled time");
  }
  const r = await stripeBuy(env, s, order);
  if (r.retry) return text(r.retry, 502);
  return text(r.ok ? `Label bought (${r.tracking}) and queued for printing` : `Not bought (${r.reason}); order added to Shippo`);
}

// Buys (or hands to Shippo by hand) one website order. Returns the result.
async function stripeBuy(env, s, order) {
  const doneKey = `stripe:${order.id}`;
  const ref = `Stripe ${order.id.slice(-8).toUpperCase()}`;
  const codes = codesFor(order.lines, s.rules);
  let r = { ok: false, reason: "Auto-buy is switched off" };
  if (s.autoBuy && env.SHIPPO_API_KEY && fromReady(s)) {
    await env.LABELS.put(doneKey, "buying", { expirationTtl: KEEP_ORDERS });
    r = await buyAndQueue(env, s, env.SHIPPO_API_KEY, {
      addressTo: order.addressTo, oz: ouncesFor(order.lines, s.rules, s.defaultOz), ref, pkg: packageFor(order.lines, s), printer: printerFor(order.lines, s),
      labelWords: labelText(codes, s.showSite ? s.siteTags.Stripe : ""),
    });
  }
  if (!r.ok && env.SHIPPO_API_KEY) {
    // Not bought: put the order in Shippo so you can buy the label there by hand.
    const made = await shippo("/orders/", env.SHIPPO_API_KEY, {
      order_number: ref, order_status: "PAID", placed_at: new Date(order.placed).toISOString(), to_address: order.addressTo,
      line_items: order.lines.map((l) => ({ title: l.title, quantity: l.quantity })),
      weight: ouncesFor(order.lines, s.rules, s.defaultOz).toFixed(2), weight_unit: "oz",
    });
    if (!made.ok) { await env.LABELS.delete(doneKey); return { retry: `Shippo error ${made.status}` }; }
    await queueHeldNote(env, s, { ref, codes, reason: r.reason, country: order.addressTo.country, app: "Stripe", printer: printerFor(order.lines, s) });
  }
  await env.LABELS.put(doneKey, JSON.stringify(r), { expirationTtl: KEEP_ORDERS });
  const entry = { at: new Date().toISOString(), order: ref, codes, ...(r.ok ? { tracking: r.tracking, cost: r.cost, service: r.service } : { held: r.reason }) };
  await logEntry(env, entry);
  return { ...r, entry };
}

// Website orders waiting for their delay or batch time. Refunded ones are dropped, not shipped.
async function buyPendingStripe(env, s) {
  const pending = (await env.LABELS.get("pending_stripe", "json")) || [];
  if (!pending.length || !s.autoBuy) return [];
  const keep = [], done = [];
  for (const order of pending) {
    if (done.length >= MAX_PER_CHECK || !(await mayBuy(env, s, order.placed))) { keep.push(order); continue; }
    if (env.STRIPE_API_KEY) {
      const c = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(order.id)}?expand[]=payment_intent.latest_charge`,
                            { headers: { Authorization: `Bearer ${env.STRIPE_API_KEY}` } }).then((x) => x.ok ? x.json() : null).catch(() => null);
      if (c?.payment_intent?.latest_charge?.refunded) {
        await env.LABELS.put(`stripe:${order.id}`, JSON.stringify({ ok: false, reason: "refunded before shipping" }), { expirationTtl: KEEP_ORDERS });
        await logEntry(env, { at: new Date().toISOString(), order: `Stripe ${order.id.slice(-8).toUpperCase()}`, held: "refunded before the label was bought, so nothing was bought" });
        continue;
      }
    }
    const r = await stripeBuy(env, s, order);
    if (r.retry) keep.push(order); else done.push(r.entry);
  }
  await env.LABELS.put("pending_stripe", JSON.stringify(keep));
  return done;
}

async function verifyStripe(payload, header, secret) {
  if (!header) return false;
  const t = (header.split(",").find((p) => p.startsWith("t=")) || "").slice(2);
  const sigs = header.split(",").filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  const want = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((x) => same(x, want));
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ---------------------------------------------------------------- print queue (the mailbox)
// The bridge asks GET /print/next every few seconds and confirms with POST /print/ack?id=...
async function queueJob(env, body, words, printer = "main", note = "") {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await env.LABELS.put(`job:${id}`, body, { expirationTtl: KEEP_JOBS, metadata: { text: words || "", note } });
  const q = (await env.LABELS.get(pk("queue", printer), "json")) || [];
  const keep = [];
  for (const j of q) if (!(await env.LABELS.get(`done:${j}`))) keep.push(j);
  keep.push(id);
  await env.LABELS.put(pk("queue", printer), JSON.stringify(keep.slice(-200)));
  return id;
}

async function waitingCount(env, printer = "main") {
  const q = (await env.LABELS.get(pk("queue", printer), "json")) || [];
  let n = 0;
  for (const id of q) if (!(await env.LABELS.get(`done:${id}`))) n++;
  return n;
}

async function logEntry(env, entry) {
  const log = (await env.LABELS.get("log", "json")) || [];
  log.unshift(entry);
  await env.LABELS.put("log", JSON.stringify(log.slice(0, 30)));
}

// The bridge sends its own page address (http://192.168.x.x/) so the settings page can link to it.
// Saved only when it changes, or every 10 minutes for "last checked", to stay far inside KV's free write limit.
async function rememberBridge(env, page, printer = "main") {
  if (!page || !/^http:\/\/[0-9a-z.\-]+\/$/i.test(page)) return;
  const old = await env.LABELS.get(pk("bridge", printer), "json");
  if (old && old.page === page && Date.now() - old.seen < 10 * 60 * 1000) return;
  await env.LABELS.put(pk("bridge", printer), JSON.stringify({ page, seen: Date.now() }));
}

async function printRoute(request, url, env) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") || url.searchParams.get("token") || "";
  if (!token) return text("Unauthorized", 401);
  // Each printer has its own token, so the token says which printer is asking.
  let printer = null;
  for (const p of (await getSettings(env)).printers) if (same(token, await printToken(env, p.id))) { printer = p.id; break; }
  if (!printer) return text("Unauthorized", 401);

  if (url.pathname === "/print/next") {
    await rememberBridge(env, request.headers.get("x-bridge-page"), printer);
    const takesPng = /image\/png/i.test(request.headers.get("x-bridge-accepts") || "");
    const q = (await env.LABELS.get(pk("queue", printer), "json")) || [];
    for (const id of q) {
      if (await env.LABELS.get(`done:${id}`)) continue;
      const { value, metadata } = await env.LABELS.getWithMetadata(`job:${id}`, { type: "arrayBuffer" });
      if (!value) continue;
      if (!takesPng) return text("Update your BTL Print Bridge to firmware 1.9.2 or newer to print labels.", 426);
      return new Response(value, { headers: { "Content-Type": "image/png", "X-Job-Id": id, "X-Label-Text": (metadata?.text || "").replace(/[^\x20-\x7e]/g, ""), ...(metadata?.note ? { "X-Label-Note": metadata.note.replace(/[^\x20-\x7e]/g, "") } : {}) } });
    }
    return new Response(null, { status: 204 });
  }
  if (url.pathname === "/print/ack" && request.method === "POST") {
    const id = url.searchParams.get("id") || "";
    if (id) await env.LABELS.put(`done:${id}`, "1", { expirationTtl: KEEP_JOBS });
    return text("ok");
  }
  return text("Not found", 404);
}

// ---------------------------------------------------------------- settings page
const SETUP = "https://btltech1.github.io/esp32-label-printer-bridge/";
const WHERE = "Cloudflare &rarr; Workers &amp; Pages &rarr; this Worker &rarr; Settings &rarr; Variables and Secrets";
const examplePassword = (p) => !p || p === "choose-a-password" || p.length < 8;
const exampleKey = (k) => !!k && /x{6}/i.test(k);

async function adminRoute(request, url, env) {
  if (examplePassword(env.ADMIN_PASSWORD)) return html(page("Almost there", `<p>Set your own <b>ADMIN_PASSWORD</b> secret
    (at least 8 characters, not the example one) in ${WHERE}, then reload this page.</p>`));
  if (exampleKey(env.SHIPPO_API_KEY)) return html(page("Almost there", `<p>The <b>SHIPPO_API_KEY</b> secret is still the example value.
    Replace it with your real Shippo token in ${WHERE}, then reload this page.</p>`));
  const auth = request.headers.get("authorization") || "";
  let pass = "";
  try { pass = auth.startsWith("Basic ") ? atob(auth.slice(6)).split(":").slice(1).join(":") : ""; } catch {}
  if (!same(pass, env.ADMIN_PASSWORD)) {
    return new Response("Password needed", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Label Autopilot (any username)"' } });
  }

  const back = (msg) => Response.redirect(`${url.origin}/admin?msg=${encodeURIComponent(msg)}`, 303);
  if (request.method === "POST" && url.pathname === "/admin/save") {
    const f = await request.formData();
    const old = await getSettings(env);
    const s = readForm(f, old);
    if (s.autoBuy && !old.autoBuy && !(await env.LABELS.get("orders_since"))) {
      await env.LABELS.put("orders_since", new Date().toISOString());   // never touch orders from before switching on
    }
    await env.LABELS.put("settings", JSON.stringify(s));
    return back("Saved.");
  }
  if (request.method === "POST" && url.pathname === "/admin/check") {
    const r = await checkOrders(env);
    const msg = r.skipped || r.error || (r.handled.length ? `Handled ${r.handled.length} order(s). See "Recent labels".` : "No new orders.");
    return back(msg);
  }
  if (request.method === "POST" && url.pathname === "/admin/test") {
    const s = await getSettings(env);
    const f = await request.formData().catch(() => new FormData());
    const printer = s.printers.find((p) => p.id === f.get("printer"))?.id || s.printers[0].id;
    if (!s.testKey) return back("Paste your Shippo TEST key (starts with shippo_test_) in the settings first.");
    if (!fromReady(s)) return back("Fill in your return address first.");
    const r = await buyAndQueue(env, s, s.testKey, {
      addressTo: { ...s.from, country: "US" }, oz: s.defaultOz, ref: "Test label",
      labelWords: labelText((s.rules[0]?.code ? `2x ${s.rules[0].code}` : "2x AB, CD"), "TEST"), capCents: 1e7, printer,
    });
    await logEntry(env, { at: new Date().toISOString(), order: "Test label (free)", ...(r.ok ? { tracking: r.tracking, cost: r.cost, service: r.service } : { held: r.reason }) });
    return back(r.ok ? "Test label sent to the printer. It should print within a few seconds." : `Test failed: ${r.reason}`);
  }
  if (request.method === "POST" && url.pathname === "/admin/newtoken") {
    const f = await request.formData().catch(() => new FormData());
    const s = await getSettings(env);
    const id = s.printers.find((p) => p.id === f.get("printer"))?.id || "main";
    await env.LABELS.put(pk("print_token", id), randomToken());
    return back("Made a new mailbox key. Copy it into your bridge's Queue token.");
  }
  if (request.method === "POST" && url.pathname === "/admin/ship") return shipByHand(request, url, env);
  if (url.pathname !== "/admin") return text("Not found", 404);

  const s = await getSettings(env);
  const printers = [];
  for (const p of s.printers) {
    printers.push({ ...p, token: await printToken(env, p.id), waiting: await waitingCount(env, p.id), bridge: await env.LABELS.get(pk("bridge", p.id), "json") });
  }
  return html(page("Label Autopilot", settingsHtml(s, {
    latest: await latestVersion(), printers,
    origin: url.origin, msg: url.searchParams.get("msg") || "",
    waiting: printers.reduce((n, p) => n + p.waiting, 0), log: (await env.LABELS.get("log", "json")) || [],
    since: await env.LABELS.get("orders_since"), hasKey: !!env.SHIPPO_API_KEY,
    stripe: !!(env.STRIPE_WEBHOOK_SECRET && env.STRIPE_API_KEY),
  })));
}

// ---------------------------------------------------------------- ship by hand
// Orders that came by message: paste an address, check the price, then buy and print it like any other order.
const STATES = "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC PR VI GU AS MP AA AE AP".split(" ");
const UNIT_START = /^(apt|apartment|unit|ste|suite|#|bldg|building|fl|floor|rm|room|lot|spc|space|trlr|pmb|box)\b/i;

// "Name / street / [unit] / City, ST 12345 / [United States]" in any reasonable layout. Returns the fields it found.
function parseAddress(text) {
  let lines = String(text || "").split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, " ")).filter(Boolean);
  const out = { name: "", street1: "", street2: "", city: "", state: "", zip: "", country: "US" };
  if (lines.length && /^(united states( of america)?|usa|us|u\.s\.a?\.?)$/i.test(lines[lines.length - 1])) lines.pop();
  else if (lines.length > 2 && !/\d/.test(lines[lines.length - 1]) && !/,/.test(lines[lines.length - 1])) out.country = lines.pop();
  // the city line: "City, ST 12345" or "City ST 12345-6789"
  let ci = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^(.*?)[,\s]+([A-Za-z]{2})\.?[,\s]+(\d{5})(?:-?(\d{4}))?$/.exec(lines[i]);
    if (m && STATES.includes(m[2].toUpperCase())) { out.city = m[1].replace(/,$/, "").trim(); out.state = m[2].toUpperCase(); out.zip = m[3] + (m[4] ? "-" + m[4] : ""); ci = i; break; }
  }
  const before = ci >= 0 ? lines.slice(0, ci) : lines;
  // name: the first line without a house number, unless it's the only street-like line
  if (before.length && !/^\d/.test(before[0]) && !/^(po|p\.o\.)\s*box/i.test(before[0])) out.name = before.shift();
  const street = [], unit = [];
  for (const l of before) (street.length && UNIT_START.test(l) ? unit : street).push(l);
  out.street1 = street.shift() || "";
  out.street2 = [...street, ...unit].join(" ");
  return out;
}

const fieldH = (name, label, value, attrs = "") => `<label>${label}<input name="${name}" value="${esc(value)}" ${attrs}></label>`;

function itemLines(text) {
  return String(text || "").split(",").map((t) => t.trim()).filter(Boolean).map((t) => {
    const m = /^(\d+)\s*x\s*(.+)$/i.exec(t) || /^(.+?)\s*x\s*(\d+)$/i.exec(t);
    if (!m) return { title: t, quantity: 1 };
    return /^\d+$/.test(m[1]) ? { title: m[2], quantity: +m[1] } : { title: m[1], quantity: +m[2] };
  });
}

async function shipByHand(request, url, env) {
  const s = await getSettings(env);
  const f = await request.formData();
  const g = (k) => String(f.get(k) || "").trim();
  const key = env.SHIPPO_API_KEY;
  const back = (msg) => Response.redirect(`${url.origin}/admin?msg=${encodeURIComponent(msg)}`, 303);
  if (!key) return back("Add the SHIPPO_API_KEY secret first.");
  if (!fromReady(s)) return back("Fill in your return address first.");

  const a = g("street1") ? { name: g("name"), street1: g("street1"), street2: g("street2"), city: g("city"), state: g("state").toUpperCase(), zip: g("zip"), country: g("country") || "US" } : parseAddress(g("paste"));
  const lines = itemLines(g("items"));
  const pkgIdx = Math.min(Math.max(parseInt(g("pkg"), 10) || 0, 0), s.packages.length - 1);
  const pkg = lines.length ? packageFor(lines, s) : s.packages[pkgIdx];
  const box = g("pkg") !== "" && s.packages[pkgIdx] && s.packages[pkgIdx].length * s.packages[pkgIdx].width * s.packages[pkgIdx].height >= pkg.length * pkg.width * pkg.height ? s.packages[pkgIdx] : pkg;
  const oz = lines.length ? ouncesFor(lines, s.rules, s.defaultOz) : s.defaultOz;
  const codes = lines.length ? codesFor(lines, s.rules) : "";
  const printer = s.printers.find((p) => p.id === g("printer"))?.id || (lines.length ? printerFor(lines, s) : s.printers[0].id);
  const ref = `Hand ${g("ref") || a.name || "order"}`.slice(0, 40);

  const problems = [];
  if (!a.name) problems.push("the buyer's name");
  if (!a.street1) problems.push("the street address");
  if (!a.city || !a.state || !/^\d{5}(-\d{4})?$/.test(a.zip)) problems.push("the city, 2-letter state and ZIP");
  const intl = (a.country || "US").toUpperCase() !== "US";

  const hidden = Object.entries({ ...a, items: g("items"), ref: g("ref"), pkg: String(s.packages.indexOf(box)), printer })
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");
  const fields = `<div class="grid">${fieldH("name", "Name", a.name)}${fieldH("street1", "Street", a.street1)}${fieldH("street2", "Apt, suite, unit (optional)", a.street2)}
    ${fieldH("city", "City", a.city)}${fieldH("state", "State", a.state, 'maxlength="2"')}${fieldH("zip", "ZIP", a.zip)}</div>
    <input type="hidden" name="country" value="${esc(a.country)}"><input type="hidden" name="items" value="${esc(g("items"))}">
    <input type="hidden" name="ref" value="${esc(g("ref"))}"><input type="hidden" name="pkg" value="${s.packages.indexOf(box)}"><input type="hidden" name="printer" value="${esc(printer)}">`;
  const summary = `<p>Box: <b>${esc(box.name)}</b> &middot; ${Number(oz).toFixed(1)} oz${codes ? ` &middot; Label says <b>${esc(codes)}</b>` : ""}</p>`;
  const again = (msg) => html(page("Ship by hand", `<p class="held">${msg}</p>
    <form method="post" action="/admin/ship"><input type="hidden" name="step" value="quote">${fields}<button>Check the price</button></form><p><a href="/admin">Back</a></p>`));

  if (intl) return again("This address is outside the US. International labels need a customs form, so buy this one in Shippo.");
  if (problems.length) return again(`Please check ${problems.join(", ")}. Fix it below, then check the price again.`);

  if (g("step") === "buy") {
    const maxCents = Math.min(parseInt(g("max"), 10) || 0, s.capCents);
    const r = await buyAndQueue(env, s, key, { addressTo: tidyAddress(a), oz, ref, labelWords: labelText(codes, "HD"), pkg: box, printer, capCents: maxCents + 1 });
    await logEntry(env, { at: new Date().toISOString(), order: ref, codes, ...(r.ok ? { tracking: r.tracking, cost: r.cost, service: r.service } : { held: r.reason }) });
    return back(r.ok ? `Bought: $${r.cost} ${r.service}, tracking ${r.tracking}. It's printing.` : `Not bought: ${r.reason}`);
  }

  // Price check only: rate the shipment without buying.
  const shipment = await shippo("/shipments/", key, {
    address_from: { ...s.from, country: "US" }, address_to: tidyAddress(a), async: false, metadata: ref,
    parcels: [{ length: String(box.length), width: String(box.width), height: String(box.height), distance_unit: "in", weight: Number(oz).toFixed(2), mass_unit: "oz" }],
  });
  if (!shipment.ok) return again(`Shippo couldn't price this: ${esc(shippoError(shipment.data) || shipment.status)}`);
  let rates = shipment.data.rates || [];
  if (s.carriers === "usps") rates = rates.filter((r) => /usps/i.test(r.provider || ""));
  rates.sort((x, y) => parseFloat(x.amount) - parseFloat(y.amount));
  if (!rates.length) return again("Shippo offered no rates for this address. Check it and try again.");
  const rate = rates[0], cents = Math.round(parseFloat(rate.amount) * 100);
  const over = cents >= s.capCents;
  return html(page("Ship by hand", `
    <section><h2>Check, then buy</h2>
    <p class="big">$${esc(rate.amount)} &middot; ${esc(rate.provider)} ${esc(rate.servicelevel?.name || "")}${rate.estimated_days ? ` &middot; about ${esc(rate.estimated_days)} days` : ""}</p>
    ${summary}
    <p><b>${esc(a.name)}</b><br>${esc(a.street1)}${a.street2 ? `<br>${esc(a.street2)}` : ""}<br>${esc(a.city)}, ${esc(a.state)} ${esc(a.zip)}</p>
    ${over ? `<p class="held">That's at or over your $${(s.capCents / 100).toFixed(2)} limit, so it won't be bought here. Buy it in Shippo, or raise the limit.</p>`
      : `<form method="post" action="/admin/ship"><input type="hidden" name="step" value="buy"><input type="hidden" name="max" value="${cents}">${hidden}<button class="primary">Buy for $${esc(rate.amount)} and print</button></form>`}
    </section>
    <section><h2>Something wrong?</h2><form method="post" action="/admin/ship"><input type="hidden" name="step" value="quote">${fields}<button>Check the price again</button></form>
    <p><a href="/admin">Cancel</a></p></section>`));
}

// Newest version number published on GitHub (cached by Cloudflare for an hour).
async function latestVersion() {
  try {
    const r = await fetch("https://raw.githubusercontent.com/BTLtech1/btl-label-autopilot/main/version.json", { cf: { cacheTtl: 3600 } });
    return r.ok ? String((await r.json()).version || "") : "";
  } catch { return ""; }
}
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };

const validTz = (tz) => { try { return !!tz && !!new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { return false; } };

function readPrinters(g, old) {
  const out = [];
  for (const p of old.printers) {
    const name = g(`pn_${p.id}`);
    if (p.id === "main") out.push({ id: "main", name: name || p.name });
    else if (name) out.push({ id: p.id, name });                     // blank name removes that printer
  }
  const add = g("pn_new");
  if (add && out.length < 4) out.push({ id: "p" + Math.random().toString(36).slice(2, 7), name: add });
  return out;
}

function readPackages(g, num, old) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    const l = num(`p${i}l`, 0), w = num(`p${i}w`, 0), h = num(`p${i}h`, 0);
    if (l && w && h) out.push({ name: g(`p${i}n`) || `Package ${i + 1}`, length: l, width: w, height: h });
  }
  return out.length ? out : old.packages;
}

function readForm(f, old) {
  const g = (k) => String(f.get(k) ?? "").trim();
  const num = (k, d) => { const n = parseFloat(g(k)); return Number.isFinite(n) && n > 0 ? n : d; };
  const rules = [];
  for (let i = 0; i < 40; i++) {
    const match = g(`r${i}m`), code = g(`r${i}c`).toUpperCase().replace(/[^\x20-\x7e]/g, "").slice(0, 12);
    if (match && code) rules.push({ match, code, oz: num(`r${i}o`, 0), pkg: Math.max(0, parseInt(g(`r${i}p`) || "0", 10) || 0), prn: g(`r${i}x`) || "main" });
  }
  const siteTags = { ...old.siteTags };
  for (const k of Object.keys(DEFAULTS.siteTags)) { const v = g(`tag_${k}`).toUpperCase().slice(0, 4); if (v) siteTags[k] = v; }
  const customTags = [];
  for (let i = 0; i < 4; i++) {
    const store = g(`xs${i}`), tag = g(`xt${i}`).toUpperCase().replace(/[^\x20-\x7e]/g, "").slice(0, 4);
    if (store && tag) customTags.push({ store, tag });
  }
  const testKey = g("testKey");
  return {
    autoBuy: f.get("autoBuy") === "on",
    capCents: Math.round(num("cap", old.capCents / 100) * 100),
    carriers: g("carriers") === "any" ? "any" : "usps",
    heldSlips: f.get("heldSlips") === "on",
    saturdaySlip: f.get("saturdaySlip") === "on",
    timing: {
      mode: ["now", "delay", "times"].includes(g("tmode")) ? g("tmode") : "now",
      delayMin: Math.max(0, Math.round(num("tdelay", old.timing.delayMin))),
      times: g("ttimes") || old.timing.times,
      tz: validTz(g("ttz")) ? g("ttz") : old.timing.tz,
    },
    packages: readPackages(g, num, old),
    printers: readPrinters(g, old),
    mixedPrinter: g("mixedPrinter") || "main",
    defaultOz: num("defaultOz", old.defaultOz),
    from: { name: g("fname"), street1: g("fstreet1"), street2: g("fstreet2"), city: g("fcity"), state: g("fstate").toUpperCase(),
            zip: g("fzip"), email: g("femail"), phone: g("fphone") },
    stores: g("stores"),
    rules,
    showSite: f.get("showSite") === "on",
    siteTags,
    customTags,
    testKey: testKey === "(saved)" ? old.testKey : (testKey.startsWith("shippo_test_") ? testKey : ""),
  };
}

const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function settingsHtml(s, x) {
  const multi = s.printers.length > 1;
  const field = (name, label, value, attrs = "") => `<label>${label}<input name="${name}" value="${esc(value)}" ${attrs}></label>`;
  const rows = [...s.rules, ...Array(Math.max(3, 8 - s.rules.length)).fill({ match: "", code: "", oz: "" })].map((r, i) => `
    <tr><td><input name="r${i}m" value="${esc(r.match)}" placeholder="e.g. gen 3"></td>
        <td><input name="r${i}c" value="${esc(r.code)}" placeholder="G3" class="code"></td>
        <td><input name="r${i}o" value="${esc(r.oz || "")}" placeholder="2" class="oz" inputmode="decimal"></td>
        <td><select name="r${i}p">${s.packages.map((p, j) => `<option value="${j}" ${(r.pkg || 0) === j ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></td>
        ${multi ? `<td><select name="r${i}x">${s.printers.map((p) => `<option value="${p.id}" ${(r.prn || "main") === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></td>` : ""}</tr>`).join("");
  const printerOpts = (sel) => s.printers.map((p) => `<option value="${p.id}" ${sel === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("");
  const bridges = x.printers.map((p, i) => `
    <div class="printer">
      ${multi ? `<h3>${esc(p.name)}</h3>` : ""}
      <p>On ${p.bridge ? `<a href="${esc(p.bridge.page)}" target="_blank" rel="noopener">this printer's BTL Print Bridge page</a>` : `this printer's <a href="${SETUP}" target="_blank" rel="noopener">BTL Print Bridge</a> page`}, open <b>Settings</b> and paste these two into <b>Queue URL</b> and <b>Queue token</b>:</p>
      ${p.bridge ? `<p class="muted">Its bridge last checked in ${esc(ago(p.bridge.seen))}. Waiting to print here: <b>${p.waiting}</b>. The bridge page only opens on the same Wi-Fi.</p>`
        : `<p class="muted">No bridge has checked in yet. Don't have one? <a href="${SETUP}" target="_blank" rel="noopener">Set one up</a> on a $6 to $10 ESP32-S3 board.</p>`}
      <div class="copy"><code id="qurl${i}">${esc(x.origin)}/print</code><button type="button" onclick="cp('qurl${i}',this)">Copy</button></div>
      <div class="copy"><code id="qtok${i}">${esc(p.token)}</code><button type="button" onclick="cp('qtok${i}',this)">Copy</button></div>
      <form method="post" action="/admin/newtoken" onsubmit="return confirm('Make a new key? This printer stops until you paste the new one into its bridge.')"><input type="hidden" name="printer" value="${p.id}"><button class="link">Make a new key</button></form>
    </div>`).join("");
  const printerRows = s.printers.map((p, i) => `<tr><td><input name="pn_${p.id}" value="${esc(p.name)}" ${i ? 'placeholder="(blank removes it)"' : ""}></td></tr>`).join("")
    + (s.printers.length < 4 ? `<tr><td><input name="pn_new" placeholder="Add a printer, e.g. Keychain station"></td></tr>` : "");
  const pkgRows = [...s.packages, ...Array(Math.max(0, 4 - s.packages.length)).fill({ name: "", length: "", width: "", height: "" })].map((p, i) => `
    <tr><td><input name="p${i}n" value="${esc(p.name)}" placeholder="${i ? "e.g. Small box" : "6x9 bubble mailer"}"></td>
        <td><input name="p${i}l" value="${esc(p.length)}" class="oz" inputmode="decimal"></td>
        <td><input name="p${i}w" value="${esc(p.width)}" class="oz" inputmode="decimal"></td>
        <td><input name="p${i}h" value="${esc(p.height)}" class="oz" inputmode="decimal"></td></tr>`).join("");
  const tags = Object.keys(DEFAULTS.siteTags).map((k) => `<label class="tag">${k === "Stripe" ? "Your site (Stripe)" : k}
    <input name="tag_${k}" value="${esc(s.siteTags[k])}" maxlength="4"></label>`).join("");
  const own = [...(s.customTags || []), ...Array(Math.max(1, 4 - (s.customTags || []).length)).fill({ store: "", tag: "" })].slice(0, 4).map((c, i) => `
    <tr><td><input name="xs${i}" value="${esc(c.store)}" placeholder="e.g. Bigcommerce"></td>
        <td><input name="xt${i}" value="${esc(c.tag)}" maxlength="4" placeholder="BC" class="code"></td></tr>`).join("");
  const log = x.log.length ? x.log.slice(0, 12).map((e) => `<tr><td>${esc(new Date(e.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</td>
    <td>${esc(e.order)}</td><td>${esc(e.codes || "")}</td>
    <td>${e.held ? `<span class="held">Not bought: ${esc(e.held)}</span>` : `$${esc(e.cost)} ${esc(e.service || "")}<br><small>${esc(e.tracking)}</small>`}</td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">No labels yet.</td></tr>`;
  const missing = [!x.hasKey && "the SHIPPO_API_KEY secret", !fromReady(s) && "your return address (every field except Apt, suite, unit or PMB)"].filter(Boolean);

  return `
  ${x.msg ? `<p class="msg">${esc(x.msg)}</p>` : ""}
  ${x.latest && newer(x.latest, VERSION) ? `<p class="msg">Version ${esc(x.latest)} is available (you have ${VERSION}). <a href="https://github.com/BTLtech1/btl-label-autopilot#updating" style="color:inherit">How to update</a></p>` : ""}
  <section>
    <h2>Status</h2>
    <p class="big">${s.autoBuy && !missing.length ? "&#9679; On: labels are bought and printed by themselves." : "&#9675; Off: nothing is bought."}</p>
    ${missing.length ? `<p class="held">Still needed: ${missing.join(", ")}.</p>` : ""}
    <p>Waiting to print: <b>${x.waiting}</b>${x.since ? ` &middot; Handling orders placed after ${esc(new Date(x.since).toLocaleString("en-US"))}` : ""}</p>
    <div class="row">
      <form method="post" action="/admin/test">${multi ? `<select name="printer" style="display:inline-block;width:auto;margin:0 6px 0 0">${printerOpts("main")}</select>` : ""}<button>Print a free test label</button></form>
      <form method="post" action="/admin/check"><button>Check for new orders now</button></form>
    </div>
    <p class="muted">${s.timing.mode === "times" ? `Labels are bought in batches. Next batch: <b>${esc(nextBatchText(s.timing))}</b>.`
      : s.timing.mode === "delay" ? `Labels are bought once an order is ${esc(s.timing.delayMin)} minutes old.` : "Labels are bought as soon as an order comes in."}
      Stores are checked every 5 minutes.</p>
  </section>

  <section>
    <h2>Ship by hand</h2>
    <p>For orders that came by message, text or in person. Paste the address, say what's in the box, and check the price. Nothing is bought until you press Buy on the next page.</p>
    <form method="post" action="/admin/ship">
      <input type="hidden" name="step" value="quote">
      <label>Address (paste it as the buyer sent it: name, street, city, state and ZIP)
        <textarea name="paste" rows="5" placeholder="Sam Buyer&#10;123 Main St Apt 4&#10;Portland, OR 97201" style="width:100%;font:inherit"></textarea></label>
      <div class="grid">
        ${field("items", "What's in the box (like the item titles, comma between items, 2x for two)", "", 'placeholder="2x Gen 3, Gen 1&amp;2"')}
        ${field("ref", "Note for your records (optional)", "", 'placeholder="Instagram DM"')}
        <label>Package<select name="pkg">${s.packages.map((pk, i) => `<option value="${i}">${esc(pk.name)}</option>`).join("")}</select></label>
        ${multi ? `<label>Printer<select name="printer">${printerOpts("main")}</select></label>` : ""}
      </div>
      <button>Check the price</button>
    </form>
  </section>

  <section>
    <h2>${multi ? "Your printers" : "Your bridge"}</h2>
    ${bridges}
  </section>

  <form method="post" action="/admin/save">
  <section>
    <h2>Buying labels</h2>
    <label class="check"><input type="checkbox" name="autoBuy" ${s.autoBuy ? "checked" : ""}> Buy and print labels by themselves</label>
    <p class="muted">Only orders placed after you first switch this on are touched, so old open orders never get surprise labels.</p>
    <div class="grid">
      ${field("cap", "Never spend more than ($ per label)", (s.capCents / 100).toFixed(2), 'inputmode="decimal"')}
      <label>Carrier<select name="carriers"><option value="usps" ${s.carriers === "usps" ? "selected" : ""}>USPS only</option><option value="any" ${s.carriers === "any" ? "selected" : ""}>Cheapest of any carrier</option></select></label>
    </div>
    <p class="muted">Orders whose cheapest label costs more than this wait for you in Shippo.</p>
    <label class="check"><input type="checkbox" name="heldSlips" ${s.heldSlips ? "checked" : ""}> Print a "NEEDS YOU" slip when a label isn't bought (over the limit, international, address problem)</label>
    <label class="check"><input type="checkbox" name="saturdaySlip" ${s.saturdaySlip ? "checked" : ""}> On Saturdays, print a "NO MAIL SUNDAY" reminder after the day's first label (only if a label was bought that day)</label>
    <h3>When to buy</h3>
    <label class="check"><input type="radio" name="tmode" value="now" ${s.timing.mode === "now" ? "checked" : ""}> Right away</label>
    <label class="check"><input type="radio" name="tmode" value="delay" ${s.timing.mode === "delay" ? "checked" : ""}> After a wait, so buyers can cancel first:
      <input name="tdelay" value="${esc(s.timing.delayMin)}" inputmode="numeric" style="width:70px;display:inline-block;margin:0 6px"> minutes</label>
    <label class="check"><input type="radio" name="tmode" value="times" ${s.timing.mode === "times" ? "checked" : ""}> In batches at set times:
      <input name="ttimes" value="${esc(s.timing.times)}" placeholder="07:00, 13:00" style="width:160px;display:inline-block;margin:0 6px"></label>
    ${field("ttz", "Your time zone (for batch times)", s.timing.tz, 'placeholder="America/Los_Angeles"')}
    <p class="muted">Website orders can be bought within seconds. Etsy, eBay and other stores also wait for Shippo to import them (real time, or up to an hour depending on the store) and for the next check, every 5 minutes. Batch times use 24-hour time, like 07:00 or 15:30.</p>
    <h3>Packages you ship in</h3>
    <table class="rules"><tr><th>Name</th><th>Length (in)</th><th>Width (in)</th><th>Height (in)</th></tr>${pkgRows}</table>
    <p class="muted">The first one is used unless an item code below says otherwise. An order with several items goes in the biggest package any of them needs. A 6 x 9 bubble mailer is 9 x 6 x 1.</p>
    ${field("defaultOz", "Usual weight (oz)", s.defaultOz, 'inputmode="decimal"')}
    <p class="muted">Used when an item has no weight below.</p>
    <h3>Printers</h3>
    <p class="muted">One BTL Print Bridge per printer. Add a printer to send some products' labels to a different spot, like a packing station for each product.</p>
    <table class="rules">${printerRows}</table>
    ${multi ? `<label>Orders with items for different printers go to<select name="mixedPrinter">${printerOpts(s.mixedPrinter)}</select></label>` : ""}
    ${field("stores", "Only these stores (leave blank for every store connected in Shippo)", s.stores, 'placeholder="e.g. Etsy, eBay"')}
  </section>

  <section>
    <h2>Return address</h2>
    <p class="muted">Printed on every label. Shippo needs the email and phone too.</p>
    <div class="grid">
      ${field("fname", "Name or business", s.from.name)}${field("femail", "Email", s.from.email, 'type="email"')}
      ${field("fstreet1", "Street address or PO Box", s.from.street1)}${field("fstreet2", "Apt, suite, unit or PMB (optional)", s.from.street2)}
      ${field("fcity", "City", s.from.city)}${field("fstate", "State (2 letters)", s.from.state, 'maxlength="2"')}
      ${field("fzip", "ZIP", s.from.zip)}${field("fphone", "Phone", s.from.phone, 'type="tel" placeholder="+1 555 555 5555"')}
    </div>
  </section>

  <section>
    <h2>Item codes</h2>
    <p>Short codes printed big on the label, so you know what to pack. If an item's title contains the words, it gets the code.
       Use <code>|</code> for "or" (<code>gen 1|gen 2</code>). The first match wins, so put the more specific ones on top.</p>
    <table class="rules"><tr><th>Title contains</th><th>Code</th><th>Packed oz</th><th>Package</th>${multi ? "<th>Printer</th>" : ""}</tr>${rows}</table>
    <p class="muted">Save to get more empty rows. Items with no match get the first two words of their title. Add a package above to choose it here.</p>
    <label class="check"><input type="checkbox" name="showSite" ${s.showSite ? "checked" : ""}> Also print where the order came from</label>
    <div class="tags">${tags}</div>
    <h3>Other stores</h3>
    <table class="rules"><tr><th>Store name (as it shows in Recent labels)</th><th>Tag</th></tr>${own}</table>
    <p class="muted">Any other store gets the first two letters of its name.</p>
    <p class="muted">Example on the label: <b>2x G3, SD / ET</b></p>
  </section>

  <section>
    <h2>Free test labels</h2>
    <label>Shippo test key (starts with <code>shippo_test_</code>; test labels are free and can't be mailed)
      <input name="testKey" value="${s.testKey ? "(saved)" : ""}" placeholder="shippo_test_..." autocomplete="off"></label>
  </section>
  <p class="savebar"><button class="primary">Save settings</button></p>
  </form>

  <section>
    <h2>Recent labels</h2>
    <table class="log">${log}</table>
  </section>

  <section class="muted">
    <h2>Your own checkout (optional)</h2>
    <p>${x.stripe ? `Stripe is connected. Webhook address: <code>${esc(x.origin)}/stripe</code>`
      : `Sell on your own site with Stripe? Add the secrets STRIPE_WEBHOOK_SECRET and STRIPE_API_KEY and point a Stripe webhook (event <code>checkout.session.completed</code>) at <code>${esc(x.origin)}/stripe</code>. See the guide.`}</p>
  </section>
  <script>function cp(id,b){navigator.clipboard.writeText(document.getElementById(id).textContent).then(()=>{b.textContent='Copied';setTimeout(()=>b.textContent='Copy',1500)})}</script>`;
}

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex">
<style>
:root{--bg:#f4f2ee;--card:#fff;--ink:#1d1d1f;--mute:#6b6b70;--line:#e3e0da;--accent:#1f6f4a;--warn:#a4441b}
@media (prefers-color-scheme:dark){:root{--bg:#161617;--card:#212123;--ink:#f1f1f1;--mute:#a1a1a6;--line:#38383b;--accent:#5cc28f;--warn:#f08c5a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 16px 60px}h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:0 0 10px}h3{font-size:15px;margin:16px 0 6px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin:16px 0}
label{display:block;font-size:14px;color:var(--mute);margin:8px 0}input,select{display:block;width:100%;margin-top:4px;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
label.check{display:flex;gap:10px;align-items:center;color:var(--ink);font-size:16px}label.check input{width:auto;margin:0}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}.grid.four{grid-template-columns:repeat(4,1fr)}@media (max-width:560px){.grid,.grid.four{grid-template-columns:1fr 1fr}}
button{font:inherit;padding:9px 14px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);cursor:pointer}button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
button.link{border:0;background:none;color:var(--mute);text-decoration:underline;padding:4px 0}.row{display:flex;gap:10px;flex-wrap:wrap}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{text-align:left;padding:5px 6px;border-bottom:1px solid var(--line);vertical-align:top}.rules input{margin:0}.rules .code{max-width:90px}.rules .oz{max-width:80px}
.copy{display:flex;gap:8px;align-items:center;margin:6px 0}.copy code{flex:1;overflow-wrap:anywhere;background:var(--bg);padding:8px 10px;border-radius:8px;border:1px solid var(--line)}
.printer+.printer{border-top:1px solid var(--line);margin-top:14px;padding-top:6px}.tags{display:flex;gap:10px;flex-wrap:wrap}.tag{width:110px}.muted{color:var(--mute);font-size:14px}.held{color:var(--warn)}.big{font-size:18px;font-weight:600}
.msg{background:var(--accent);color:#fff;padding:10px 14px;border-radius:10px}.savebar{position:sticky;bottom:10px;text-align:right}
code{font-size:13px}small{color:var(--mute)}a{color:var(--accent)}
</style></head><body><main><h1>${esc(title)}</h1><p class="muted">BTL Label Autopilot ${VERSION} &middot; <a href="https://github.com/BTLtech1/btl-label-autopilot" style="color:inherit">help</a></p>${body}</main></body></html>`;
}

const text = (t, status = 200) => new Response(t, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
const html = (h) => new Response(h, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
