/**
 * Demo accounts, so the live link can be opened and poked at by hand.
 *   node scripts/seed.js            (uses DB_PATH / PORT env like the server)
 */
import { db, now, id } from '../src/db.js';
import { signToken } from '../src/auth.js';
import crypto from 'node:crypto';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hashPassword = (p) => sha256(`tomato:${p}`);
const password = 'demo1234';

function user(role, email) {
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return existing.id;
  const userId = id('usr');
  db.prepare('INSERT INTO users (id, role, email, password_hash, created_at) VALUES (?,?,?,?,?)')
    .run(userId, role, email, hashPassword(password), now());
  return userId;
}

const near = { lat: 26.2124, lng: 78.1772 };

const admin = user('admin', 'admin@tomato.dev');

const custUser = user('customer', 'customer@tomato.dev');
let cust = db.prepare('SELECT id FROM customers WHERE user_id = ?').get(custUser);
if (!cust) {
  const cid = id('cus');
  db.prepare('INSERT INTO customers (id, user_id, name, lat, lng, created_at) VALUES (?,?,?,?,?,?)')
    .run(cid, custUser, 'Demo Customer', near.lat + 0.01, near.lng + 0.01, now());
  cust = { id: cid };
}

const restUser = user('restaurant', 'restaurant@tomato.dev');
let rest = db.prepare('SELECT id FROM restaurants WHERE user_id = ?').get(restUser);
if (!rest) {
  const rid = id('rst');
  db.prepare('INSERT INTO restaurants (id, user_id, name, lat, lng, created_at) VALUES (?,?,?,?,?,?)')
    .run(rid, restUser, 'Demo Kitchen', near.lat, near.lng, now());
  rest = { id: rid };
}

const riderUser = user('rider', 'rider@tomato.dev');
let rider = db.prepare('SELECT id FROM riders WHERE user_id = ?').get(riderUser);
if (!rider) {
  const rid = id('rdr');
  db.prepare('INSERT INTO riders (id, user_id, capacity, active_orders, status, lat, lng, last_ping_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(rid, riderUser, 2, 0, 'AVAILABLE', near.lat + 0.002, near.lng + 0.002, now(), now());
  rider = { id: rid };
}

console.log(JSON.stringify({
  password,
  admin: { email: 'admin@tomato.dev', user_id: admin },
  customer: { email: 'customer@tomato.dev', id: cust.id },
  restaurant: { email: 'restaurant@tomato.dev', id: rest.id },
  rider: { email: 'rider@tomato.dev', id: rider.id }
}, null, 2));
