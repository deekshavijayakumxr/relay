# Relay — Engineering & Design Constraints

## Architecture & Data Integrity
- Single runtime dependency for persistence and queuing: PostgreSQL (`pg`). No Redis or external brokers.
- Store exact incoming request payloads as `raw_body TEXT` byte-for-byte via `express.raw()`. Never re-serialize `req.body` before storage or HMAC signing.
- `events.raw_body` is immutable. Modified replays store the edited body on `delivery_attempts.override_body` and sign `${timestamp}.${override_body}` with `X-Relay-Modified: true`.
- Duplicate upstream webhook deliveries matching `UNIQUE (source, upstream_event_id)` (`23505`) return `200 OK` with `{ "status": "duplicate", "event_id": existing.id }` and insert zero new delivery rows.
- Run one async worker loop per destination capped by `destinations.max_concurrency`. Never use `ROW_NUMBER()` window functions inside `FOR UPDATE SKIP LOCKED`.
- Preserve chronological order per scoped `entity_key` (`<> 'unscoped'`) with a `WHERE NOT EXISTS` check on earlier deliveries in `('queued', 'retrying', 'in_flight')`. Leave `needs_attention` out of blocking statuses so one dead-lettered event never deadlocks later ones.
- Outbound HTTP timeout is `10_000 ms`; `locked_until` lease is `now() + interval '30 seconds'` paired with a per-claim UUID `attempt_token` checked on every status update.

## UI & Visual Direction
- Warm newsprint/stone HTTP flight recorder served from `public/` (plain HTML, CSS, JS—no component library or build framework).
- Palette: canvas `#F4F1EA`, surface `#FAF8F3`, hairline borders `rgba(28, 27, 24, 0.16)`, primary ink `#161513`, muted ink `#5C5850`, delivered `#1E5E3A`, retrying/slow `#9A5B13`, needs_attention/5xx `#A62626`. Always pair status colors with plain text labels.
- Typography: `IBM Plex Sans` for labels/headings and `IBM Plex Mono` (`font-variant-numeric: tabular-nums`) for timestamps, IDs, latencies, headers, and diffs.
- `0–2px` border radius, zero drop shadows, zero purple gradients, zero emojis as icons, and zero KPI stat cards.
- Scrubber responsiveness: 60 one-minute bars on desktop (`>= 640px`), collapsing to 30 two-minute tap bars plus `From` / `To` inputs on mobile (`< 640px`).

## Testing & Verification
- No mocked database layers. Run Vitest integration tests against a real PostgreSQL instance.
- Every slice must assert persisted rows, status transitions, and timestamps directly in Postgres (including 100-event burst ingest under 10s, expired `locked_until` lease reclaim, slow-app isolation, and nested-key JSON diffing).
