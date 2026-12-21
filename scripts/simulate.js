/**
 * Load simulator: N orders, M riders moving and accepting, one city.
 *   node scripts/simulate.js --base http://localhost:8080 --orders 300 --riders 100
 * Reports dispatch latency, unassigned orders and — the number that matters —
 * any order assigned to more than one rider, and any rider over capacity.
 */
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1];

const BASE = args.base || process.env.BASE || 'http://127.0.0.1:8080';
const N_ORDERS = Number(args.orders || 300);
const N_RIDERS = Number(args.riders || 100);
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const CENTER = { lat: Number(args.lat || 26.2124), lng: Number(args.lng || 78.1772) };

const call = async (method, path, body, token, extraHeaders = {}) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, body: json };
};

function sign(raw) {
  const t = Math.floor(Date.now() / 1000);
  return { header: `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`, raw };
}

async function pay(orderId, amount) {
  const { header, raw } = sign(JSON.stringify({ id: `evt_${orderId}`, type: 'payment.succeeded', data: { order_id: orderId, amount } }));
  return fetch(BASE + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': header }, body: raw }).then(r => r.status);
}

const pool = async (items, worker, concurrency) => {
  let i = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < items.length) { const idx = i++; await worker(items[idx], idx); }
  }));
};

const t0 = Date.now();
console.log(`creating ${N_RIDERS} riders, 20 restaurants, ${N_ORDERS} customers`);
const actors = await call('POST', '/api/eval/actors', { riders: N_RIDERS, restaurants: 20, customers: N_ORDERS, near: CENTER, rider_capacity: 2 });
if (actors.status !== 200) { console.error('actor creation failed', actors); process.exit(1); }
const { riders, restaurants, customers } = actors.body;
console.log(`actors ready in ${Date.now() - t0}ms`);

let stop = false;
const accepted = new Map();
const riderOrders = new Map();
const riderActive = new Map();
const riderPeak = new Map();
const acceptErrors = [];

async function riderLoop(rider) {
  while (!stop) {
    const lat = CENTER.lat + (Math.random() - 0.5) * 0.03;
    const lng = CENTER.lng + (Math.random() - 0.5) * 0.03;
    await call('POST', `/api/riders/${rider.id}/location`, { lat, lng }, rider.token).catch(() => {});
    const list = await call('GET', `/api/riders/${rider.id}/offers`, null, rider.token).catch(() => null);
    for (const offer of list?.body?.offers || []) {
      const r = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {}, rider.token).catch(() => null);
      if (r?.status === 200) {
        if (!accepted.has(offer.order_id)) accepted.set(offer.order_id, []);
        accepted.get(offer.order_id).push(rider.id);
        if (!riderOrders.has(rider.id)) riderOrders.set(rider.id, new Set());
        riderOrders.get(rider.id).add(offer.order_id);
        const nowActive = (riderActive.get(rider.id) || 0) + 1;
        riderActive.set(rider.id, nowActive);
        riderPeak.set(rider.id, Math.max(riderPeak.get(rider.id) || 0, nowActive));
        await call('POST', `/api/orders/${offer.order_id}/status`, { status: 'PICKED_UP' }, rider.token).catch(() => {});
        await call('POST', `/api/orders/${offer.order_id}/status`, { status: 'DELIVERED' }, rider.token).catch(() => {});
        riderActive.set(rider.id, Math.max(0, (riderActive.get(rider.id) || 1) - 1));
      } else if (r && r.status >= 400) {
        acceptErrors.push({ order: offer.order_id, rider: rider.id, code: r.body?.error?.code });
      }
    }
    await new Promise(r => setTimeout(r, 400 + Math.random() * 400));
  }
}

const loops = riders.map(r => riderLoop(r));
const started = Date.now();
const created = [];
await pool(customers, async (cust, i) => {
  const rest = restaurants[i % restaurants.length];
  const order = await call('POST', '/api/orders', { restaurant_id: rest.id, items: [{ name: 'Thali', qty: 1, price: 150 }] }, cust.token, { 'idempotency-key': `sim-${cust.id}` });
  if (order.status !== 201) { console.error('order failed', order.status, JSON.stringify(order.body).slice(0, 200)); return; }
  const id = order.body.id;
  created.push({ id });
  await pay(id, order.body.total);
  await call('POST', `/api/orders/${id}/status`, { status: 'ACCEPTED' }, rest.token);
  await call('POST', `/api/orders/${id}/status`, { status: 'READY' }, rest.token);
}, 25);

console.log(`placed ${created.length} orders in ${Date.now() - started}ms`);

const deadline = Date.now() + 120000;
while (Date.now() < deadline) {
  if (accepted.size >= created.length) break;
  await new Promise(r => setTimeout(r, 1000));
}
stop = true;
await Promise.all(loops);
const total = Date.now() - t0;

const doubled = [...accepted.entries()].filter(([, rs]) => rs.length > 1);
const overCapacity = [...riderPeak.entries()].filter(([, peak]) => peak > 2);
const unassigned = created.filter(o => !accepted.has(o.id));

const report = {
  orders: created.length,
  riders: N_RIDERS,
  assigned_orders: accepted.size,
  unassigned: unassigned.length,
  double_assignments: doubled.length,
  riders_over_capacity: overCapacity.length,
  accept_errors: acceptErrors.length,
  accept_error_codes: [...new Set(acceptErrors.map(e => e.code))],
  wall_clock_seconds: Math.round(total / 1000),
  orders_per_minute: Math.round((created.length / total) * 60000)
};
console.log(JSON.stringify(report, null, 2));
process.exit(doubled.length === 0 && overCapacity.length === 0 ? 0 : 2);
