AI Workflow Notes


The prompt that shaped the product or architecture most

"Slices 1 and 2 are committed in C:\relay. Build Slice 3 now (API routes + tests/replay.test.ts): 1. GET /api/timeline?minutes=60 returning 60 one-minute UTC buckets ... 3. GET /api/events/:id returning the untouched event (raw_body, headers), per-destination deliveries, ordered delivery_attempts waterfall rows, and a line-by-line diff against the most recent delivered payload for the same (source, event_type). Use a recursive sortKeysDeep() helper (never JSON.stringify with an array replacer) ... 4. POST /api/deliveries/:id/replay accepting optional { override_body?: string, force?: boolean }. Never mutate events.raw_body; store override_body on the replay/attempt..."
This turned Relay from a basic retry queue into an actual outage-recovery tool. Keeping events.raw_body immutable while writing edited replays to delivery_attempts.override_body (with a normalized diff vs. the last 200 OK and a degraded-destination warning) gave Riya a safe way to fix and replay broken deliveries without destroying the audit record.

A time the AI was wrong, how you noticed and what you did

"Two issues caught from inspecting the live UI at http://localhost:3000: 1. Bug: Both storefront and fulfillment are set to healthy, yet simulated events show retrying (r4)."
Opening the live page showed both destinations green while simulated Stripe events stayed stuck in retrying (r4), and the AI's first guess was relative URL resolution. Querying destinations in Neon directly showed an earlier Vitest run had overwritten url with http://localhost:3004/mock/..., so I patched src/worker.ts to resolve any /mock/ path against http://127.0.0.1:${process.env.PORT || 3000} and reset both rows to /mock/storefront and /mock/fulfillment.

A prompt that failed, and how you rewrote it

"next up is the background delivery worker and built-in mock receivers (/mock/storefront and /mock/fulfillment) with healthy, failing (500), and slow (4s) modes..."
Sending the whole delivery worker, HMAC signing helper, mock receivers, and integration tests in one turn caused Gemini CLI on the free tier to fail mid-request. I split it into two smaller turns—first Part 3A (signPayload plus POST /mock/:slug deduplicating X-Relay-Delivery-Id), then Part 3B (the per-destination polling loops, locked_until + attempt_token guards, and tests/worker.test.ts).

A decision you made against the AI’s suggestion

"ok done now lets js push it to vercel so we can wrap it up"
Initially I wanted to deploy to Vercel to wrap up fast, while the AI pushed back and recommended Render's Docker Web Service because serverless functions freeze background polling loops once an HTTP response finishes. Later on the UI, I also pushed back on the AI's first #F4F1EA draft (which still wrapped sections in four identical bordered boxes and left Event Detail and Test Bench dumped inline at the bottom), forcing a rewrite into full-bleed 1px rules, a right-side slide-over drawer, and one docked bottom Test Bench bar.

Any rules files, skills or agent setup you used, and why

"smol doubt we put gemini.md but wehave claude.md in the files how does it work"
I started with CLAUDE.md holding the non-negotiable design and backend rules (warm newsprint palette, IBM Plex Sans + IBM Plex Mono, zero KPI cards, raw-body fidelity, and isolated per-destination loops) and mirrored the exact same file into GEMINI.md so Gemini CLI reloaded those constraints automatically on every fresh session after /clear.

Tools, models & Paxel note

• Tools & models used: Gemini CLI (gemini-3-flash-preview, gemini-3.5-flash-lite, and gemma-4-31b-it), Node.js / TypeScript, Vitest (npx vitest run --no-threads), Neon PostgreSQL, and Render (Docker). Raw scrubbed session logs are in ai/sessions/.
• Paxel report: Skipped running Paxel (paxel-report.pdf), so there is no Paxel finding to disagree with. Paxel's upload script requires a running Docker daemon (>= 20.10) pulling ghcr.io/yc-software/paxel-client:latest onto tight local disk space on C: and sends transcript excerpts and tool-call snippets through YC's LLM proxy where requests and responses are logged to Postgres; all three raw Gemini CLI sessions are committed directly in ai/sessions/ instead.