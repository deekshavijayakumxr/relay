import express from 'express';
import path from 'path';
import pool from './db/pool';
import { extractWebhookInfo, extractEventType } from './api/extractor';
import mockRouter from './api/mock';

const app = express();

// Serve static files from public directory
app.use(express.static(path.join(__dirname, '../public')));

// Capture raw body for inbound webhooks
app.use('/in', express.raw({ type: '*/*', limit: '5mb' }));

// Parse JSON for API routes
app.use('/api', express.json());

// Parse JSON for mock routes
app.use('/mock', express.json(), mockRouter);

export function sortKeysDeep(val: any): any {
    if (val === null || typeof val !== 'object') {
        return val;
    }
    if (Array.isArray(val)) {
        return val.map(sortKeysDeep);
    }
    const keys = Object.keys(val).sort();
    const sorted: Record<string, any> = {};
    for (const k of keys) {
        sorted[k] = sortKeysDeep(val[k]);
    }
    return sorted;
}

export function stripVolatileKeys(val: any): any {
    if (val === null || typeof val !== 'object') {
        return val;
    }
    if (Array.isArray(val)) {
        return val.map(stripVolatileKeys);
    }
    const volatile = new Set(['id', 'created', 'timestamp', 'request_id']);
    const stripped: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
        if (!volatile.has(k)) {
            stripped[k] = stripVolatileKeys(v);
        }
    }
    return stripped;
}

export function computeLineDiff(oldText: string, newText: string): Array<{ type: 'equal' | 'delete' | 'insert'; line: string }> {
    const oldLines = oldText.split(/\r?\n/);
    const newLines = newText.split(/\r?\n/);
    const matrix: number[][] = Array(oldLines.length + 1).fill(0).map(() => Array(newLines.length + 1).fill(0));
    for (let i = 1; i <= oldLines.length; i++) {
        for (let j = 1; j <= newLines.length; j++) {
            if (oldLines[i - 1] === newLines[j - 1]) {
                matrix[i][j] = matrix[i - 1][j - 1] + 1;
            } else {
                matrix[i][j] = Math.max(matrix[i - 1][j], matrix[i][j - 1]);
            }
        }
    }

    const diff: Array<{ type: 'equal' | 'delete' | 'insert'; line: string }> = [];
    let i = oldLines.length;
    let j = newLines.length;
    while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
            diff.unshift({ type: 'equal', line: oldLines[i - 1] });
            i--;
            j--;
        } else if (j > 0 && (i === 0 || matrix[i][j - 1] >= matrix[i - 1][j])) {
            diff.unshift({ type: 'insert', line: newLines[j - 1] });
            j--;
        } else if (i > 0 && (j === 0 || matrix[i][j - 1] < matrix[i - 1][j])) {
            diff.unshift({ type: 'delete', line: oldLines[i - 1] });
            i--;
        }
    }
    return diff;
}

// 1. GET /api/timeline
app.get('/api/timeline', async (req, res) => {
    const minutes = Math.max(1, Math.min(1440, parseInt(req.query.minutes as string) || 60));
    const client = await pool.connect();
    try {
        const query = `
            WITH time_buckets AS (
                SELECT 
                    to_char(b - interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_time,
                    to_char(b, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as end_time,
                    b - interval '1 minute' as s,
                    b as e
                FROM generate_series(
                    date_trunc('minute', NOW() - ($1::int - 1) * interval '1 minute'),
                    date_trunc('minute', NOW()),
                    interval '1 minute'
                ) b
            )
            SELECT 
                tb.start_time as start,
                tb.end_time as "end",
                COUNT(d.id)::int as total,
                COUNT(d.id) FILTER (WHERE d.status = 'delivered')::int as delivered,
                COUNT(d.id) FILTER (WHERE d.status = 'retrying')::int as retrying,
                COUNT(d.id) FILTER (WHERE d.status = 'needs_attention')::int as needs_attention,
                COUNT(d.id) FILTER (WHERE d.status = 'queued')::int as queued,
                COUNT(d.id) FILTER (WHERE d.status = 'in_flight')::int as in_flight
            FROM time_buckets tb
            LEFT JOIN deliveries d ON d.created_at >= tb.s AND d.created_at < tb.e
            GROUP BY tb.s, tb.e, tb.start_time, tb.end_time
            ORDER BY tb.s ASC;
        `;
        const result = await client.query(query, [minutes]);
        const buckets = result.rows.map(row => {
            let worst_status = 'healthy';
            if (row.needs_attention > 0) worst_status = 'needs_attention';
            else if (row.retrying > 0) worst_status = 'retrying';
            else if (row.in_flight > 0) worst_status = 'in_flight';
            else if (row.queued > 0) worst_status = 'queued';
            else if (row.delivered > 0) worst_status = 'delivered';

            return {
                start: row.start,
                end: row.end,
                total: row.total,
                delivered: row.delivered,
                retrying: row.retrying,
                needs_attention: row.needs_attention,
                worst_status
            };
        });
        res.json(buckets);
    } catch (e) {
        console.error('Error fetching timeline:', e);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
});

// 2. GET /api/overview
app.get('/api/overview', async (req, res) => {
    const { from, to, status, destination, source } = req.query;
    const client = await pool.connect();
    try {
        const destRes = await client.query(`
            SELECT id, name, slug, url, paused, mock_mode, max_concurrency, created_at
            FROM destinations
            ORDER BY id ASC
        `);
        const destinations = destRes.rows;

        const needsAttRes = await client.query(`
            SELECT d.entity_key, COUNT(*)::int as count
            FROM deliveries d
            WHERE d.status = 'needs_attention' AND d.entity_key <> 'unscoped'
            GROUP BY d.entity_key
            ORDER BY count DESC
        `);

        const affectedCountRes = await client.query(`
            SELECT COUNT(DISTINCT entity_key)::int as count
            FROM deliveries
            WHERE status = 'needs_attention' AND entity_key <> 'unscoped'
        `);
        const affected_entities_count = affectedCountRes.rows[0].count;

        let eventQuery = `
            SELECT e.id, e.source, e.upstream_event_id, e.entity_key, e.event_type, e.created_at,
                   json_agg(json_build_object(
                       'delivery_id', d.id,
                       'destination_id', d.destination_id,
                       'status', d.status,
                       'retry_count', d.retry_count
                   )) as deliveries
            FROM events e
            JOIN deliveries d ON e.id = d.event_id
            JOIN destinations dest ON d.destination_id = dest.id
            WHERE 1=1
        `;
        const params: any[] = [];
        let paramIdx = 1;

        if (from) {
            eventQuery += ` AND e.created_at >= $${paramIdx++}`;
            params.push(from);
        }
        if (to) {
            eventQuery += ` AND e.created_at <= $${paramIdx++}`;
            params.push(to);
        }
        if (status) {
            eventQuery += ` AND d.status = $${paramIdx++}`;
            params.push(status);
        }
        if (destination) {
            eventQuery += ` AND (dest.slug = $${paramIdx} OR dest.name = $${paramIdx})`;
            params.push(destination);
            paramIdx++;
        }
        if (source) {
            eventQuery += ` AND e.source = $${paramIdx++}`;
            params.push(source);
        }

        eventQuery += ` GROUP BY e.id ORDER BY e.created_at DESC LIMIT 50`;
        const eventsRes = await client.query(eventQuery, params);

        res.json({
            destinations,
            needs_attention: {
                grouped_by_entity: needsAttRes.rows,
                affected_entities_count
            },
            recent_events: eventsRes.rows
        });
    } catch (e) {
        console.error('Error fetching overview:', e);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
});

// 3. GET /api/events/:id
app.get('/api/events/:id', async (req, res) => {
    const eventId = parseInt(req.params.id);
    const client = await pool.connect();
    try {
        const eventRes = await client.query('SELECT * FROM events WHERE id = $1', [eventId]);
        if (eventRes.rows.length === 0) {
            return res.status(404).json({ error: 'Event not found' });
        }
        const event = eventRes.rows[0];
        let parsedHeaders = {};
        try {
            parsedHeaders = event.headers ? JSON.parse(event.headers) : {};
        } catch (e) {}

        const eventFormatted = {
            ...event,
            headers: parsedHeaders
        };

        const deliveriesRes = await client.query(`
            SELECT d.*, dest.name as destination_name, dest.slug as destination_slug, dest.url as destination_url
            FROM deliveries d
            JOIN destinations dest ON d.destination_id = dest.id
            WHERE d.event_id = $1
        `, [eventId]);

        const attemptsRes = await client.query(`
            SELECT da.*, d.destination_id, dest.name as destination_name, dest.slug as destination_slug
            FROM delivery_attempts da
            JOIN deliveries d ON da.delivery_id = d.id
            JOIN destinations dest ON d.destination_id = dest.id
            WHERE d.event_id = $1
            ORDER BY da.created_at ASC
        `, [eventId]);

        let diff: any = null;
        if (event.event_type) {
            const prevDeliveredRes = await client.query(`
                SELECT e.raw_body, da.override_body
                FROM events e
                JOIN deliveries d ON e.id = d.event_id
                LEFT JOIN LATERAL (
                    SELECT override_body FROM delivery_attempts 
                    WHERE delivery_id = d.id AND override_body IS NOT NULL 
                    ORDER BY id DESC LIMIT 1
                ) da ON true
                WHERE e.source = $1 
                  AND e.event_type = $2 
                  AND e.id <> $3
                  AND d.status = 'delivered'
                ORDER BY e.created_at DESC
                LIMIT 1
            `, [event.source, event.event_type, eventId]);

            if (prevDeliveredRes.rows.length > 0) {
                const prevRow = prevDeliveredRes.rows[0];
                const prevBody = prevRow.override_body !== null && prevRow.override_body !== undefined ? prevRow.override_body : prevRow.raw_body;

                const currOverrideRes = await client.query(`
                    SELECT da.override_body FROM delivery_attempts da
                    JOIN deliveries d ON da.delivery_id = d.id
                    WHERE d.event_id = $1 AND da.override_body IS NOT NULL
                    ORDER BY da.id DESC LIMIT 1
                `, [eventId]);
                const currBody = currOverrideRes.rows.length > 0 && currOverrideRes.rows[0].override_body ? currOverrideRes.rows[0].override_body : event.raw_body;

                try {
                    const prevParsed = JSON.parse(prevBody);
                    const currParsed = JSON.parse(currBody);

                    const prevSorted = stripVolatileKeys(sortKeysDeep(prevParsed));
                    const currSorted = stripVolatileKeys(sortKeysDeep(currParsed));

                    const prevText = JSON.stringify(prevSorted, null, 2);
                    const currText = JSON.stringify(currSorted, null, 2);

                    diff = computeLineDiff(prevText, currText);
                } catch (e) {
                    diff = computeLineDiff(prevBody, currBody);
                }
            }
        }

        res.json({
            event: eventFormatted,
            deliveries: deliveriesRes.rows,
            delivery_attempts: attemptsRes.rows,
            diff
        });
    } catch (e) {
        console.error('Error fetching event details:', e);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
});

// 4. POST /api/deliveries/:id/replay
app.post('/api/deliveries/:id/replay', async (req, res) => {
    const deliveryId = parseInt(req.params.id);
    const { override_body, force } = req.body || {};

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const deliveryRes = await client.query(`
            SELECT d.*, e.raw_body, e.source
            FROM deliveries d
            JOIN events e ON d.event_id = e.id
            WHERE d.id = $1
        `, [deliveryId]);

        if (deliveryRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Delivery not found' });
        }

        const delivery = deliveryRes.rows[0];

        let isJson = false;
        try {
            JSON.parse(delivery.raw_body);
            isJson = true;
        } catch (e) {}

        if (override_body !== undefined && override_body !== null) {
            if (isJson) {
                try {
                    JSON.parse(override_body);
                } catch (e) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({ error: 'override_body must be valid JSON matching original event format' });
                }
            }
        }

        if (!force) {
            const attemptsRes = await client.query(`
                SELECT da.status, da.response_code
                FROM delivery_attempts da
                JOIN deliveries d ON da.delivery_id = d.id
                WHERE d.destination_id = $1
                ORDER BY da.id DESC
                LIMIT 3
            `, [delivery.destination_id]);

            const attempts = attemptsRes.rows;
            if (attempts.length >= 3 && attempts.every(a => a.status === 'needs_attention' || a.status === 'retrying' || (a.response_code && a.response_code >= 400))) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    warning: 'destination_degraded',
                    message: 'Target destination has failed its last 3+ attempts',
                    recent_failures: attempts.length
                });
            }
        }

        await client.query(`
            UPDATE deliveries
            SET status = 'queued',
                retry_count = 0,
                locked_until = NULL,
                attempt_token = NULL,
                updated_at = NOW()
            WHERE id = $1
        `, [deliveryId]);

        if (override_body !== undefined && override_body !== null) {
            await client.query(`
                INSERT INTO delivery_attempts (delivery_id, status, override_body, deduplicated)
                VALUES ($1, 'queued', $2, false)
            `, [deliveryId, override_body]);
        }

        await client.query('COMMIT');
        res.status(200).json({ success: true, delivery_id: deliveryId });
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('Error replaying delivery:', e);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
});

// 5. POST /api/replay-window
app.post('/api/replay-window', async (req, res) => {
    const { from, to, destination_id, force } = req.body || {};
    if (!from || !to) {
        return res.status(400).json({ error: 'from and to parameters are required' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        let query = `
            SELECT id, destination_id FROM deliveries
            WHERE status = 'needs_attention'
              AND created_at >= $1 AND created_at <= $2
        `;
        const params: any[] = [from, to];

        if (destination_id) {
            query += ` AND destination_id = $3`;
            params.push(destination_id);
        }
        query += ` ORDER BY created_at ASC`;

        const candRes = await client.query(query, params);
        const deliveriesToReplay = candRes.rows;

        if (!force && deliveriesToReplay.length > 0) {
            const destIds = Array.from(new Set(deliveriesToReplay.map(d => d.destination_id)));
            for (const destId of destIds) {
                const attemptsRes = await client.query(`
                    SELECT da.status, da.response_code
                    FROM delivery_attempts da
                    JOIN deliveries d ON da.delivery_id = d.id
                    WHERE d.destination_id = $1
                    ORDER BY da.id DESC
                    LIMIT 3
                `, [destId]);
                const attempts = attemptsRes.rows;
                if (attempts.length >= 3 && attempts.every(a => a.status === 'needs_attention' || a.status === 'retrying' || (a.response_code && a.response_code >= 400))) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({
                        warning: 'destination_degraded',
                        message: `Destination ${destId} has failed its last 3+ attempts`,
                        destination_id: destId
                    });
                }
            }
        }

        let reprocessed_count = 0;
        if (deliveriesToReplay.length > 0) {
            const ids = deliveriesToReplay.map(d => d.id);
            await client.query(`
                UPDATE deliveries
                SET status = 'queued',
                    retry_count = 0,
                    locked_until = NULL,
                    attempt_token = NULL,
                    updated_at = NOW()
                WHERE id = ANY($1::int[])
            `, [ids]);
            reprocessed_count = ids.length;
        }

        await client.query('COMMIT');
        res.status(200).json({ success: true, reprocessed_count });
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('Error replaying window:', e);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
});

// 6. POST /api/sim/send and PATCH /api/destinations/:slug
app.post('/api/sim/send', async (req, res) => {
    const { source, count = 1 } = req.body || {};
    if (!['stripe', 'shopify', 'github'].includes(source)) {
        return res.status(400).json({ error: 'Invalid source. Must be stripe, shopify, or github' });
    }
    const numEvents = Math.max(1, Math.min(100, parseInt(count) || 1));

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        for (let i = 0; i < numEvents; i++) {
            const randId = Math.random().toString(36).substring(7);
            let rawBody = '';
            let entityKey = 'unscoped';
            let upstreamEventId = `sim_evt_${Date.now()}_${randId}`;
            let eventType = 'test.event';

            if (source === 'stripe') {
                eventType = 'payment_intent.succeeded';
                entityKey = `pi_${randId}`;
                rawBody = JSON.stringify({ id: upstreamEventId, type: eventType, data: { object: { id: entityKey, amount: 1000 } } });
            } else if (source === 'shopify') {
                eventType = 'orders/create';
                entityKey = `shopify_${randId}`;
                rawBody = JSON.stringify({ id: randId, topic: eventType, name: `#${randId}` });
            } else if (source === 'github') {
                eventType = 'push';
                entityKey = `owner/repo_${randId}`;
                rawBody = JSON.stringify({ action: 'created', repository: { full_name: entityKey }, delivery: upstreamEventId });
            }

            const headers = JSON.stringify({
                'content-type': 'application/json',
                ...(source === 'shopify' ? { 'x-shopify-event-id': upstreamEventId, 'x-shopify-topic': eventType } : {}),
                ...(source === 'github' ? { 'x-github-delivery': upstreamEventId, 'x-github-event': eventType } : {})
            });

            const evRes = await client.query(
                'INSERT INTO events (source, upstream_event_id, raw_body, entity_key, event_type, headers) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
                [source, upstreamEventId, rawBody, entityKey, eventType, headers]
            );
            const eventId = evRes.rows[0].id;

            await client.query(
                `INSERT INTO deliveries (event_id, destination_id, entity_key)
                 SELECT $1, id, $2 FROM destinations`,
                [eventId, entityKey]
            );
        }

        await client.query('COMMIT');
        res.status(202).json({ success: true, count: numEvents, source });
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('Error in sim send:', e);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
});

app.patch('/api/destinations/:slug', async (req, res) => {
    const { slug } = req.params;
    const { mock_mode, paused } = req.body || {};

    const client = await pool.connect();
    try {
        const fields: string[] = [];
        const values: any[] = [];
        let idx = 1;

        if (mock_mode !== undefined) {
            fields.push(`mock_mode = $${idx++}`);
            values.push(mock_mode);
        }
        if (paused !== undefined) {
            fields.push(`paused = $${idx++}`);
            values.push(paused);
        }

        if (fields.length === 0) {
            return res.status(400).json({ error: 'No fields to update' });
        }

        values.push(slug);
        const query = `UPDATE destinations SET ${fields.join(', ')} WHERE slug = $${idx} RETURNING *`;

        const result = await client.query(query, values);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Destination not found' });
        }

        res.json(result.rows[0]);
    } catch (e) {
        console.error('Error updating destination:', e);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
});

app.post('/in/:source', async (req, res) => {
    const { source } = req.params;
    const rawBody = req.body.toString('utf8');
    const { upstreamEventId, entityKey } = extractWebhookInfo(source, req.headers, rawBody);
    const eventType = extractEventType(source, req.headers, rawBody);
    const headersJson = JSON.stringify(req.headers);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        if (upstreamEventId) {
            const existing = await client.query(
                'SELECT id FROM events WHERE source = $1 AND upstream_event_id = $2',
                [source, upstreamEventId]
            );
            if (existing.rows.length > 0) {
                await client.query('ROLLBACK');
                return res.status(200).json({ status: 'duplicate', event_id: existing.rows[0].id });
            }
        }

        const eventRes = await client.query(
            'INSERT INTO events (source, upstream_event_id, raw_body, entity_key, event_type, headers) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
            [source, upstreamEventId, rawBody, entityKey, eventType, headersJson]
        );
        const eventId = eventRes.rows[0].id;

        await client.query(
            `INSERT INTO deliveries (event_id, destination_id, entity_key)
             SELECT $1, id, $2 FROM destinations`,
            [eventId, entityKey]
        );

        await client.query('COMMIT');
        res.status(202).end();
    } catch (e: any) {
        await client.query('ROLLBACK');
        if (e.code === '23505') {
            const existing = await client.query(
                'SELECT id FROM events WHERE source = $1 AND upstream_event_id = $2',
                [source, upstreamEventId]
            );
            return res.status(200).json({ status: 'duplicate', event_id: existing.rows[0].id });
        }
        console.error('Error ingesting event:', e);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
});


app.post('/api/destinations', async (req, res) => {
  try {
    const rawName = String(req.body?.name || req.body?.slug || '').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-');
    const url = String(req.body?.url || '').trim();
    if (!rawName || !url || !/^(\/|https?:\/\/)/.test(url)) {
      return res.status(400).json({ error: 'Provide a valid destination name and http(s):// or /mock/... URL.' });
    }
    const secret = String(req.body?.signing_secret || ('whsec_' + Math.random().toString(36).slice(2, 18)));
    const inserted = await pool.query(
      `INSERT INTO destinations (name, url, signing_secret, max_concurrency, paused, mock_mode)
       VALUES ($1, $2, $3, 5, false, 'healthy')
       ON CONFLICT (name) DO UPDATE SET url = EXCLUDED.url
       RETURNING id, name, url, max_concurrency, paused, mock_mode`,
      [rawName, url, secret]
    );
    return res.status(201).json({ destination: inserted.rows[0] });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to add destination' });
  }
});

export default app;
