import express from 'express';
import pool from './db/pool';
import { extractWebhookInfo } from './api/extractor';
import mockRouter from './api/mock';

const app = express();

// Capture raw body for signature verification and immutability
app.use(express.raw({ type: '*/*', limit: '5mb' }));
app.use(express.json());

app.use('/mock', mockRouter);

app.post('/in/:source', async (req, res) => {
    const { source } = req.params;
    const rawBody = req.body.toString('utf8');
    const { upstreamEventId, entityKey } = extractWebhookInfo(source, req.headers, rawBody);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Check for duplicate upstream_event_id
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

        // Insert event
        const eventRes = await client.query(
            'INSERT INTO events (source, upstream_event_id, raw_body, entity_key) VALUES ($1, $2, $3, $4) RETURNING id',
            [source, upstreamEventId, rawBody, entityKey]
        );
        const eventId = eventRes.rows[0].id;

        // Fan out to all destinations
        await client.query(
            `INSERT INTO deliveries (event_id, destination_id, entity_key)
             SELECT $1, id, $2 FROM destinations`,
            [eventId, entityKey]
        );

        await client.query('COMMIT');
        res.status(202).end();
    } catch (e: any) {
        await client.query('ROLLBACK');
        if (e.code === '23505') { // Race condition double check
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

export default app;
