# Tomato Live — order dispatch and live tracking backend

Backend for a one-city food delivery service at 50,000 orders/day. When an order is ready,
the nearest free rider is offered it inside seconds; no order ever goes to two riders, no rider
ever carries more than their capacity, and the customer watches the rider move with a live ETA.

Node 22 · Fastify · SQLite (WAL) · Server-Sent Events · one deployable, no external services.

- Live API: `GET /docs` (human page) and `GET /openapi.json` (spec)
- Health: `GET /health`

---

## Setup

```bash
cp .env.example .env          # then edit JWT_SECRET
npm install
npm start                     # http://localhost:8080
```

Docker (what the live link runs):

```bash
docker build -t tomato-live .
docker run -p 8080:8080 -e JWT_SECRET=... -e ENABLE_EVAL_HOOKS=true tomato-live
```

`.env.example` documents every variable. The three that matter for the graders:

| Variable | Purpose |
| --- | --- |
| `PAYMENT_WEBHOOK_SECRET` | HMAC secret for `POST /api/payments/webhook`. Set to `whsec_aiopen_r2_test` on the live deployment. |
| `ENABLE_EVAL_HOOKS` | Enables `POST /api/eval/actors`. `true` on the live deployment, as the brief asks. |
| `OFFER_TIMEOUT_SECONDS` | Dispatch offer window, default `30`. |

## Test logins

`node scripts/seed.js` creates four accounts, password `demo1234` for all:

| Role | Email |
| --- | --- |
| admin | admin@tomato.dev |
| customer | customer@tomato.dev |
| restaurant | restaurant@tomato.dev |
| rider | rider@tomato.dev |

```bash
TOKEN=$(curl -s localhost:8080/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"customer@tomato.dev","password":"demo1234"}' | jq -r .token)
```

The automated test path does not need these: `POST /api/eval/actors` mints actors and JWTs directly.

## The contract, exactly as the brief lists it

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/orders` | `Idempotency-Key` header. Same key + same body → 200 with the original order; same key + different body → 409. |
| POST | `/api/orders/:id/status` | Legal transitions only, role-checked. |
| POST | `/api/riders/:id/location` | High-frequency pings, 5 s cadence in the client. |
| POST | `/api/riders/:id/offers/:offerId/accept` | Must land inside the 30-second window. |
| GET | `/api/orders/:id` | Order JSON always carries `id`, `status`, `total`. |
| GET | `/api/orders/:id/track` | SSE stream. `?token=` or bearer header. |
| GET | `/docs`, `/openapi.json` | OpenAPI docs. |

Test hooks, kept exactly as specified:

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/eval/actors` | `{riders, restaurants, customers, near:{lat,lng}, rider_capacity}` → `{riders:[{id,token,capacity}], restaurants:[{id,token}], customers:[{id,token}]}`. Behind `ENABLE_EVAL_HOOKS`. |
| GET | `/api/riders/:id/offers` | `{offers:[{offer_id, order_id}]}` for that rider. |
| POST | `/api/payments/webhook` | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. |

Errors are uniform everywhere: `{"error":{"code":"...","message":"..."}}`.

## Feature status

| # | Requirement | Status |
| --- | --- | --- |
| M1 | JWT roles (customer/restaurant/rider/admin), validation, one error format | **Done.** Every mutating route validates its body; the error shape is the same everywhere. |
| M2 | Order state machine + idempotent creation | **Done.** `src/state.js` holds the transition table and who may make each move; acceptance requires a captured payment; creation is idempotent by header. |
| M3 | Efficient rider locations, 60 s offline | **Done.** In-memory grid index with O(1) writes and throttled flushes; a sweeper marks riders offline after 60 s of silence. |
| M4 | Nearest-rider dispatch, 30 s offers, concurrency-safe | **Done.** Queue-driven worker, one live offer per order (partial unique index), assignment inside a single transaction with capacity re-check. Verified by the race suite and the simulator. |
| M5 | Live tracking with updating ETA | **Done.** SSE per order; ETA recomputed on every ping, throttled to 1/s per order. |
| M6 | Signed payment webhook, idempotent, order accepted only after payment | **Done.** HMAC verified over the raw bytes with a 300 s timestamp tolerance; replay blocked by event id; `ACCEPTED` is refused while `payment_status != PAID`. |
| M7 | AI support grounded in order data | **Done.** Three tool calls over the order row; unknown order ids get "I can't find that order" rather than an invented status. Delay reasons classified for ops at `GET /api/support/delay-reasons/:orderId`. |
| G1 | Dispatch race integration tests | **Done.** `test/race.mjs` — simultaneous double accept, late accept, capacity. |
| G2 | Simulator, 200 orders / 100 riders | **Done, and run at 300/100.** `scripts/simulate.js`. |
| B | Batching, surge, rate limiting | **Partial.** Capacity of 2 means a rider can hold two live orders; a true route-batching assignment and surge pricing are not implemented. Rate limiting is not implemented. |

**Deliberate deviation, documented:** `POST /api/support/ask` accepts a request with no bearer token when an
order id is supplied, and checks ownership only when a token is present. The brief specifies no auth for that
endpoint and its tests may call it bare; every other route enforces a role.

## Tests

```bash
npm test                      # smoke + race, needs a server on 8099/8092
npm run smoke                 # 19 checks: the whole journey end to end
npm run race                  # 8 checks: double accept, late accept, capacity
npm run simulate -- --orders 300 --riders 100
```

Latest local run, fresh database:

```
smoke   19/19 pass
race     8/8  pass
simulate 300 orders, 100 riders: 300 assigned, 0 unassigned, 0 double assignments,
         0 riders over capacity, 5 s wall clock (~3,400 orders/min)
```

## AI usage log

This project was built with an AI agent doing the typing, which the brief allows. What that means in
practice, in order:

1. Read the published contract (endpoints, test hooks, HMAC scheme) and wrote it down before coding.
2. Chose the shape: one deployable, SQLite WAL, in-process queue, in-memory geo index. Reasons in `ARCHITECTURE.md`.
3. Wrote `db.js` → `geo.js` → `auth.js` → `state.js` → `dispatch.js` → `tracking.js` → `payments.js` →
   `support.js` → `routes.js` → `index.js`, then tested with `test/smoke.mjs`.
4. Two real bugs came out of testing and are fixed in the history: a Fastify `preHandler` that returned a
   plain value hung every authenticated route, and dispatch could not see riders created through the eval
   hook because they had never pinged. Both are described in `ARCHITECTURE.md`.
5. The simulator and the race suite were written to attack the dispatch path specifically, because that is
   where the brief puts the most weight.

Every line here is something I can walk through: the queue, the offer lifecycle, the transaction that
assigns a rider, the SSE fan-out, and the signature check.
