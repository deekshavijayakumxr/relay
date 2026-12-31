import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import app, { sortKeysDeep } from '../src/app';
import pool from '../src/db/pool';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { processDestinationQueue } from '../src/worker';
import { setMockMode, clearMockSeen, getMockSeen } from '../src/api/mock';
import { signPayload } from '../src/utils/crypto';

let server: http.Server;
const PORT = 3004;

describe('Slice 3 API Routes & Replay Tests', () => {
    beforeAll(async () => {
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
        clearMockSeen();
        setMockMode('storefront', 'healthy');
        setMockMode('fulfillment', 'healthy');
    });

    it('1. nested-key preservation in sortKeysDeep', () => {
        const input = {
            z_key: 1,
            a_key: {
                sub_z: 2,
                sub_a: {
                    deep_b: 3,
                    deep_a: 4
                }
            },
            array_key: [{ z: 10, a: 5 }]
        };

        const sorted = sortKeysDeep(input);
        const keys = Object.keys(sorted);
        expect(keys).toEqual(['a_key', 'array_key', 'z_key']);
        expect(Object.keys(sorted.a_key)).toEqual(['sub_a', 'sub_z']);
        expect(Object.keys(sorted.a_key.sub_a)).toEqual(['deep_a', 'deep_b']);
        expect(sorted.array_key[0]).toEqual({ a: 5, z: 10 });
    });

    it('2 & 3. untouched events.raw_body after modified replay and X-Relay-Modified + HMAC over override_body', async () => {
        // Send event
        const originalBody = JSON.stringify({ id: 'evt_mod', type: 'payment_intent.succeeded', data: { object: { id: 'pi_mod', amount: 100 } } });
        const res = await request(app)
            .post('/in/stripe')
            .set('Content-Type', 'application/json')
            .send(originalBody);

        expect(res.status).toBe(202);

        const eventRes = await pool.query('SELECT id, raw_body FROM events LIMIT 1');
        const eventId = eventRes.rows[0].id;
        expect(eventRes.rows[0].raw_body).toBe(originalBody);

        const delRes = await pool.query('SELECT d.id, dest.signing_secret FROM deliveries d JOIN destinations dest ON d.destination_id = dest.id WHERE d.event_id = $1 LIMIT 1', [eventId]);
        const deliveryId = delRes.rows[0].id;
        const signingSecret = delRes.rows[0].signing_secret;

        // Replay with override_body
        const overrideBody = JSON.stringify({ id: 'evt_mod', type: 'payment_intent.succeeded', data: { object: { id: 'pi_mod', amount: 500 } } });
        const replayRes = await request(app)
            .post(`/api/deliveries/${deliveryId}/replay`)
            .send({ override_body: overrideBody });

        expect(replayRes.status).toBe(200);

        // Verify events.raw_body is completely untouched
        const eventCheck = await pool.query('SELECT raw_body FROM events WHERE id = $1', [eventId]);
        expect(eventCheck.rows[0].raw_body).toBe(originalBody);

        // Process queue worker
        const destRes = await pool.query('SELECT id, max_concurrency FROM destinations WHERE name = $1', ['storefront']);
        await processDestinationQueue(destRes.rows[0].id, destRes.rows[0].max_concurrency);

        const seen = getMockSeen('storefront');
        expect(seen.length).toBe(1);
        expect(seen[0].body.data.object.amount).toBe(500);
        expect(seen[0].headers['x-relay-modified']).toBe('true');

        // Verify signature matches HMAC over override_body
        const timestamp = seen[0].headers['x-relay-timestamp'] as string;
        const expectedSig = signPayload(timestamp, overrideBody, signingSecret);
        expect(seen[0].headers['x-relay-signature']).toBe(expectedSig);
    });

    it('4. degraded destination warning when failing last 3+ attempts', async () => {
        // Send event
        await request(app)
            .post('/in/stripe')
            .send(JSON.stringify({ id: 'evt_degraded', type: 'payment_intent.succeeded', data: { object: { id: 'pi_deg' } } }));

        const delRes = await pool.query('SELECT id, destination_id FROM deliveries LIMIT 1');
        const deliveryId = delRes.rows[0].id;

        // Insert 3 failing attempts for this destination
        for (let i = 0; i < 3; i++) {
            await pool.query(`
                INSERT INTO delivery_attempts (delivery_id, status, response_code, error_message)
                VALUES ($1, 'needs_attention', 500, 'Internal Server Error')
            `, [deliveryId]);
        }

        // Try replay without force -> should return 409 destination_degraded warning
        const replayRes = await request(app)
            .post(`/api/deliveries/${deliveryId}/replay`)
            .send({});

        expect(replayRes.status).toBe(409);
        expect(replayRes.body.warning).toBe('destination_degraded');

        // Try replay with force: true -> should succeed (200)
        const forceRes = await request(app)
            .post(`/api/deliveries/${deliveryId}/replay`)
            .send({ force: true });

        expect(forceRes.status).toBe(200);
        expect(forceRes.body.success).toBe(true);
    });

    it('timeline, overview, events/:id, and sim/send work correctly', async () => {
        // Test sim/send
        const simRes = await request(app)
            .post('/api/sim/send')
            .send({ source: 'stripe', count: 3 });
        expect(simRes.status).toBe(202);
        expect(simRes.body.count).toBe(3);

        // Test timeline
        const timelineRes = await request(app).get('/api/timeline?minutes=10');
        expect(timelineRes.status).toBe(200);
        expect(Array.isArray(timelineRes.body)).toBe(true);
        expect(timelineRes.body.length).toBe(10);

        // Test overview
        const overviewRes = await request(app).get('/api/overview');
        expect(overviewRes.status).toBe(200);
        expect(overviewRes.body.destinations).toBeDefined();
        expect(overviewRes.body.recent_events.length).toBeGreaterThan(0);

        // Test GET /api/events/:id
        const eventId = overviewRes.body.recent_events[0].id;
        const eventDetailRes = await request(app).get(`/api/events/${eventId}`);
        expect(eventDetailRes.status).toBe(200);
        expect(eventDetailRes.body.event).toBeDefined();
        expect(eventDetailRes.body.deliveries).toBeDefined();
        expect(eventDetailRes.body.delivery_attempts).toBeDefined();
    });
});
