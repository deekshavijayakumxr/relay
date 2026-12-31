import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../src/app';
import { signPayload } from '../src/utils/crypto';
import { setMockMode, clearMockSeen, getMockSeenDeliveries } from '../src/api/mock';
import http from 'http';

let server: http.Server;
const PORT = 3002;

describe('Slice 2 Part 1: Signing & Mock Endpoints', () => {
    beforeAll(() => {
        server = app.listen(PORT);
    });

    afterAll(() => {
        server.close();
    });

    beforeEach(() => {
        clearMockSeen();
        setMockMode('storefront', 'healthy');
        setMockMode('fulfillment', 'healthy');
    });

    it('generates correct HMAC-SHA256 signature', () => {
        const timestamp = '1700000000';
        const body = '{"test":true}';
        const sig = signPayload(timestamp, body);
        expect(sig).toBeTypeOf('string');
        expect(sig.length).toBe(64); // SHA256 hex length
    });

    it('mock endpoint handles healthy mode and tracks delivery IDs', async () => {
        const res = await request(app)
            .post('/mock/storefront')
            .set('x-relay-delivery-id', 'del_abc123')
            .send({ hello: 'world' });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true, deduplicated: false });

        // Send duplicate delivery ID
        const res2 = await request(app)
            .post('/mock/storefront')
            .set('x-relay-delivery-id', 'del_abc123')
            .send({ hello: 'world' });

        expect(res2.status).toBe(200);
        expect(res2.body).toEqual({ ok: true, deduplicated: true });

        expect(getMockSeenDeliveries('storefront')).toContain('del_abc123');
    });

    it('mock endpoint handles failing mode (500)', async () => {
        setMockMode('fulfillment', 'failing');

        const res = await request(app)
            .post('/mock/fulfillment')
            .set('x-relay-delivery-id', 'del_999')
            .send({});

        expect(res.status).toBe(500);
    });

    it('mock endpoint handles slow mode (4000ms+ timeout)', async () => {
        setMockMode('storefront', 'slow');

        const start = Date.now();
        const res = await request(app)
            .post('/mock/storefront')
            .set('x-relay-delivery-id', 'del_slow')
            .send({});

        const duration = Date.now() - start;
        expect(res.status).toBe(200);
        expect(duration).toBeGreaterThanOrEqual(4000);
    }, 6000);
});
