import crypto from 'node:crypto';
const BASE = process.env.BASE || 'http://127.0.0.1:8099';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const j = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });
const post = (p, body, headers = {}) => fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(j);
const get = (p, headers = {}) => fetch(BASE + p, { headers }).then(j);
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) process.exitCode = 1; };

const actors = await post('/api/eval/actors', { riders: 3, restaurants: 1, customers: 1, near: { lat: 26.2124, lng: 78.1772 }, rider_capacity: 2 });
ok(actors.status === 200 && actors.body.riders.length === 3, 'eval actors created');
const cust = actors.body.customers[0], rest = actors.body.restaurants[0], riders = actors.body.riders;

const items = [{ name: 'Margherita', qty: 2, price: 120 }];
const o1 = await post('/api/orders', { restaurant_id: rest.id, items }, { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'k-1' });
ok(o1.status === 201 && o1.body.total === 240 && o1.body.status === 'PLACED', 'order created with computed total');
const o1b = await post('/api/orders', { restaurant_id: rest.id, items }, { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'k-1' });
ok(o1b.status === 200 && o1b.body.id === o1.body.id, 'idempotent replay returns same order');
const o1c = await post('/api/orders', { restaurant_id: rest.id, items: [{ name: 'Other', qty: 1, price: 50 }] }, { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'k-1' });
ok(o1c.status === 409, 'idempotency key reuse with different body rejected');

const orderId = o1.body.id;
const early = await post(`/api/orders/${orderId}/status`, { status: 'ACCEPTED' }, { authorization: `Bearer ${rest.token}` });
ok(early.status === 409 && early.body.error.code === 'PAYMENT_REQUIRED', 'cannot accept before payment');

const bad = await post('/api/payments/webhook', { id: 'evt_bad', type: 'payment.succeeded', data: { order_id: orderId, amount: 240 } }, { 'x-signature': 't=1,v1=deadbeef' });
ok(bad.status === 400, 'forged webhook rejected');

const t = Math.floor(Date.now() / 1000);
const raw = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: orderId, amount: 240 } });
const sig = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
const pay = await fetch(BASE + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sig}` }, body: raw }).then(j);
ok(pay.status === 200, 'signed webhook accepted');
const replay = await fetch(BASE + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sig}` }, body: raw }).then(j);
ok(replay.status === 200 && replay.body.duplicate === true, 'webhook replay is idempotent');

const acc = await post(`/api/orders/${orderId}/status`, { status: 'ACCEPTED' }, { authorization: `Bearer ${rest.token}` });
ok(acc.status === 200 && acc.body.status === 'ACCEPTED', 'restaurant accepts after payment');
const illegal = await post(`/api/orders/${orderId}/status`, { status: 'DELIVERED' }, { authorization: `Bearer ${rest.token}` });
ok(illegal.status === 409 && illegal.body.error.code === 'ILLEGAL_TRANSITION', 'illegal transition rejected');

const ready = await post(`/api/orders/${orderId}/status`, { status: 'READY' }, { authorization: `Bearer ${rest.token}` });
ok(ready.status === 200 && ready.body.status === 'READY', 'order marked READY');

let offer = null, rider = null;
for (let i = 0; i < 40 && !offer; i++) {
  await new Promise(r => setTimeout(r, 150));
  for (const r of riders) {
    const list = await get(`/api/riders/${r.id}/offers`, { authorization: `Bearer ${r.token}` });
    if (list.body?.offers?.length) { offer = list.body.offers[0]; rider = r; break; }
  }
}
ok(!!offer, 'dispatch offered the order to the nearest rider');
const accept = await post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {}, { authorization: `Bearer ${rider.token}` });
ok(accept.status === 200, 'rider accepted the offer');
const doubleAccept = await post(`/api/riders/${riders.find(x => x.id !== rider.id).id}/offers/${offer.offer_id}/accept`, {}, { authorization: `Bearer ${riders.find(x => x.id !== rider.id).token}` });
ok(doubleAccept.status >= 400, 'second rider cannot take the same offer');

const loc = await post(`/api/riders/${rider.id}/location`, { lat: 26.2130, lng: 78.1780 }, { authorization: `Bearer ${rider.token}` });
ok(loc.status === 200, 'location ping accepted');

const pick = await post(`/api/orders/${orderId}/status`, { status: 'PICKED_UP' }, { authorization: `Bearer ${rider.token}` });
ok(pick.status === 200 && pick.body.status === 'PICKED_UP', 'rider picks up');
const del = await post(`/api/orders/${orderId}/status`, { status: 'DELIVERED' }, { authorization: `Bearer ${rider.token}` });
ok(del.status === 200 && del.body.status === 'DELIVERED', 'rider delivers');

const ask = await post('/api/support/ask', { order_id: orderId, question: 'where is my order?' });
ok(ask.status === 200 && /delivered/i.test(ask.body.answer), 'support answers from real order data: ' + (ask.body.answer || '').slice(0, 80));

const ask2 = await post('/api/support/ask', { order_id: 'ord_does_not_exist', question: 'why is it late?' });
ok(ask2.status === 200 && /can't find/.test(ask2.body.answer), 'support refuses to invent a status');
