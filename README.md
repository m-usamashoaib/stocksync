# StockSync · real-time inventory sync between Shopify and Etsy

When a product sells on one marketplace, StockSync updates its stock everywhere else within a second, so you never sell something you no longer have. It's built to stay correct under the messy conditions real integrations face: simultaneous sales, duplicate webhooks, rate limits, flaky APIs and missed events.

**🔗 Live demo:** [stocksync-1i1y.onrender.com](https://stocksync-1i1y.onrender.com) (free hosting: the first visit after a quiet spell takes about a minute to wake up) · **👤 Author:** [Muhammad Usama Shoaib](https://m-usamashoaib.github.io)

![CI](https://github.com/m-usamashoaib/stocksync/actions/workflows/ci.yml/badge.svg) ![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6) ![BullMQ](https://img.shields.io/badge/queue-BullMQ-d92b2b) ![License](https://img.shields.io/badge/license-MIT-blue)

> The live demo runs both stores as **simulators**, so you can click "Sell 1" and turn on **chaos mode** (random 429s and 503s) to watch retries, backoff and conflict handling live, without touching a real store.

## Features

- **Two-way sync:** a sale on Shopify or Etsy updates the other channel, through one canonical stock per SKU
- **Correct under concurrency:** sales are applied as atomic deltas, and channel writes use **compare-and-swap**, so simultaneous sales are never lost or double-counted
- **Echo-proof:** our own writes come back as webhooks; they show up as a zero change and are ignored (no infinite loops)
- **Resilient queue:** BullMQ jobs with exponential-backoff retries; HTTP 429s reschedule the job **without** using up a retry
- **Rate limiting:** a token bucket per API, plus Shopify's cost-based GraphQL throttle and Etsy's 10 requests per second
- **Self-healing:** a periodic **reconcile** polls every channel and repairs drift from webhooks that never arrived
- **Secure webhooks:** Shopify HMAC-SHA256 signatures verified with a timing-safe compare; duplicate deliveries ignored via `X-Shopify-Webhook-Id`
- **Live dashboard:** React with Server-Sent Events showing stock per channel, sync status and a live activity log
- **Tested:** Vitest suite covering concurrency, conflicts, chaos and drift against a real (in-memory) MongoDB

## Architecture

```
   Shopify ──webhook (HMAC-verified)──┐                 ┌──► Shopify Admin GraphQL
   Etsy    ──sale / poll──────────────┤                 │    inventorySetQuantities (CAS + idempotency key)
                                      ▼                 │
                          ┌────────────────────┐   push │
                          │  "channel-change"  │  jobs  │
                          │  delta = new − known├───────►├──► Etsy Open API v3
                          │  stock += delta     │ BullMQ │    read → check → write
                          │  (atomic, CAS)      │        │
                          └─────────┬──────────┘        │
                                    ▼                   │
                         MongoDB: Product { sku, stock, listings[channel, ref, knownQty, status] }
                                    │
                                    ▼  Server-Sent Events
                              React dashboard
```

### How a sale flows through

1. **Detect.** Shopify sends `inventory_levels/update` (signature verified, duplicate deliveries dropped). Etsy changes come from its simulator or the reconcile poll.
2. **Apply.** `delta = reportedQty − knownQty` for that channel is added to the product's canonical `stock` in **one atomic MongoDB update**, guarded by `knownQty` (compare-and-swap), so two events for the same listing can't both apply.
3. **Fan out.** A `push` job is queued for every other channel. The job id is `push-<channel>-<sku>`, so a burst of sales collapses into one job.
4. **Push.** The adapter writes `max(0, stock)` with compare-and-swap. If a sale slipped in since we last looked (`CHANGE_FROM_QUANTITY_STALE` on Shopify), that sale is applied first and the push retries. After writing, the job re-reads the stock and loops until the channel matches.
5. **Echo.** Shopify then sends a webhook for our own write. It reports exactly what we wrote, `delta` is 0, and it's ignored.

### Design decisions

| Decision | Why |
|---|---|
| Canonical stock + per-channel `knownQty` | Turns every channel event into a delta, which makes concurrency, echoes and drift all the same problem |
| Compare-and-swap writes | Last-write-wins sync silently erases sales that happen mid-sync |
| Adapters behind one interface | Real Shopify, real Etsy and simulators are interchangeable; the engine and tests don't care |
| Reconcile poll alongside webhooks | Webhooks are best-effort (Shopify drops a subscription after repeated failures) |
| Negative stock recorded, never listed | An oversell is real and should be visible, but a channel must never show −2 |
| In-memory queue fallback | `npm run dev` works without Redis; production uses BullMQ |

## Tech stack

**Backend:** Node.js · Express 5 · TypeScript · MongoDB/Mongoose · BullMQ + Redis · Zod
**Frontend:** React 19 · Vite · Tailwind CSS v4 · Server-Sent Events
**Integrations:** Shopify Admin GraphQL API (2026-10) · Etsy Open API v3
**Quality:** Vitest · GitHub Actions CI

## Run locally

```bash
git clone https://github.com/m-usamashoaib/stocksync.git
cd stocksync
npm install
npm run dev        # http://localhost:4000
```

With no configuration it uses an in-memory MongoDB, an in-process queue and two simulated stores seeded with sample products. (The first run downloads a MongoDB binary.)

```bash
npm test           # sync engine test suite
npm run build      # production build: dist/server.js + dist/public
```

## Connect a real Shopify store

Shopify custom apps are created in the **Dev Dashboard** (since 2026 there's no admin token to copy). StockSync exchanges the app's client ID and secret for a 24-hour token and renews it automatically.

1. In the [Shopify Dev Dashboard](https://dev.shopify.com/dashboard), create a **development store** and an **app** in the same organization.
2. Give the app the scopes `read_products`, `read_inventory` and `write_inventory`, release a version, and **install it on the store**.
3. Set `SHOPIFY_STORE_DOMAIN` (e.g. `my-store.myshopify.com`), `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`.
4. Give your products **SKUs** with **inventory tracking** on. Only those are synced.
5. In production, set `PUBLIC_URL`. StockSync registers the `INVENTORY_LEVELS_UPDATE` webhook at `<PUBLIC_URL>/webhooks/shopify` on startup.

Run `npm run check` to test the Shopify and Redis connections (read-only). It lists the variants that will sync.

## Connect Etsy (optional)

Set `ETSY_API_KEY`, `ETSY_SHARED_SECRET`, `ETSY_REFRESH_TOKEN` and `ETSY_SHOP_ID` from an approved [Etsy developer app](https://www.etsy.com/developers). Etsy rotates refresh tokens, so the latest one is saved to the database. Etsy has no webhooks for inventory, so its changes are picked up by the reconcile poll. _The Etsy adapter hasn't been run against a live shop yet._

## Deploy (Render + Upstash)

1. Create a free [Upstash](https://upstash.com) Redis database and copy its `rediss://` URL.
2. On [Render](https://render.com), create a **Blueprint** from this repo (it reads `render.yaml`) and fill in `MONGODB_URI`, `REDIS_URL` and `PUBLIC_URL`.
3. Optional: set `ADMIN_TOKEN` to make the public dashboard read-only.

The web service runs the API, the dashboard and the queue worker in one process. To scale, run more instances: jobs are shared through Redis. (Live dashboard events are per instance; a Redis pub/sub bridge would share them.)

## License

MIT
