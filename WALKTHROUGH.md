# Walkthrough — Tomato Live

This is the short version, written so you can explain the project without reading the code first.

## 1. What it does

Tomato Live is the backend behind a food-delivery order: a customer places an order, pays, the restaurant
accepts it and marks it ready, the system offers it to the nearest rider with a free slot, that rider accepts
inside 30 seconds, and the customer watches the order move on a live stream until it is delivered.

It is one Node service (Fastify) with SQLite for storage. There is no separate database server, no broker, no
cache — deliberately, because the whole thing has to survive being judged on one free link.

Live: **https://tomato-live-k2ni.onrender.com** — open `/` for the endpoint list, `/openapi.json` for the spec.

If you want to poke it in the call, the easiest path is:

```bash
curl -s https://tomato-live-k2ni.onrender.com/health
# then POST /api/eval/actors to mint test riders, restaurants and customers with tokens
```

## 2. The one decision to be proud of

**The database makes double assignment impossible, not unlikely.**

Every other part of this service could be rewritten in a weekend. This is the part that is actually hard, and
it is enforced in three places rather than one:

1. A partial unique index, `offers_one_pending_per_order`, means a second live offer for the same order
   cannot be inserted at all. A racing dispatcher does not lose a check — it gets a constraint error.
2. Assignment happens inside a single `BEGIN IMMEDIATE` transaction that re-reads the offer, the order and the
   rider before writing. SQLite allows one writer at a time, so those reads cannot interleave with a competing
   accept.
3. The final write is guarded: `UPDATE orders SET rider_id = ? WHERE id = ? AND rider_id IS NULL`. Even if
   everything above were bypassed, the row itself refuses the second assignment.

Why this matters in the answer: most systems prevent double assignment with a check in application code
("is this order still free?"), which is a race. Here the check and the write are the same atomic act.

The proof is `test/race.mjs`: two accepts fired at the same millisecond, asserting exactly one 200 and one 409.

## 3. A tour of the code, by endpoint

Each row is what the file does and the one line to say about it.

| Endpoint | Where | What to say |
| --- | --- | --- |
| `POST /api/orders` | `routes.js`, `db.js` | Idempotent by `Idempotency-Key`: same key and same body returns the original order with 200, same key with a different body returns 409. The key and a hash of the body are stored, so a retry from a flaky client cannot create a second order. |
| `POST /api/orders/:id/status` | `state.js`, `routes.js` | A small state machine: PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, with a table of which role may make which move. The payment gate lives on PLACED → ACCEPTED: a restaurant cannot accept an unpaid order. |
| `POST /api/riders/:id/location` | `geo.js` | High-frequency pings go to memory, not disk: an O(1) move between cells of a ~275 m grid, with the rider row flushed to SQLite at most once a second. Reads are an expanding-ring nearest search, then exact distance on the shortlist. |
| `GET /api/riders/:id/offers`, `POST .../accept` | `dispatch.js` | Dispatch picks the nearest rider with a free slot, opens one offer with a 30-second expiry, and on timeout re-offers the order to the next rider, carrying the expired rider in an exclusion list so the same person is not asked twice in a row. |
| `GET /api/orders/:id` | `routes.js` | Always returns `id`, `status` and `total`, which is the minimum the brief asks for. |
| `GET /api/orders/:id/track` | `tracking.js` | Server-Sent Events, not WebSocket: tracking is one-way, SSE survives proxies and reconnects on its own. Events: snapshot, status, location, eta, offer, payment. Token can be passed as `?token=` because EventSource cannot set headers. |
| `POST /api/payments/webhook` | `payments.js` | HMAC-SHA256 over `"<timestamp>.<raw body>"`, compared with a timing-safe compare. The timestamp must be inside a 300-second window, so a captured request cannot be replayed later. The event id is a primary key, so a duplicate delivery is a no-op. An amount that does not match the order is a 409. |
| `POST /api/support/ask` | `support.js` | The answer is assembled only from tool results that read the order row. Three tools: order status, rider position, delay reasons. If the order does not exist the reply says it cannot find it instead of inventing a status. Every answer returns the tool calls it used, so the answer is reproducible. |
| `POST /api/eval/actors` | `routes.js` | A test hook, on only because the brief asks for it: it mints riders, restaurants and customers with JWTs so the grading harness does not need seeded accounts. Off with one environment variable in a real deployment. |

## 4. What actually broke, and how it was fixed

Both of these were found by running the thing, not by reading it.

**Every authenticated route hung.** A Fastify `preHandler` written as `(req, reply) => authHook(...)` returns
`undefined`, and Fastify sat waiting for a callback that never came. Every request with a token just stopped.
Fixed by making the hooks `async`. The honest lesson: without a smoke test this would have failed every scored
area at once, on the live link, with no error in the log.

**Dispatch could not see the riders the test hook created.** The riders existed in SQLite but had never
pinged, so the in-memory location index was empty and every order looped on "no rider in radius". Fixed with
`seedNear()`, which pulls the rows for the search area into the index before the nearest-rider query. This is
the cost of keeping the hot path in memory, and it is now the first thing the test hook touches.

**And one that is not code:** the free host sleeps when idle. The first request after that took about 12
seconds, and during a slow boot the host answers 502 for several minutes. A five-minute pinger now keeps it
awake; the app was never the problem.

## 5. The three questions a judge is most likely to ask

**"How do you prevent double assignment?"**
Three layers, strongest last: a partial unique index that makes a second live offer impossible to insert; one
`BEGIN IMMEDIATE` transaction that re-reads the offer, order and rider before writing; and an `UPDATE ... WHERE
rider_id IS NULL` guard on the order row. The race test fires two accepts at the same millisecond and asserts
one 200 and one 409.

**"What happens if a rider accepts after the 30 seconds?"**
The expiry is checked inside the same transaction that would assign the order. A late accept gets 409, the
offer is marked expired, and the order goes to the next rider, with the late rider excluded from the immediate
re-offer. The race test waits out a real 30-second window to prove it rather than mocking the clock.

**"How does location writing scale?"**
Pings never touch the database synchronously. They move a rider between cells of an in-memory grid and the row
is flushed at most once a second per rider. At 5-second pings and 5,000 riders that is about 1,000 pings a
second in memory and at most 5,000 flushed rows a second, which one process can carry. The index lives behind
one module, `geo.js`, so swapping it for Redis GEO or PostGIS is a single-file change.

## 6. What is not done, said plainly

- **One process, one SQLite file.** It is built for a few hundred orders on one live link, not for a city. The
  swap points are `db.js` and `geo.js`, and the trade-off table in `ARCHITECTURE.md` says why each choice was
  made.
- **Payments are a mock provider.** The webhook is real HMAC verification with replay protection; the provider
  behind it is not.
- **The support agent has a deterministic fallback.** With no model key it still answers from the same three
  tool calls; the wording is templated rather than generated. Nothing about the answer is invented either way.
- **Route batching, the bonus, is not implemented.** `ARCHITECTURE.md` lists it first in "what I would do next"
  rather than pretending it exists.

## 7. Numbers you can quote

- `npm run smoke` — 19 checks across every endpoint, all passing.
- `npm run race` — 8 checks: simultaneous double accept, late accept, capacity-1 rider never holding two orders.
- `scripts/simulate.js` at 300 orders and 100 riders — 300 assigned, 0 unassigned, 0 double assignments, 0 over
  capacity, about 5 seconds.
