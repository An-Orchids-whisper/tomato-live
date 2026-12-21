/**
 * Rider location store.
 *
 * Writes: an in-memory grid keyed by ~250 m cells. A ping is O(1) and never
 * touches disk; the rider row is flushed at most once a second per rider and
 * on every state change, which is what keeps 10k pings/s cheap on one node.
 * Reads: expanding-ring nearest search over the grid, then exact haversine.
 *
 * This is the "Redis GEO or similar" slot from the brief. The swap to Redis
 * GEO / PostGIS is a one-module change: same interface, see ARCHITECTURE.md.
 */
import { db, now } from './db.js';

const CELL_DEG = 0.0025; // ~275 m at Indian latitudes
const grid = new Map(); // "cx:cy" -> Map(riderId -> {lat,lng,lastPing})
const lastFlush = new Map();

const key = (cx, cy) => `${cx}:${cy}`;
const cellOf = (lat, lng) => [Math.floor(lat / CELL_DEG), Math.floor(lng / CELL_DEG)];

export const R = 6371000;
export function haversine(a, b) {
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function recordPing(riderId, lat, lng) {
  const prev = index.get(riderId);
  if (prev) {
    const k = key(...cellOf(prev.lat, prev.lng));
    grid.get(k)?.delete(riderId);
  }
  const entry = { lat, lng, lastPing: now() };
  index.set(riderId, entry);
  const k = key(...cellOf(lat, lng));
  if (!grid.has(k)) grid.set(k, new Map());
  grid.get(k).set(riderId, entry);

  const last = lastFlush.get(riderId) || 0;
  if (entry.lastPing - last > 1000) {
    lastFlush.set(riderId, entry.lastPing);
    db.prepare('UPDATE riders SET lat = ?, lng = ?, last_ping_at = ?, status = CASE WHEN status = \'OFFLINE\' THEN \'AVAILABLE\' ELSE status END, updated_at = ? WHERE id = ?')
      .run(lat, lng, entry.lastPing, entry.lastPing, riderId);
  }
  return entry;
}

export const index = new Map(); // riderId -> {lat,lng,lastPing}

export function getLocation(riderId) {
  return index.get(riderId) || null;
}

export function nearestRiders(point, radiusM, { exclude = new Set(), limit = 20 } = {}) {
  const out = [];
  const [cx, cy] = cellOf(point.lat, point.lng);
  const maxRing = Math.max(1, Math.ceil(radiusM / (CELL_DEG * 111000)) + 1);
  for (let ring = 0; ring <= maxRing; ring++) {
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        if (ring > 0 && Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const bucket = grid.get(key(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const [riderId, loc] of bucket) {
          if (exclude.has(riderId)) continue;
          const d = haversine(point, loc);
          if (d <= radiusM) out.push({ riderId, distanceM: d, ...loc });
        }
      }
    }
    if (out.length >= limit && ring > 0) break;
  }
  return out.sort((a, b) => a.distanceM - b.distanceM).slice(0, limit);
}

/** Riders whose last ping is older than the offline window are marked OFFLINE. */
export function sweepOffline(offlineAfterMs) {
  const cutoff = now() - offlineAfterMs;
  const stale = db.prepare("SELECT id FROM riders WHERE status != 'OFFLINE' AND (last_ping_at IS NULL OR last_ping_at < ?)").all(cutoff);
  if (!stale.length) return 0;
  const upd = db.prepare("UPDATE riders SET status = 'OFFLINE', updated_at = ? WHERE id = ?");
  const t = now();
  for (const r of stale) {
    upd.run(t, r.id);
    const loc = index.get(r.id);
    if (loc) {
      const k = key(...cellOf(loc.lat, loc.lng));
      grid.get(k)?.delete(r.id);
      index.delete(r.id);
    }
  }
  return stale.length;
}

/** Seed the in-memory index from rows that are already fresh in SQLite. */
export function seedNear(point, radiusM) {
  const dLat = radiusM / 111000;
  const dLng = radiusM / (111000 * Math.cos(point.lat * Math.PI / 180));
  const rows = db.prepare(`SELECT id, lat, lng, last_ping_at FROM riders
    WHERE status != 'OFFLINE' AND lat IS NOT NULL AND last_ping_at > ?
      AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`)
    .all(now() - 60000, point.lat - dLat, point.lat + dLat, point.lng - dLng, point.lng + dLng);
  let added = 0;
  for (const r of rows) {
    if (index.has(r.id)) continue;
    index.set(r.id, { lat: r.lat, lng: r.lng, lastPing: r.last_ping_at });
    const k = key(...cellOf(r.lat, r.lng));
    if (!grid.has(k)) grid.set(k, new Map());
    grid.get(k).set(r.id, index.get(r.id));
    added++;
  }
  return added;
}

export function hydrate() {
  const rows = db.prepare("SELECT id, lat, lng, last_ping_at FROM riders WHERE lat IS NOT NULL AND status != 'OFFLINE'").all();
  for (const r of rows) {
    index.set(r.id, { lat: r.lat, lng: r.lng, lastPing: r.last_ping_at || 0 });
    const k = key(...cellOf(r.lat, r.lng));
    if (!grid.has(k)) grid.set(k, new Map());
    grid.get(k).set(r.id, index.get(r.id));
  }
  return rows.length;
}
