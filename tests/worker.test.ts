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
const PORT = 3003;

describe('Relay Worker & Delivery Integration (Part 3B)', () => {
    beforeAll(async () => {
        await pool.query(`
            DROP TABLE IF EXISTS delivery_attempts CASCADE;
            DROP TABLE IF EXISTS deliveries CASCADE;
            DROP TABLE IF EXISTS events CASCADE;
            DROP TABLE IF EXISTS destinations CASCADE;
            DROP TYPE IF EXISTS delivery_status CASCADE;
        `);
        const schema = fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8');
        await pool.query(schema);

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

    it('(1) expired locked_until reclaims an orphaned in_flight row and records deduplicated=true on second delivery', async () => {
        // Send event
        const res = await request(app)
            .post('/in/stripe')
            .send(JSON.stringify({ id: 'evt_orphaned', data: { object: { id: 'pi_123' } } }));
        expect(res.status).toBe(202);

        const destRes = await pool.query('SELECT id, max_concurrency FROM destinations WHERE name = $1', ['storefront']);
        const destId = destRes.rows[0].id;

        // Force row to in_flight with expired locked_until (past)
        await pool.query(`
            UPDATE deliveries 
            SET status = 'in_flight', locked_until = NOW() - INTERVAL '1 minute', attempt_token = gen_random_uuid() 
            WHERE destination_id = $1
        `, [destId]);

        // Run worker queue -> should reclaim orphaned row, deliver successfully, and record attempt
        await processDestinationQueue(destId, 5);

        const deliveryRow = await pool.query('SELECT id, status, retry_count FROM deliveries WHERE destination_id = $1', [destId]);
        expect(deliveryRow.rows[0].status).toBe('delivered');

        const attempts1 = await pool.query('SELECT deduplicated FROM delivery_attempts WHERE delivery_id = $1', [deliveryRow.rows[0].id]);
        expect(attempts1.rows[0].deduplicated).toBe(false);

        // Reset delivery back to queued to simulate redelivery/retry, but keeping mock server tracking
        await pool.query("UPDATE deliveries SET status = 'queued', locked_until = NULL, attempt_token = NULL");

        // Run worker queue again -> second delivery to mock server should detect duplicate delivery ID and return deduplicated: true
        await processDestinationQueue(destId, 5);

        const attempts2 = await pool.query('SELECT deduplicated FROM delivery_attempts ORDER BY id DESC LIMIT 1');
        expect(attempts2.rows[0].deduplicated).toBe(true);
    });

    it('(2) a slow/failing destination does not delay a healthy one', async () => {
        setMockMode('fulfillment', 'slow'); // fulfillment is slow (4000ms delay)
        setMockMode('storefront', 'healthy'); // storefront is healthy

        // Send event
        await request(app)
            .post('/in/stripe')
            .send(JSON.stringify({ id: 'evt_speed', data: { object: { id: 'pi_speed' } } }));

        const storefrontDest = await pool.query('SELECT id, max_concurrency FROM destinations WHERE name = $1', ['storefront']);
        const fulfillmentDest = await pool.query('SELECT id, max_concurrency FROM destinations WHERE name = $1', ['fulfillment']);

        const start = Date.now();
        // Run storefront worker (should finish very quickly)
        await processDestinationQueue(storefrontDest.rows[0].id, storefrontDest.rows[0].max_concurrency);
        const storefrontDuration = Date.now() - start;

        expect(storefrontDuration).toBeLessThan(1000); // Storefront is not blocked by fulfillment

        const storefrontSeen = getMockSeen('storefront');
        expect(storefrontSeen.length).toBe(1);
    });

    it('(3) scoped entity deliveries execute in strict received_at order', async () => {
        const entityKey = 'cus_123';

        // Send Event 1 for customer
        await request(app)
            .post('/in/stripe')
            .send(JSON.stringify({ id: 'evt_seq_1', data: { object: { id: entityKey } } }));

        // Send Event 2 for customer
        await request(app)
            .post('/in/stripe')
            .send(JSON.stringify({ id: 'evt_seq_2', data: { object: { id: entityKey } } }));

        const destRes = await pool.query('SELECT id, max_concurrency FROM destinations WHERE name = $1', ['storefront']);
        const destId = destRes.rows[0].id;

        // Run worker queue once -> only Event 1 should be processed because Event 2 must wait for Event 1
        await processDestinationQueue(destId, 5);

        const seen1 = getMockSeen('storefront');
        expect(seen1.length).toBe(1);
        expect(seen1[0].body.id).toBe('evt_seq_1');

        const deliveries = await pool.query('SELECT event_id, status FROM deliveries WHERE destination_id = $1 ORDER BY id ASC', [destId]);
        expect(deliveries.rows[0].status).toBe('delivered');
        expect(deliveries.rows[1].status).toBe('queued');

        // Run worker queue again -> now Event 2 should process
        await processDestinationQueue(destId, 5);

        const seen2 = getMockSeen('storefront');
        expect(seen2.length).toBe(2);
        expect(seen2[1].body.id).toBe('evt_seq_2');
    });
});
