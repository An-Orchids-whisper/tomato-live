import crypto from 'node:crypto';
import { db, tx, now, id, getOrder, orderPublic, logEvent } from './db.js';
import { signToken, verifyToken, authHook } from './auth.js';
import { canTransition, STATUS } from './state.js';
import { scheduleDispatch, acceptOffer, releaseRider } from './dispatch.js';
import { recordPing } from './geo.js';
import { onRiderMoved, subscribe, etaFor, publishStatus } from './tracking.js';
import { verifySignature, processEvent } from './payments.js';
import { answerQuestion, classifyDelay } from './support.js';

const fail = (reply, status, code, message, details) =>
  reply.code(status).send({ error: { code, message, ...(details ? { details } : {}) } });

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hashPassword = (p) => sha256(`tomato:${p}`);

export function createUser({ role, email, password, displayName }) {
  const userId = id('usr');
  db.prepare('INSERT INTO users (id, role, email, password_hash, display_name, created_at) VALUES (?,?,?,?,?,?)')
    .run(userId, role, email || null, password ? hashPassword(password) : null, displayName || null, now());
  return userId;
}

function riderIdFor(userId) {
  return db.prepare('SELECT id FROM riders WHERE user_id = ?').get(userId)?.id;
}

function canSee(claims, order) {
  if (claims.role === 'admin') return true;
  if (claims.role === 'customer') {
    const c = db.prepare('SELECT id FROM customers WHERE user_id = ?').get(claims.sub);
    return c?.id === order.customer_id;
  }
  if (claims.role === 'restaurant') {
    const r = db.prepare('SELECT id FROM restaurants WHERE user_id = ?').get(claims.sub);
    return r?.id === order.restaurant_id;
  }
  if (claims.role === 'rider') {
    const r = riderIdFor(claims.sub);
    return !!r && r === order.rider_id;
  }
  return false;
}

export function registerRoutes(app) {
  app.get('/health', async () => ({ ok: true, service: 'tomato-live', time: new Date().toISOString() }));
  app.get('/openapi.json', async (req, reply) => { reply.header('content-type', 'application/json'); return app.openapiSpec; });
  app.get('/docs', async (req, reply) => { reply.header('content-type', 'text/html; charset=utf-8'); return app.docsHtml; });
  app.get('/', async (req, reply) => { reply.header('content-type', 'text/html; charset=utf-8'); return app.docsHtml; });

  app.post('/api/auth/login', async (req, reply) => {
    const { email, password } = req.body || {};
    if (!email || !password) return fail(reply, 400, 'VALIDATION_ERROR', 'email and password are required');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || user.password_hash !== hashPassword(password)) return fail(reply, 401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    return { token: signToken({ sub: user.id, role: user.role }), role: user.role, user_id: user.id, expires_in: Number(process.env.JWT_TTL_SECONDS || 86400) };
  });

  app.get('/api/me', { preHandler: async (req, reply) => authHook(req, reply) }, async (req) => {
    const user = db.prepare('SELECT id, role, email, display_name FROM users WHERE id = ?').get(req.user.sub);
    return {
      user,
      rider: db.prepare('SELECT id, capacity, active_orders, status FROM riders WHERE user_id = ?').get(req.user.sub) || null,
      customer: db.prepare('SELECT id FROM customers WHERE user_id = ?').get(req.user.sub) || null,
      restaurant: db.prepare('SELECT id, name FROM restaurants WHERE user_id = ?').get(req.user.sub) || null
    };
  });

  app.post('/api/orders', { preHandler: async (req, reply) => authHook(req, reply, ['customer', 'admin']) }, async (req, reply) => {
    const idem = req.headers['idempotency-key'];
    console.log('DBG start', idem);
    const { restaurant_id, items } = req.body || {};
    if (!restaurant_id || !Array.isArray(items) || items.length === 0) return fail(reply, 400, 'VALIDATION_ERROR', 'restaurant_id and a non-empty items[] are required');
    for (const it of items) {
      if (!it.name || !Number.isInteger(it.qty) || it.qty < 1 || !Number.isInteger(it.price) || it.price < 0) {
        return fail(reply, 400, 'VALIDATION_ERROR', 'each item needs name, integer qty >= 1 and integer price >= 0');
      }
    }
    if (!db.prepare('SELECT id FROM restaurants WHERE id = ?').get(restaurant_id)) return fail(reply, 404, 'RESTAURANT_NOT_FOUND', 'Unknown restaurant_id');
    const customer = db.prepare('SELECT * FROM customers WHERE user_id = ?').get(req.user.sub);
    if (!customer && req.user.role !== 'admin') return fail(reply, 403, 'NOT_A_CUSTOMER', 'This account has no customer profile');

    console.log('DBG validated');
    const total = items.reduce((s, it) => s + it.qty * it.price, 0);
    const fingerprint = sha256(JSON.stringify({ restaurant_id, items }));

    if (idem) {
      const existing = db.prepare('SELECT * FROM orders WHERE idempotency_key = ?').get(idem);
      if (existing) {
        if (existing.idempotency_fingerprint !== fingerprint) return fail(reply, 409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request body');
        return reply.code(200).send(orderPublic(getOrder(existing.id)));
      }
    }

    console.log('DBG before tx');
    const orderId = id('ord');
    try {
      tx(() => {
        db.prepare(`INSERT INTO orders (id, customer_id, restaurant_id, status, total, currency, payment_status, idempotency_key, idempotency_fingerprint, created_at, updated_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(orderId, customer.id, restaurant_id, STATUS.PLACED, total, 'INR', 'PENDING', idem || null, fingerprint, now(), now());
        const ins = db.prepare('INSERT INTO order_items (id, order_id, name, qty, price) VALUES (?,?,?,?,?)');
        for (const it of items) ins.run(id('itm'), orderId, it.name, it.qty, it.price);
        logEvent(orderId, 'ORDER_PLACED', { total });
      });
    } catch (e) {
      if (String(e.message).includes('UNIQUE') && idem) {
        const existing = db.prepare('SELECT * FROM orders WHERE idempotency_key = ?').get(idem);
        if (existing) return reply.code(200).send(orderPublic(getOrder(existing.id)));
      }
      throw e;
    }
    console.log('DBG after tx');
    return reply.code(201).send(orderPublic(getOrder(orderId)));
  });

  app.get('/api/orders/:id', { preHandler: async (req, reply) => authHook(req, reply) }, async (req, reply) => {
    const order = getOrder(req.params.id);
    if (!order) return fail(reply, 404, 'ORDER_NOT_FOUND', 'Unknown order');
    if (!canSee(req.user, order)) return fail(reply, 403, 'FORBIDDEN', 'This order belongs to someone else');
    return orderPublic(order);
  });

  app.post('/api/orders/:id/status', { preHandler: async (req, reply) => authHook(req, reply) }, async (req, reply) => {
    const { status, reason } = req.body || {};
    if (!status || typeof status !== 'string') return fail(reply, 400, 'VALIDATION_ERROR', 'status is required');
    const order = getOrder(req.params.id);
    if (!order) return fail(reply, 404, 'ORDER_NOT_FOUND', 'Unknown order');
    if (!canSee(req.user, order)) return fail(reply, 403, 'FORBIDDEN', 'This order belongs to someone else');
    const check = canTransition(order.status, status, req.user.role);
    if (!check.ok) return fail(reply, 409, check.code, check.message, { from: order.status, to: status });
    if (status === STATUS.ACCEPTED && order.payment_status !== 'PAID') return fail(reply, 409, 'PAYMENT_REQUIRED', 'Order can only be accepted after payment succeeds');
    if (status === STATUS.PICKED_UP && req.user.role === 'rider' && order.rider_id !== riderIdFor(req.user.sub)) {
      return fail(reply, 403, 'NOT_YOUR_ORDER', 'This order is assigned to another rider');
    }
    const t = now();
    tx(() => {
      const sets = ['status = ?', 'updated_at = ?'];
      const vals = [status, t];
      if (status === STATUS.ACCEPTED) { sets.push('accepted_at = ?'); vals.push(t); }
      if (status === STATUS.READY) { sets.push('ready_at = ?'); vals.push(t); }
      if (status === STATUS.PICKED_UP) { sets.push('picked_up_at = ?'); vals.push(t); }
      if (status === STATUS.DELIVERED) { sets.push('delivered_at = ?'); vals.push(t); }
      if (status === STATUS.CANCELLED) { sets.push('cancel_reason = ?'); vals.push(reason || null); }
      db.prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`).run(...vals, order.id);
      logEvent(order.id, 'STATUS_CHANGED', { from: order.status, to: status, role: req.user.role, reason: reason || null });
    });
    if (status === STATUS.READY) scheduleDispatch(order.id);
    if (status === STATUS.DELIVERED || status === STATUS.CANCELLED) releaseRider(order.id);
    publishStatus(order.id, status, { reason: reason || undefined });
    return orderPublic(getOrder(order.id));
  });

  app.get('/api/orders/:id/track', async (req, reply) => {
    const token = req.query?.token || (req.headers.authorization || '').replace('Bearer ', '');
    const claims = verifyToken(token);
    const order = getOrder(req.params.id);
    if (!order) return fail(reply, 404, 'ORDER_NOT_FOUND', 'Unknown order');
    if (claims && !canSee(claims, order)) return fail(reply, 403, 'FORBIDDEN', 'This order belongs to someone else');
    if (!claims && !req.query?.token) return fail(reply, 401, 'UNAUTHORIZED', 'Pass ?token= or a bearer token');
    subscribe(order.id, reply);
    publish(order.id, 'snapshot', { order_id: order.id, status: order.status, eta_seconds: etaFor(order.id) });
    return reply;
  });

  app.post('/api/riders/:id/location', { preHandler: async (req, reply) => authHook(req, reply, ['rider', 'admin']) }, async (req, reply) => {
    const { lat, lng } = req.body || {};
    if (typeof lat !== 'number' || typeof lng !== 'number' || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return fail(reply, 400, 'VALIDATION_ERROR', 'lat and lng must be numbers within valid ranges');
    }
    const rider = db.prepare('SELECT * FROM riders WHERE id = ?').get(req.params.id);
    if (!rider) return fail(reply, 404, 'RIDER_NOT_FOUND', 'Unknown rider');
    if (req.user.role === 'rider' && rider.user_id !== req.user.sub) return fail(reply, 403, 'FORBIDDEN', 'Not your rider profile');
    recordPing(rider.id, lat, lng);
    onRiderMoved(rider.id, lat, lng);
    return { ok: true, rider_id: rider.id, recorded_at: new Date().toISOString() };
  });

  app.get('/api/riders/:id/offers', { preHandler: async (req, reply) => authHook(req, reply, ['rider', 'admin']) }, async (req, reply) => {
    const rider = db.prepare('SELECT * FROM riders WHERE id = ?').get(req.params.id);
    if (!rider) return fail(reply, 404, 'RIDER_NOT_FOUND', 'Unknown rider');
    const rows = db.prepare("SELECT id, order_id, expires_at FROM offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ? ORDER BY created_at ASC").all(rider.id, now());
    return { offers: rows.map(r => ({ offer_id: r.id, order_id: r.order_id, expires_in_seconds: Math.max(0, Math.round((r.expires_at - now()) / 1000)) })) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', { preHandler: async (req, reply) => authHook(req, reply, ['rider', 'admin']) }, async (req, reply) => {
    const rider = db.prepare('SELECT * FROM riders WHERE id = ?').get(req.params.id);
    if (!rider) return fail(reply, 404, 'RIDER_NOT_FOUND', 'Unknown rider');
    if (req.user.role === 'rider' && rider.user_id !== req.user.sub) return fail(reply, 403, 'FORBIDDEN', 'Not your rider profile');
    const offer = db.prepare('SELECT order_id FROM offers WHERE id = ?').get(req.params.offerId);
    if (!offer) return fail(reply, 404, 'OFFER_NOT_FOUND', 'Unknown offer');
    const result = acceptOffer({ riderId: rider.id, offerId: req.params.offerId, orderId: offer.order_id });
    if (!result.ok) return fail(reply, result.status, result.code, result.message);
    publishStatus(result.orderId, 'READY', { rider_id: result.riderId, event: 'rider_assigned' });
    return { ok: true, order_id: result.orderId, rider_id: result.riderId, assigned_at: new Date().toISOString() };
  });

  app.post('/api/payments/webhook', async (req, reply) => {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    const check = verifySignature(raw, req.headers['x-signature']);
    if (!check.ok) return fail(reply, 400, check.code, check.message);
    let event;
    try { event = JSON.parse(raw); } catch { return fail(reply, 400, 'INVALID_JSON', 'Body must be valid JSON'); }
    const result = processEvent(event);
    if (!result.ok) return fail(reply, result.status, result.code, result.message);
    return reply.code(result.status).send({ received: true, duplicate: !!result.duplicate });
  });

  app.post('/api/support/ask', async (req, reply) => {
    const { order_id, question } = req.body || {};
    if (!question || typeof question !== 'string') return fail(reply, 400, 'VALIDATION_ERROR', 'question is required');
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (token) {
      const claims = verifyToken(token);
      if (!claims) return fail(reply, 401, 'UNAUTHORIZED', 'Invalid token');
      if (order_id) {
        const order = getOrder(order_id);
        if (order && !canSee(claims, order)) return fail(reply, 403, 'FORBIDDEN', 'This order belongs to someone else');
      }
    }
    const result = answerQuestion({ question, order_id });
    db.prepare('INSERT INTO support_messages (order_id, question, answer, tools, created_at) VALUES (?,?,?,?,?)')
      .run(order_id || null, question, result.answer, JSON.stringify(result.tools || []), now());
    return result;
  });

  app.get('/api/support/delay-reasons/:orderId', { preHandler: async (req, reply) => authHook(req, reply, ['admin', 'restaurant']) }, async (req, reply) => {
    const order = getOrder(req.params.orderId);
    if (!order) return fail(reply, 404, 'ORDER_NOT_FOUND', 'Unknown order');
    return { order_id: order.id, classification: classifyDelay(order.id) };
  });

  if (String(process.env.ENABLE_EVAL_HOOKS || '').toLowerCase() === 'true') {
    app.post('/api/eval/actors', async (req, reply) => {
      const { riders = 0, restaurants = 0, customers = 0, near, rider_capacity = 2 } = req.body || {};
      const lat = Number(near?.lat ?? 12.9716);
      const lng = Number(near?.lng ?? 77.5946);
      const jitter = () => (Math.random() - 0.5) * 0.02;
      const out = { riders: [], restaurants: [], customers: [] };
      const stamp = Date.now().toString(36) + Math.floor(Math.random() * 1000);
      tx(() => {
        for (let i = 0; i < riders; i++) {
          const userId = createUser({ role: 'rider', email: `rider${stamp}_${i}@eval.tomato`, password: 'password123' });
          const riderId = id('rdr');
          db.prepare('INSERT INTO riders (id, user_id, capacity, active_orders, status, lat, lng, last_ping_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(riderId, userId, rider_capacity, 0, 'AVAILABLE', lat + jitter(), lng + jitter(), now(), now());
          out.riders.push({ id: riderId, token: signToken({ sub: userId, role: 'rider' }), capacity: rider_capacity });
        }
        for (let i = 0; i < restaurants; i++) {
          const userId = createUser({ role: 'restaurant', email: `rest${stamp}_${i}@eval.tomato`, password: 'password123' });
          const restId = id('rst');
          db.prepare('INSERT INTO restaurants (id, user_id, name, lat, lng, created_at) VALUES (?,?,?,?,?,?)')
            .run(restId, userId, `Eval Kitchen ${i}`, lat + jitter(), lng + jitter(), now());
          out.restaurants.push({ id: restId, token: signToken({ sub: userId, role: 'restaurant' }) });
        }
        for (let i = 0; i < customers; i++) {
          const userId = createUser({ role: 'customer', email: `cust${stamp}_${i}@eval.tomato`, password: 'password123' });
          const custId = id('cus');
          db.prepare('INSERT INTO customers (id, user_id, name, lat, lng, created_at) VALUES (?,?,?,?,?,?)')
            .run(custId, userId, `Eval Customer ${i}`, lat + jitter(), lng + jitter(), now());
          out.customers.push({ id: custId, token: signToken({ sub: userId, role: 'customer' }) });
        }
      });
      return out;
    });
  }
}
