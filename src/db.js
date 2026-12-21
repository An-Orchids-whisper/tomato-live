import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const DB_PATH = process.env.DB_PATH || './data/tomato.db';
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email TEXT UNIQUE,
  password_hash TEXT,
  display_name TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  capacity INTEGER NOT NULL DEFAULT 2,
  active_orders INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('OFFLINE','AVAILABLE','BUSY')),
  lat REAL,
  lng REAL,
  last_ping_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  lat REAL, lng REAL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT,
  lat REAL, lng REAL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  total INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','FAILED')),
  rider_id TEXT,
  idempotency_key TEXT,
  idempotency_fingerprint TEXT,
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  accepted_at INTEGER,
  ready_at INTEGER,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  eta_seconds INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS orders_idem ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS orders_rider ON orders(rider_id);

CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  price INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS order_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','ACCEPTED','DECLINED','EXPIRED','SUPERSEDED')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id);
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order ON offers(order_id) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS payments (
  event_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  raw TEXT,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT,
  run_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  done_at INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(done_at, run_at);

CREATE TABLE IF NOT EXISTS support_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  tools TEXT,
  created_at INTEGER NOT NULL
);
`);

export const now = () => Date.now();
export const tx = (fn) => db.transaction(fn)();

export function id(prefix) {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}

export function logEvent(orderId, type, payload) {
  db.prepare('INSERT INTO order_events (order_id, type, payload, created_at) VALUES (?,?,?,?)')
    .run(orderId, type, payload ? JSON.stringify(payload) : null, now());
}

export function enqueue(type, payload, runAt = now()) {
  const info = db.prepare('INSERT INTO jobs (type, payload, run_at) VALUES (?,?,?)')
    .run(type, payload ? JSON.stringify(payload) : null, runAt);
  return Number(info.lastInsertRowid);
}

export function takeJob(nowMs) {
  return tx(() => {
    const row = db.prepare(
      `SELECT * FROM jobs WHERE done_at IS NULL AND run_at <= ? AND (locked_until IS NULL OR locked_until < ?)
       ORDER BY run_at ASC, id ASC LIMIT 1`
    ).get(nowMs, nowMs);
    if (!row) return null;
    db.prepare('UPDATE jobs SET locked_until = ?, attempts = attempts + 1 WHERE id = ?')
      .run(nowMs + 15000, row.id);
    return row;
  });
}

export function finishJob(jobId, error) {
  if (error) {
    db.prepare('UPDATE jobs SET locked_until = NULL, last_error = ?, run_at = run_at + 1000 WHERE id = ?')
      .run(String(error).slice(0, 500), jobId);
  } else {
    db.prepare('UPDATE jobs SET done_at = ?, locked_until = NULL WHERE id = ?').run(now(), jobId);
  }
}

export function getOrder(orderId) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!o) return null;
  o.items = db.prepare('SELECT id, name, qty, price FROM order_items WHERE order_id = ?').all(orderId);
  return o;
}

export function orderPublic(o) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    currency: o.currency,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id || null,
    eta_seconds: o.eta_seconds ?? null,
    created_at: new Date(o.created_at).toISOString(),
    updated_at: new Date(o.updated_at).toISOString(),
    items: o.items?.map(i => ({ name: i.name, qty: i.qty, price: i.price })) ?? []
  };
}
