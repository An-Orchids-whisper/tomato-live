/**
 * Dispatch worker.
 *
 * Nothing here runs inside an HTTP request. POST /api/orders/:id/status writes
 * the status change, enqueues a `dispatch` job and returns; this worker picks it
 * up, finds the nearest free rider, opens a 30-second offer, and on timeout
 * moves to the next rider.
 *
 * Concurrency safety, in order of how much each one carries:
 *  1. `offers_one_pending_per_order` — a partial unique index means one order can
 *     never hold two live offers, whatever the timing.
 *  2. Assignment happens inside a single IMMEDIATE transaction that re-checks the
 *     offer is still PENDING, unexpired, the order is still unassigned, and the
 *     rider still has capacity. SQLite serialises writers, so the check and the
 *     write cannot interleave.
 *  3. Capacity is counted from the riders row (active_orders) inside the same
 *     transaction, so two simultaneous accepts cannot both take the last slot.
 */
import { db, tx, now, id, enqueue, takeJob, finishJob, logEvent } from './db.js';
import { nearestRiders, sweepOffline, seedNear } from './geo.js';
import { publishStatus, publish } from './tracking.js';

const RADIUS = Number(process.env.DISPATCH_RADIUS_M || 5000);
const OFFER_TIMEOUT = Number(process.env.OFFER_TIMEOUT_SECONDS || 30) * 1000;
const OFFLINE_AFTER = Number(process.env.RIDER_OFFLINE_AFTER_SECONDS || 60) * 1000;

let timer = null;
let running = false;

export function startWorker() {
  if (timer) return;
  timer = setInterval(tick, 200);
  setInterval(() => { try { sweepOffline(OFFLINE_AFTER); } catch (e) { console.error('sweep', e); } }, 5000);
}

export function stopWorker() {
  clearInterval(timer);
  timer = null;
}

async function tick() {
  if (running) return;
  running = true;
  try {
    for (let i = 0; i < 25; i++) {
      const job = takeJob(now());
      if (!job) break;
      try {
        await handle(job);
        finishJob(job.id, null);
      } catch (e) {
        finishJob(job.id, e);
      }
    }
  } finally {
    running = false;
  }
}

async function handle(job) {
  const payload = job.payload ? JSON.parse(job.payload) : {};
  switch (job.type) {
    case 'dispatch': return dispatchOrder(payload.orderId, payload.exclude || []);
    case 'offer_timeout': return expireOffer(payload.offerId, payload.orderId, payload.exclude || []);
    default: return;
  }
}

export function scheduleDispatch(orderId, exclude = []) {
  enqueue('dispatch', { orderId, exclude }, now());
}

/** Pick the nearest rider who has a free slot and offer them the order. */
export function dispatchOrder(orderId, exclude = []) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order) return { dispatched: false, reason: 'ORDER_NOT_FOUND' };
  if (order.status !== 'READY') return { dispatched: false, reason: 'NOT_READY' };
  if (order.rider_id) return { dispatched: false, reason: 'ALREADY_ASSIGNED' };

  const pending = db.prepare("SELECT id FROM offers WHERE order_id = ? AND status = 'PENDING'").get(orderId);
  if (pending) return { dispatched: false, reason: 'OFFER_ALREADY_PENDING' };

  const restaurant = db.prepare('SELECT lat, lng FROM restaurants WHERE id = ?').get(order.restaurant_id);
  const customer = db.prepare('SELECT lat, lng FROM customers WHERE id = ?').get(order.customer_id);
  const origin = (restaurant?.lat != null) ? { lat: restaurant.lat, lng: restaurant.lng } : { lat: customer?.lat ?? 0, lng: customer?.lng ?? 0 };

  seedNear(origin, RADIUS);
  const candidates = nearestRiders(origin, RADIUS, { exclude: new Set(exclude), limit: 40 });
  for (const cand of candidates) {
    const rider = db.prepare('SELECT * FROM riders WHERE id = ?').get(cand.riderId);
    if (!rider) continue;
    if (rider.status === 'OFFLINE') continue;
    const pendingOffers = db.prepare("SELECT COUNT(*) AS n FROM offers WHERE rider_id = ? AND status = 'PENDING'").get(rider.id).n;
    if (rider.active_orders + pendingOffers >= rider.capacity) continue;

    const offerId = id('off');
    const expiresAt = now() + OFFER_TIMEOUT;
    try {
      tx(() => {
        db.prepare('INSERT INTO offers (id, order_id, rider_id, status, expires_at, created_at) VALUES (?,?,?,?,?,?)')
          .run(offerId, orderId, rider.id, 'PENDING', expiresAt, now());
        logEvent(orderId, 'OFFER_SENT', { offer_id: offerId, rider_id: rider.id, distance_m: Math.round(cand.distanceM) });
      });
    } catch (e) {
      continue; // unique index raced us: another dispatch already opened an offer
    }
    enqueue('offer_timeout', { offerId, orderId, exclude: [...exclude, rider.id] }, expiresAt);
    publish(orderId, 'offer', { order_id: orderId, rider_id: rider.id, expires_in_seconds: OFFER_TIMEOUT / 1000 });
    return { dispatched: true, offerId, riderId: rider.id, distanceM: Math.round(cand.distanceM) };
  }
  // Nobody free in radius: retry once the pool has had a moment to free up.
  enqueue('dispatch', { orderId, exclude }, now() + 2000);
  return { dispatched: false, reason: 'NO_RIDER_IN_RADIUS' };
}

function expireOffer(offerId, orderId, exclude) {
  const offer = db.prepare('SELECT * FROM offers WHERE id = ?').get(offerId);
  if (!offer || offer.status !== 'PENDING') return { expired: false };
  tx(() => {
    db.prepare("UPDATE offers SET status = 'EXPIRED', resolved_at = ? WHERE id = ? AND status = 'PENDING'").run(now(), offerId);
    logEvent(orderId, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: offer.rider_id });
  });
  publish(orderId, 'offer_expired', { order_id: orderId, rider_id: offer.rider_id });
  const next = dispatchOrder(orderId, exclude);
  return { expired: true, next };
}

/**
 * Rider accepts. Everything that decides "is this still mine to take?" happens
 * inside one transaction, so an accept that lands 1 ms after the timeout loses.
 */
export function acceptOffer({ riderId, offerId, orderId }) {
  return tx(() => {
    const offer = db.prepare('SELECT * FROM offers WHERE id = ?').get(offerId);
    if (!offer) return { ok: false, status: 404, code: 'OFFER_NOT_FOUND', message: 'Offer not found' };
    if (offer.rider_id !== riderId) return { ok: false, status: 403, code: 'NOT_YOUR_OFFER', message: 'Offer belongs to another rider' };
    if (offer.order_id !== orderId) return { ok: false, status: 400, code: 'OFFER_ORDER_MISMATCH', message: 'Offer does not match order' };
    if (offer.status === 'ACCEPTED') return { ok: false, status: 409, code: 'OFFER_ALREADY_ACCEPTED', message: 'Offer already accepted' };
    if (offer.status !== 'PENDING') return { ok: false, status: 409, code: 'OFFER_NOT_PENDING', message: `Offer is ${offer.status}` };
    if (offer.expires_at <= now()) {
      db.prepare("UPDATE offers SET status = 'EXPIRED', resolved_at = ? WHERE id = ?").run(now(), offerId);
      return { ok: false, status: 409, code: 'OFFER_EXPIRED', message: 'Offer expired; it has moved to the next rider' };
    }

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order) return { ok: false, status: 404, code: 'ORDER_NOT_FOUND', message: 'Order not found' };
    if (order.rider_id) return { ok: false, status: 409, code: 'ORDER_ALREADY_ASSIGNED', message: 'Another rider already has this order' };
    if (order.status !== 'READY') return { ok: false, status: 409, code: 'ORDER_NOT_READY', message: `Order is ${order.status}` };

    const rider = db.prepare('SELECT * FROM riders WHERE id = ?').get(riderId);
    if (!rider) return { ok: false, status: 404, code: 'RIDER_NOT_FOUND', message: 'Rider not found' };
    if (rider.active_orders >= rider.capacity) return { ok: false, status: 409, code: 'RIDER_AT_CAPACITY', message: 'Rider is at capacity' };

    db.prepare("UPDATE offers SET status = 'ACCEPTED', resolved_at = ? WHERE id = ?").run(now(), offerId);
    db.prepare("UPDATE orders SET rider_id = ?, accepted_at = ?, updated_at = ? WHERE id = ? AND rider_id IS NULL")
      .run(riderId, now(), now(), orderId);
    db.prepare("UPDATE riders SET active_orders = active_orders + 1, status = 'BUSY', updated_at = ? WHERE id = ?")
      .run(now(), riderId);
    logEvent(orderId, 'RIDER_ASSIGNED', { rider_id: riderId, offer_id: offerId });
    return { ok: true, riderId, orderId };
  });
}

/** Called when an order reaches DELIVERED or CANCELLED: free the rider slot. */
export function releaseRider(orderId) {
  const order = db.prepare('SELECT rider_id FROM orders WHERE id = ?').get(orderId);
  if (!order?.rider_id) return;
  tx(() => {
    db.prepare('UPDATE riders SET active_orders = MAX(active_orders - 1, 0), updated_at = ? WHERE id = ?').run(now(), order.rider_id);
    const r = db.prepare('SELECT active_orders FROM riders WHERE id = ?').get(order.rider_id);
    if (r && r.active_orders === 0) {
      db.prepare("UPDATE riders SET status = CASE WHEN status = 'OFFLINE' THEN 'OFFLINE' ELSE 'AVAILABLE' END, updated_at = ? WHERE id = ?").run(now(), order.rider_id);
    }
  });
}

export { RADIUS, OFFER_TIMEOUT, OFFLINE_AFTER };
