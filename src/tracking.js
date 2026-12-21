/**
 * Realtime gateway: Server-Sent Events per order.
 * Customers hold one connection; the dispatch worker and location ingest push
 * into it. ETA is recomputed on every rider ping (throttled to 1/s).
 */
import { db, now } from './db.js';
import { getLocation, haversine } from './geo.js';

const channels = new Map(); // orderId -> Set(reply)
const lastEtaPush = new Map();

export function subscribe(orderId, reply) {
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  reply.raw.write(`retry: 3000\n\n`);
  if (!channels.has(orderId)) channels.set(orderId, new Set());
  channels.get(orderId).add(reply);
  const hb = setInterval(() => { try { reply.raw.write(': ping\n\n'); } catch {} }, 15000);
  reply.raw.on('close', () => {
    clearInterval(hb);
    channels.get(orderId)?.delete(reply);
    if (channels.get(orderId)?.size === 0) channels.delete(orderId);
  });
}

export function publish(orderId, event, data) {
  const set = channels.get(orderId);
  if (!set) return 0;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let n = 0;
  for (const reply of set) {
    try { reply.raw.write(payload); n++; } catch { set.delete(reply); }
  }
  return n;
}

export function etaFor(orderId) {
  const order = db.prepare('SELECT o.*, c.lat AS c_lat, c.lng AS c_lng FROM orders o LEFT JOIN customers c ON c.id = o.customer_id WHERE o.id = ?').get(orderId);
  if (!order) return null;
  if (order.status === 'DELIVERED') return 0;
  const speed = Number(process.env.RIDER_ACCEPT_SPEED_MPS || 6.5);
  const riderLoc = order.rider_id ? getLocation(order.rider_id) : null;
  if (!riderLoc || order.c_lat == null) return order.eta_seconds ?? null;
  const metres = haversine({ lat: riderLoc.lat, lng: riderLoc.lng }, { lat: order.c_lat, lng: order.c_lng });
  const traffic = 1.35; // road distance vs straight line
  const handover = order.status === 'PICKED_UP' ? 90 : 240;
  return Math.round((metres * traffic) / speed + handover);
}

/** Called on every rider ping: push location + refreshed ETA to that rider's active orders. */
export function onRiderMoved(riderId, lat, lng) {
  const orders = db.prepare("SELECT id, status FROM orders WHERE rider_id = ? AND status IN ('READY','PICKED_UP','ACCEPTED')").all(riderId);
  for (const o of orders) {
    const key = o.id;
    const last = lastEtaPush.get(key) || 0;
    if (now() - last < 900) continue; // 1/s per order is enough for a 5s ping cadence
    lastEtaPush.set(key, now());
    const eta = etaFor(o.id);
    db.prepare('UPDATE orders SET eta_seconds = ?, updated_at = ? WHERE id = ?').run(eta, now(), o.id);
    publish(o.id, 'location', { order_id: o.id, rider: { lat, lng }, eta_seconds: eta, at: new Date().toISOString() });
  }
}

export function publishStatus(orderId, status, extra = {}) {
  const eta = etaFor(orderId);
  db.prepare('UPDATE orders SET eta_seconds = ?, updated_at = ? WHERE id = ?').run(eta, now(), orderId);
  publish(orderId, 'status', { order_id: orderId, status, eta_seconds: eta, ...extra, at: new Date().toISOString() });
}
