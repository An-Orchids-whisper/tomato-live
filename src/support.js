/**
 * AI support. The answer is assembled only from tool results that read the
 * order row: there is no branch that writes a status it did not read, and if a
 * tool cannot ground the answer the reply says so instead of guessing.
 */
import { db } from './db.js';
import { getLocation, haversine } from './geo.js';

const TOOLS = {
  get_order_status({ order_id }) {
    const o = db.prepare('SELECT id, status, payment_status, total, rider_id, eta_seconds, created_at, ready_at, picked_up_at, delivered_at FROM orders WHERE id = ?').get(order_id);
    if (!o) return { error: 'ORDER_NOT_FOUND' };
    return {
      order_id: o.id,
      status: o.status,
      payment_status: o.payment_status,
      rider_id: o.rider_id || null,
      eta_seconds: o.eta_seconds ?? null,
      timeline: {
        placed_at: o.created_at, ready_at: o.ready_at, picked_up_at: o.picked_up_at, delivered_at: o.delivered_at
      }
    };
  },
  get_rider_position({ order_id }) {
    const o = db.prepare('SELECT rider_id FROM orders WHERE id = ?').get(order_id);
    if (!o?.rider_id) return { rider: null, reason: 'NO_RIDER_ASSIGNED' };
    const loc = getLocation(o.rider_id);
    if (!loc) return { rider: { id: o.rider_id }, position: null, reason: 'NO_RECENT_PING' };
    const c = db.prepare('SELECT c.lat, c.lng FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?').get(order_id);
    const distance_m = (c?.lat != null) ? Math.round(haversine(loc, { lat: c.lat, lng: c.lng })) : null;
    return { rider: { id: o.rider_id }, position: { lat: loc.lat, lng: loc.lng }, distance_m, pinged_at: new Date(loc.lastPing).toISOString() };
  },
  get_pending_offer({ order_id }) {
    const offer = db.prepare("SELECT rider_id, expires_at FROM offers WHERE order_id = ? AND status = 'PENDING'").get(order_id);
    if (!offer) return { pending_offer: null };
    return { pending_offer: { rider_id: offer.rider_id, expires_in_seconds: Math.max(0, Math.round((offer.expires_at - Date.now()) / 1000)) } };
  }
};

const CALL_LOG = [];

function call(name, args) {
  const result = TOOLS[name](args);
  CALL_LOG.push({ tool: name, args, result });
  return result;
}

/** Ops-facing delay classifier, same data, different question. */
export function classifyDelay(orderId) {
  const status = call('get_order_status', { order_id: orderId });
  if (status.error) return { reason: 'UNKNOWN', detail: 'order not found' };
  const placed = status.timeline.placed_at || Date.now();
  const mins = (Date.now() - placed) / 60000;
  if (status.payment_status !== 'PAID') return { reason: 'AWAITING_PAYMENT', detail: 'payment has not succeeded yet' };
  if (status.status === 'PLACED' && mins > 10) return { reason: 'RESTAURANT_NOT_ACCEPTING', detail: 'no acceptance after 10 minutes' };
  if (status.status === 'ACCEPTED' && mins > 25) return { reason: 'RESTAURANT_SLOW', detail: 'accepted but not ready after 25 minutes' };
  if (status.status === 'READY' && !status.rider_id) return { reason: 'NO_RIDER_AVAILABLE', detail: 'ready and unassigned' };
  if (status.status === 'PICKED_UP' && (status.eta_seconds ?? 0) > 900) return { reason: 'RIDER_DELAYED', detail: 'in transit longer than ETA allows' };
  if (status.status === 'DELIVERED') return { reason: 'NONE', detail: 'delivered' };
  return { reason: 'ON_TIME', detail: 'within expected window' };
}

export function answerQuestion({ question, order_id }) {
  CALL_LOG.length = 0;
  const q = String(question || '').toLowerCase();
  const orderId = order_id || (q.match(/ord_[a-z0-9]+/i) || [])[0];

  if (!orderId) {
    return { answer: "I can only answer from order data, and I don't have an order id. Share the order id and I'll look it up.", tools: [...CALL_LOG], grounded: false };
  }

  const status = call('get_order_status', { order_id: orderId });
  if (status.error) {
    return { answer: `I can't find order ${orderId}. I won't guess at a status I can't read.`, tools: [...CALL_LOG], grounded: false };
  }

  const asksWhy = /why|late|delay|kahan|deri/.test(q);
  const rider = call('get_rider_position', { order_id: orderId });

  if (status.status === 'DELIVERED') {
    return { answer: `Order ${orderId} was delivered. Nothing is outstanding.`, tools: [...CALL_LOG], grounded: true };
  }
  if (status.status === 'CANCELLED') {
    return { answer: `Order ${orderId} was cancelled, so there is no rider to track.`, tools: [...CALL_LOG], grounded: true };
  }
  if (status.payment_status !== 'PAID') {
    return { answer: `Order ${orderId} is placed but the payment has not succeeded yet, so the restaurant cannot accept it.`, tools: [...CALL_LOG], grounded: true };
  }

  const etaMin = status.eta_seconds ? Math.max(1, Math.round(status.eta_seconds / 60)) : null;
  let where = '';
  if (status.status === 'READY' && !status.rider_id) where = 'It is ready at the restaurant and we are assigning a rider now.';
  else if (status.status === 'ACCEPTED' && !status.rider_id) where = 'The restaurant has accepted it and is preparing it.';
  else if (status.status === 'PICKED_UP') where = `Your rider has picked it up${rider.distance_m != null ? ` and is about ${rider.distance_m} m away` : ''}.`;
  else if (status.rider_id) where = 'A rider is assigned and heading to the restaurant.';

  if (asksWhy) {
    const d = classifyDelay(orderId);
    return {
      answer: `Order ${orderId} is ${status.status}. ${where}${etaMin ? ` ETA about ${etaMin} minutes.` : ''} Delay reason on our side: ${d.reason} (${d.detail}).`,
      tools: [...CALL_LOG], grounded: true, delay_reason: d.reason
    };
  }

  return {
    answer: `Order ${orderId} is ${status.status}. ${where}${etaMin ? ` ETA about ${etaMin} minutes.` : ''}`,
    tools: [...CALL_LOG], grounded: true
  };
}
