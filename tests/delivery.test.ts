import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import app from '../src/app';
import pool from '../src/db/pool';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { processDestinationQueue } from '../src/worker';
import { setMockMode, clearMockSeen, getMockSeen } from '../src/api/mock';

let server: http.Server;
const PORT = 3001;

describe('Relay Delivery & Mock Integration', () => {
    beforeAll(async () => {
        const schema = fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8');
        await pool.query(schema);

        // Update destination URLs to point to our test server
        await pool.query(`
            UPDATE destinations SET url = 'http://localhost:${PORT}/mock/storefront' WHERE name = 'storefront';
            UPDATE destinations SET url = 'http://localhost:${PORT}/mock/fulfillment' WHERE name = 'fulfillment';
        `);

        server = app.listen(PORT);
    });

    afterAll(async () => {
        server.close();
    });

    beforeEach(async () => {
        await pool.query('TRUNCATE events, deliveries, delivery_attempts RESTART IDENTITY CASCADE');
        await pool.query(`
            INSERT INTO destinations (name, slug, url, max_concurrency) VALUES 
            ('storefront', 'storefront', 'http://localhost:${PORT}/mock/storefront', 5),
            ('fulfillment', 'fulfillment', 'http://localhost:${PORT}/mock/fulfillment', 2)
            ON CONFLICT (name) DO UPDATE SET url = EXCLUDED.url, slug = EXCLUDED.slug
        `);
        clearMockSeen();
        setMockMode('storefront', 'healthy');
        setMockMode('fulfillment', 'healthy');
    });

    it('delivers successfully and signs outbound requests', async () => {
        const res = await request(app)
            .post('/in/stripe')
            .set('Content-Type', 'application/json')
            .send(JSON.stringify({ id: 'evt_test_1', data: { object: { id: 'pi_123' } } }));

        expect(res.status).toBe(202);

        // Trigger worker queue manually
        const destRes = await pool.query('SELECT id, max_concurrency FROM destinations WHERE name = $1', ['storefront']);
        await processDestinationQueue(destRes.rows[0].id, destRes.rows[0].max_concurrency);

        const seen = getMockSeen('storefront');
        expect(seen.length).toBe(1);
        expect(seen[0].headers['x-relay-signature']).toBeDefined();
        expect(seen[0].headers['x-relay-timestamp']).toBeDefined();
        expect(seen[0].headers['x-relay-event-id']).toBeDefined();
        expect(seen[0].headers['x-relay-delivery-id']).toBeDefined();
    });

    it('respects entity_key ordering and does not let needs_attention stall newer events', async () => {
        // Set storefront to failing so first event goes to needs_attention after retries
        setMockMode('storefront', 'failing');

        // Send Event 1 for order_999
        await request(app)
            .post('/in/stripe')
            .send(JSON.stringify({ id: 'evt_1', data: { object: { id: 'order_999' } } }));

        const destRes = await pool.query('SELECT id, max_concurrency FROM destinations WHERE name = $1', ['storefront']);
        const destId = destRes.rows[0].id;

        // Force max attempts to move to needs_attention quickly
        // We'll run worker multiple times
        for (let i = 0; i < 6; i++) {
            await processDestinationQueue(destId, 5);
            // Force reset locked_until so it picks up immediately in test
            await pool.query("UPDATE deliveries SET locked_until = NULL");
        }

        const delivery1 = await pool.query('SELECT status FROM deliveries WHERE entity_key = $1 AND destination_id = $2 LIMIT 1', ['order_999', destId]);
        expect(delivery1.rows[0].status).toBe('needs_attention');

        // Now send Event 2 for order_999 (should process despite Event 1 being in needs_attention)
        setMockMode('storefront', 'healthy');
        await request(app)
            .post('/in/stripe')
            .send(JSON.stringify({ id: 'evt_2', data: { object: { id: 'order_999' } } }));

        await processDestinationQueue(destId, 5);

        const seen = getMockSeen('storefront');
        expect(seen.length).toBe(1);
        expect(seen[0].body.id).toBe('evt_2');
    });
});
