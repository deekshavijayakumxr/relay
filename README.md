RELAY

LIVE DEMO : https://relay-n5j8.onrender.com/

Relay is a webhook inbox, delivery worker, and HTTP flight-recorder UI built with TypeScript, Express, and PostgreSQL for a small online store receiving webhooks from services like Stripe, Shopify, and GitHub and forwarding them to downstream apps (storefront, fulfillment, or additional registered destinations).

Live Deployment

• Live URL: Add deployed URL after deployment

Architecture Overview

• Single-process service (src/server.ts): Applies src/db/schema.sql idempotently on startup, serves the REST API and static UI from public/, runs built-in mock destination endpoints (/mock/:slug), and runs per-destination background polling loops with graceful SIGTERM/SIGINT shutdown.
• Transactional ingest (POST /in/:source): Stores the exact raw request body alongside queued delivery rows in one PostgreSQL transaction, returning 202 Accepted after commit and 200 OK on duplicate (source, upstream_event_id). Accepts arbitrary :source slugs.
• Isolated delivery loops (src/worker.ts): Polls per destination using FOR UPDATE SKIP LOCKED, enforces chronological ordering for scoped entity_key values without letting needs_attention stall newer events, recovers expired locked_until leases with attempt_token guards, retries transient failures with backoff up to 5 attempts, and signs outbound requests with HMAC-SHA256.
• Flight-recorder UI (public/): 60-minute UTC signal strip (collapsing to 30 two-minute slots under 640px), live destination status strip with [Pause]/[Resume] and + Add destination, Needs Attention queue, chronological event stream, right-side slide-over detail drawer (attempt waterfall, request/response headers, diff vs. last 200 OK, and inline edit-and-replay preserving immutable events.raw_body), and a docked bottom Test Bench bar.

Prerequisites

• Node.js 20+
• PostgreSQL 15+ (local or hosted, e.g., Neon)

Environment Variables

Copy .env.example to .env (never commit .env):

Variable	Description	Default
DATABASE_URL
	PostgreSQL connection string	Required
PORT
	HTTP port for Express and built-in mock receivers	3000
PG_POOL_MAX
	Maximum PostgreSQL pool connections	Driver default


Local Setup

bash
npm install
npm run build
DATABASE_URL="postgresql://user:password@host:5432/relay" PORT=3000 npm start
Use code with caution.
Open http://localhost:3000. Use the bottom Test Bench bar to send sample stripe, shopify, or github events, trigger a 100-event burst (Burst 100), or switch destinations between 200 OK, 500 Fail, and 4s Slow.

Running Tests

Run integration tests sequentially against PostgreSQL (test suites reset schema tables):
bash
DATABASE_URL="postgresql://user:password@host:5432/relay" npx vitest run --no-threads
Use code with caution.

Docker

bash
docker build -t relay .
docker run -p 3000:3000 -e DATABASE_URL="postgresql://user:password@host:5432/relay" -e PORT=3000 relay
Use code with caution.

Known Limitations

• Background polling loops run inside a single Node.js process; horizontal multi-instance scaling would require partitioning destination loops or tuning connection pool budgets against FOR UPDATE SKIP LOCKED contention.
• Built-in /mock/:slug receivers run inside the same process for self-contained testing and resolve against 127.0.0.1:${PORT} during outbound delivery.
• No user authentication or role-based access control is included.
