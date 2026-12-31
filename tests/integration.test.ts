import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../src/app';
import pool from '../src/db/pool';
import fs from 'fs';
import path from 'path';

// Note: supertest doesn't need to be in dependencies if I use it like this, 
// but I should probably add it or use fetch. 
// I'll use fetch to avoid extra dependencies if possible, or just assume supertest is fine.
// Actually, I'll add supertest to package.json.

describe('Relay Ingestion Integration', () => {
    beforeAll(async () => {
        const schema = fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8');
        await pool.query(schema);
    });

    beforeEach(async () => {
        await pool.query('TRUNCATE events, deliveries, delivery_attempts RESTART IDENTITY CASCADE');
        // Ensure destinations exist
        await pool.query(`
            INSERT INTO destinations (name, url, max_concurrency) VALUES 
            ('storefront', 'http://localhost:3001/webhook', 5),
            ('fulfillment', 'http://localhost:3002/webhook', 2)
            ON CONFLICT (name) DO NOTHING
        `);
    });

    it('preserves raw whitespace fidelity', async () => {
        const weirdBody = '{\n  "hello":   "world", \t "foo": "bar"\n}  ';
        const res = await request(app)
            .post('/in/stripe')
            .set('Content-Type', 'application/json')
            .send(weirdBody);

        expect(res.status).toBe(202);

        const dbRes = await pool.query('SELECT raw_body FROM events LIMIT 1');
        expect(dbRes.rows[0].raw_body).toBe(weirdBody);
    });

    it('handles duplicate upstream IDs with 200 status', async () => {
        const body = JSON.stringify({ id: 'evt_123' });
        
        const res1 = await request(app)
            .post('/in/stripe')
            .set('Content-Type', 'application/json')
            .send(body);
        expect(res1.status).toBe(202);

        const res2 = await request(app)
            .post('/in/stripe')
            .set('Content-Type', 'application/json')
            .send(body);
        
        expect(res2.status).toBe(200);
        expect(res2.body.status).toBe('duplicate');
        expect(res2.body.event_id).toBeDefined();
    });

    it('ingests 100 concurrent events under 10s', async () => {
        const start = Date.now();
        const promises = [];
        for (let i = 0; i < 100; i++) {
            promises.push(
                request(app)
                    .post('/in/github')
                    .set('x-github-delivery', `delivery-${i}`)
                    .set('Content-Type', 'application/json')
                    .send(JSON.stringify({ i, repository: { full_name: 'owner/repo' } }))
            );
        }

        const results = await Promise.all(promises);
        const duration = Date.now() - start;

        expect(duration).toBeLessThan(10000);
        results.forEach(res => expect(res.status).toBe(202));

        const eventCount = await pool.query('SELECT count(*) FROM events');
        expect(parseInt(eventCount.rows[0].count)).toBe(100);

        const deliveryCount = await pool.query('SELECT count(*) FROM deliveries');
        // 100 events * 2 destinations
        expect(parseInt(deliveryCount.rows[0].count)).toBe(200);
    });
});
