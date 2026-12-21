/**
 * Dispatch race tests. Run against a fresh server:
 *   PORT=8092 DB_PATH=/tmp/race.db ENABLE_EVAL_HOOKS=true node src/index.js
 *   node test/race.mjs
 */
import crypto from 'node:crypto';
const BASE = process.env.BASE || 'http://127.0.0.1:8092';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const j = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });
const post = (p, b, h = {}) => fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(b) }).then(j);
const get = (p, h = {}) => fetch(BASE + p, { headers: h }).then(j);

async function pay(orderId, amount) {
  const t = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ id: `evt_${orderId}_${Math.random()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  return fetch(BASE + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${v1}` }, body: raw }).then(j);
}

async function readyOrder(rest, cust, amount = 200) {
  const o = await post('/api/orders', { restaurant_id: rest.id, items: [{ name: 'Dosa', qty: 1, price: amount }] }, { authorization: `Bearer ${cust.token}`, 'idempotency-key': `race-${Math.random()}` });
  await pay(o.body.id, o.body.total);
  await post(`/api/orders/${o.body.id}/status`, { status: 'ACCEPTED' }, { authorization: `Bearer ${rest.token}` });
  await post(`/api/orders/${o.body.id}/status`, { status: 'READY' }, { authorization: `Bearer ${rest.token}` });
  return o.body.id;
}

async function offersFor(rider) {
  const r = await get(`/api/riders/${rider.id}/offers`, { authorization: `Bearer ${rider.token}` });
  return r.body?.offers || [];
}

async function waitForOffer(rider, orderId, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const offers = await offersFor(rider);
    const hit = offers.find(o => o.order_id === orderId);
    if (hit) return hit;
    await sleep(100);
  }
  return null;
}

{
  const a = await post('/api/eval/actors', { riders: 2, restaurants: 1, customers: 1, near: { lat: 26.21, lng: 78.17 }, rider_capacity: 2 });
  const [r1, r2] = a.body.riders, rest = a.body.restaurants[0], cust = a.body.customers[0];
  const orderId = await readyOrder(rest, cust);
  const offer = await waitForOffer(r1, orderId) || await waitForOffer(r2, orderId);
  ok(!!offer, 'A: offer delivered to a rider');
  const holder = (await offersFor(r1)).some(o => o.offer_id === offer.offer_id) ? r1 : r2;
  const other = holder.id === r1.id ? r2 : r1;

  const [x, y] = await Promise.all([
    post(`/api/riders/${holder.id}/offers/${offer.offer_id}/accept`, {}, { authorization: `Bearer ${holder.token}` }),
    post(`/api/riders/${holder.id}/offers/${offer.offer_id}/accept`, {}, { authorization: `Bearer ${holder.token}` })
  ]);
  const statuses = [x.status, y.status].sort();
  ok(statuses[0] === 200 && statuses[1] === 409, `A: simultaneous double-accept by the same rider gives one 200 and one 409 (got ${statuses})`);

  const wrong = await post(`/api/riders/${other.id}/offers/${offer.offer_id}/accept`, {}, { authorization: `Bearer ${other.token}` });
  ok(wrong.status === 403 && wrong.body.error.code === 'NOT_YOUR_OFFER', 'A: another rider cannot accept an offer that is not theirs');
}

{
  const a = await post('/api/eval/actors', { riders: 2, restaurants: 1, customers: 1, near: { lat: 26.60, lng: 78.60 }, rider_capacity: 2 });
  const [r1, r2] = a.body.riders, rest = a.body.restaurants[0], cust = a.body.customers[0];
  const orderId = await readyOrder(rest, cust);
  const first = await waitForOffer(r1, orderId) || await waitForOffer(r2, orderId);
  const holder = (await offersFor(r1)).some(o => o.offer_id === first.offer_id) ? r1 : r2;
  console.log('    waiting 32s for the offer to lapse...');
  await sleep(32000);
  const late = await post(`/api/riders/${holder.id}/offers/${first.offer_id}/accept`, {}, { authorization: `Bearer ${holder.token}` });
  ok(late.status === 409 && ['OFFER_EXPIRED', 'OFFER_NOT_PENDING'].includes(late.body.error.code), `B: late accept refused (${late.body.error?.code})`);
  const order = await get(`/api/orders/${orderId}`, { authorization: `Bearer ${cust.token}` });
  ok(order.body.rider_id === null || order.body.rider_id !== holder.id, 'B: the late rider did not get the order');
  const other = holder.id === r1.id ? r2 : r1;
  const nextOffer = await waitForOffer(other, orderId, 6000);
  ok(!!nextOffer, 'B: the order moved on to the next rider');
}

{
  const a = await post('/api/eval/actors', { riders: 1, restaurants: 1, customers: 3, near: { lat: 25.90, lng: 77.90 }, rider_capacity: 1 });
  const rider = a.body.riders[0], rest = a.body.restaurants[0];
  const ids = [];
  for (const c of a.body.customers) ids.push(await readyOrder(rest, c));
  await sleep(2500);
  const offers = await offersFor(rider);
  ok(offers.length <= 1, `C: a capacity-1 rider never holds more than one offer (held ${offers.length})`);
  let assigned = 0;
  for (const id of ids) {
    const o = await get(`/api/orders/${id}`, { authorization: `Bearer ${a.body.customers[0].token}` });
    if (o.body?.rider_id === rider.id) assigned++;
  }
  ok(assigned <= 1, `C: a capacity-1 rider is never assigned more than one live order (assigned ${assigned})`);
}
