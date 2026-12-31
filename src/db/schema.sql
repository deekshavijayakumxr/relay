-- Relay Schema

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'delivery_status') THEN
        CREATE TYPE delivery_status AS ENUM ('queued', 'retrying', 'in_flight', 'delivered', 'needs_attention');
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS destinations (
    id SERIAL PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    slug TEXT NOT NULL DEFAULT 'storefront',
    url TEXT NOT NULL,
    signing_secret TEXT NOT NULL DEFAULT 'relay_secret_key',
    paused BOOLEAN NOT NULL DEFAULT FALSE,
    mock_mode TEXT NOT NULL DEFAULT 'healthy',
    max_concurrency INTEGER NOT NULL DEFAULT 5,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS events (
    id SERIAL PRIMARY KEY,
    source TEXT NOT NULL,
    upstream_event_id TEXT,
    raw_body TEXT NOT NULL,
    entity_key TEXT NOT NULL DEFAULT 'unscoped',
    event_type TEXT,
    headers TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (source, upstream_event_id)
);

ALTER TABLE events ADD COLUMN IF NOT EXISTS headers TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS event_type TEXT;

CREATE TABLE IF NOT EXISTS deliveries (
    id SERIAL PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES events(id),
    destination_id INTEGER NOT NULL REFERENCES destinations(id),
    entity_key TEXT NOT NULL DEFAULT 'unscoped',
    status delivery_status NOT NULL DEFAULT 'queued',
    locked_until TIMESTAMPTZ,
    attempt_token UUID,
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS delivery_attempts (
    id SERIAL PRIMARY KEY,
    delivery_id INTEGER NOT NULL REFERENCES deliveries(id),
    status delivery_status NOT NULL,
    response_code INTEGER,
    response_body TEXT,
    override_body TEXT,
    attempt_token UUID,
    duration_ms INTEGER,
    request_headers TEXT,
    response_headers TEXT,
    response_snippet TEXT,
    error_message TEXT,
    deduplicated BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Partial index for claiming available deliveries
CREATE INDEX IF NOT EXISTS idx_deliveries_claimable ON deliveries (created_at) 
WHERE status IN ('queued', 'retrying');

-- Partial index for scoped entity ordering
-- Used by WHERE NOT EXISTS check to ensure earlier events for same entity are cleared
CREATE INDEX IF NOT EXISTS idx_deliveries_ordering ON deliveries (destination_id, entity_key, created_at) 
WHERE entity_key <> 'unscoped';

-- Seed destinations
INSERT INTO destinations (name, slug, url, signing_secret, paused, mock_mode, max_concurrency) VALUES 
('storefront', 'storefront', 'http://localhost:3001/webhook', 'relay_secret_storefront', false, 'healthy', 5),
('fulfillment', 'fulfillment', 'http://localhost:3002/webhook', 'relay_secret_fulfillment', false, 'healthy', 5)
ON CONFLICT (name) DO UPDATE SET 
    slug = EXCLUDED.slug,
    signing_secret = EXCLUDED.signing_secret,
    mock_mode = EXCLUDED.mock_mode,
    max_concurrency = EXCLUDED.max_concurrency;
