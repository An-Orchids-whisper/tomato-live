/**
 * Mock payment provider webhook.
 * Signature: X-Signature: t=<unix seconds>,v1=<hex hmac-sha256(secret, "<t>.<raw body>")>
 * Replay protection: the event id is the primary key of `payments`, and a
 * timestamp older than the tolerance window is rejected even if the HMAC is valid.
 */
import crypto from 'node:crypto';
import { db, now, logEvent } from './db.js';
import { publish } from './tracking.js';

const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const TOLERANCE = Number(process.env.PAYMENT_TOLERANCE_SECONDS || 300);

export function parseSignature(header) {
  if (!header) return null;
  const parts = Object.fromEntries(header.split(',').map(p => p.trim().split('=')));
  if (!parts.t || !parts.v1) return null;
  const t = Number(parts.t);
  if (!Number.isFinite(t)) return null;
  return { t, v1: parts.v1 };
}

export function verifySignature(rawBody, header, secret = SECRET, tolerance = TOLERANCE) {
  const sig = parseSignature(header);
  if (!sig) return { ok: false, code: 'SIGNATURE_MISSING', message: 'Missing or malformed X-Signature' };
  const skew = Math.abs(Math.floor(Date.now() / 1000) - sig.t);
  if (skew > tolerance) return { ok: false, code: 'SIGNATURE_EXPIRED', message: `Timestamp outside ${tolerance}s tolerance` };
  const expected = crypto.createHmac('sha256', secret).update(`${sig.t}.${rawBody}`).digest('hex');
  const a = Buffer.from(sig.v1, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, code: 'SIGNATURE_INVALID', message: 'Signature does not match body' };
  }
  return { ok: true };
}

export function processEvent(event) {
  if (!event || typeof event !== 'object') return { ok: false, status: 400, code: 'INVALID_BODY', message: 'Body must be JSON' };
  const { id: eventId, type, data } = event;
  if (!eventId || !type || !data?.order_id) {
    return { ok: false, status: 400, code: 'INVALID_EVENT', message: 'id, type and data.order_id are required' };
  }
  const existing = db.prepare('SELECT event_id FROM payments WHERE event_id = ?').get(eventId);
  if (existing) return { ok: true, duplicate: true, status: 200 };

  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(data.order_id);
  if (!order) return { ok: false, status: 404, code: 'ORDER_NOT_FOUND', message: 'Unknown order' };

  if (type !== 'payment.succeeded') {
    db.prepare('INSERT INTO payments (event_id, order_id, amount, status, raw, received_at) VALUES (?,?,?,?,?,?)')
      .run(eventId, order.id, Number(data.amount || 0), 'IGNORED', JSON.stringify(event), now());
    return { ok: true, ignored: true, status: 200 };
  }

  if (Number(data.amount) !== order.total) {
    return { ok: false, status: 409, code: 'AMOUNT_MISMATCH', message: `Expected ${order.total}, got ${data.amount}` };
  }

  const txResult = db.transaction(() => {
    db.prepare('INSERT INTO payments (event_id, order_id, amount, status, raw, received_at) VALUES (?,?,?,?,?,?)')
      .run(eventId, order.id, Number(data.amount), 'SUCCEEDED', JSON.stringify(event), now());
    db.prepare("UPDATE orders SET payment_status = 'PAID', updated_at = ? WHERE id = ?").run(now(), order.id);
    logEvent(order.id, 'PAYMENT_SUCCEEDED', { event_id: eventId, amount: Number(data.amount) });
    return true;
  })();

  publish(order.id, 'payment', { order_id: order.id, payment_status: 'PAID' });
  return { ok: true, processed: txResult, status: 200 };
}
