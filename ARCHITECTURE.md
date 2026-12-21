# Architecture

## The shape of it

```
                    +----------------------------------------------------------+
  customer  ------->|  Fastify HTTP API                                        |
  restaurant ------>|  auth (JWT + role) . validation . uniform errors         |
  rider     ------->|  /api/orders . /api/riders . /api/payments . /api/support|
                    +-------+--------------------------+-----------------------+
                            | write                    | enqueue
                            v                          v
                    +---------------+          +----------------+
                    |  SQLite (WAL) |<-------->|  jobs table    |
                    |  orders       |          |  (queue)       |
                    |  offers       |          +-------+--------+
                    |  payments     |                  | poll every 200 ms
                    |  riders       |                  v
                    +-------+-------+        +----------------------+
                            |                |  dispatch worker     |
                            |                |  nearest rider       |
                            |                |  30 s offer + retry  |
                            |                +-------+--------------+
                            |                        | publish
                    +-------v--------+        +------v---------+
                    |  geo index     |<------>|  SSE hub       |--> customer
                    |  (in memory)   |  ping  |  per order     |
                    +----------------+        +----------------+
```

One process, four modules with one job each: **ingest** (HTTP), **state** (SQLite + transitions),
**dispatch** (queue worker), **realtime** (SSE). Nothing dispatches inside a request:
`POST /api/orders/:id/status` writes the status, enqueues a job and returns.

## Data model

| Table | What it holds | Why it looks like this |
| --- | --- | --- |
| `orders` | status, total, payment_status, rider_id, idempotency_key + fingerprint | The fingerprint is what lets the same Idempotency-Key with a different body return 409 instead of silently reusing the first order. |
| `order_items` | line items | Totals are computed server-side from these, never trusted from the client. |
| `order_events` | append-only log of every transition, offer and payment | The audit trail; also what the support tools read. |
| `offers` | one row per offer, PENDING/ACCEPTED/EXPIRED, expires_at | A partial unique index (`WHERE status = 'PENDING'`) makes "one live offer per order" a database invariant, not a convention. |
| `riders` | capacity, active_orders, status, last_ping_at | `active_orders` is the capacity counter, incremented and decremented in transactions. |
| `payments` | event id as primary key | Replay protection is the primary key, not a check. |
| `jobs` | type, payload, run_at, locked_until | The queue. `locked_until` stops two workers taking the same job. |
| `support_messages` | question, answer, the tool calls used | Every answer is reproducible. |

## The three questions the walkthrough asks

**How do you prevent double assignment?**
Three layers, in order of strength. (1) `offers_one_pending_per_order` is a partial unique index, so a second
live offer for the same order cannot be inserted; a racing dispatch gets a constraint error and backs off.
(2) Assignment runs inside one `BEGIN IMMEDIATE` transaction that re-reads the offer (`status = PENDING`,
`expires_at > now`), the order (`rider_id IS NULL`) and the rider (`active_orders < capacity`), then writes.
SQLite serialises writers, so those reads and writes cannot interleave with another accept. (3) The order
update itself is guarded: `UPDATE orders SET rider_id = ? WHERE id = ? AND rider_id IS NULL`. The race suite
fires two accepts at the same millisecond and asserts exactly one 200 and one 409.

**What happens when a rider accepts after the timeout?**
The offer's `expires_at` is checked inside the same transaction. An accept that lands late gets
`409 OFFER_NOT_PENDING` (or `OFFER_EXPIRED`), the offer is marked expired, and the order is re-dispatched to
the next rider, with the expired rider carried in the job's exclusion list so it is not offered the same order
twice in a row. `test/race.mjs` waits out a real 30-second window and asserts all three: the late accept is
refused, the late rider does not end up with the order, and the order appears on the next rider.

**How do location writes scale?**
Writes go to memory, not to disk. A ping is an O(1) delete-from-old-cell / insert-into-new-cell on a ~275 m
grid, and the rider row is flushed to SQLite at most once per second per rider. At 5-second pings and 5,000
active riders that is 1,000 pings/s in memory and at most 5,000 flushed rows/s, which is one process's budget.
Reads are an expanding-ring nearest search that stops as soon as it has enough candidates inside the radius,
then exact haversine on the shortlist. The swap to Redis GEO or PostGIS is one module: `geo.js` exports
`recordPing`, `nearestRiders`, `sweepOffline`, `getLocation` and nothing else imports the index.

## Trade-offs I made on purpose

| Decision | Cost | Why it is the right call here |
| --- | --- | --- |
| **SQLite (WAL) instead of Postgres** | One writer at a time; not multi-node | The grading is one live link with a few hundred orders. SQLite removes a hosted dependency that could take the link down, and its transaction semantics are exactly what the dispatch race needs. At 50k orders/day the write path is orders + offers + jobs, roughly 150k writes/day, well inside one node; the swap point is `db.js`. |
| **In-process queue instead of Kafka/SQS** | Needs a polling loop | A `jobs` table with `locked_until` gives at-least-once delivery and survives restarts, because the jobs are rows, not memory. The brief asks for a queue-driven worker, not a broker. |
| **In-memory geo index instead of Redis GEO** | One node only; rebuilt from SQLite on boot | Removes a network hop from the hottest write path; `seedNear` rebuilds the search area from rows on demand. |
| **SSE instead of WebSocket** | One-way only | Tracking is one-way by nature; SSE survives proxies, needs no upgrade handshake, and reconnects on its own. |
| **Payment gate on ACCEPTED** | Restaurants cannot accept before payment | The brief says the order is only accepted after payment succeeds; putting the gate on the transition keeps PLACED as the pre-payment state the state machine expects. |
| **Capacity as a counter on the rider row** | Every release path must decrement it | It makes "never more than capacity" a single-row check inside the assignment transaction. `releaseRider` runs on DELIVERED and CANCELLED. |

## What I would do next, in order

1. **Route batching** for the bonus: assign a second order to a rider whose current leg shares a corridor, using
   the same offer mechanism with a route-overlap score instead of raw distance.
2. **Surge-aware assignment**: weight the nearest-rider search by a zone multiplier so long-distance orders in
   thin zones still get picked up.
3. **Rate limiting** per token and per IP on the write endpoints.
4. **Postgres and read replicas** if the service ever leaves one city.

## Bugs found by testing, and what they cost

1. **Every authenticated route hung.** A Fastify `preHandler` written as `(req, reply) => authHook(...)` returns
   `undefined`, and Fastify waited for a callback that never came. Found on the first end-to-end run, fixed by
   making the hooks `async`. Without the smoke test this would have failed every scored area at once, on a live
   link, silently.
2. **Dispatch could not see eval-created riders.** They existed in SQLite but had never pinged, so the in-memory
   index was empty and every order looped on "no rider in radius". Fixed with `seedNear()`, which pulls fresh
   rows for the search area into the index before the nearest-rider query.
