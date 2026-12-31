import pool from './db/pool';
import { signPayload } from './utils/crypto';
import http from 'http';
import https from 'https';

const MAX_ATTEMPTS = 5;
const HTTP_TIMEOUT_MS = 10_000;

export async function processDestinationQueue(destinationId: number, maxConcurrency: number) {
    const client = await pool.connect();
    try {
        const claimQuery = `
            WITH candidate AS (
                SELECT d.id
                FROM deliveries d
                JOIN destinations dest ON d.destination_id = dest.id
                WHERE d.destination_id = $1
                  AND dest.paused = false
                  AND d.status IN ('queued', 'retrying', 'in_flight')
                  AND (d.locked_until IS NULL OR d.locked_until < NOW())
                  AND (
                      d.entity_key = 'unscoped'
                      OR NOT EXISTS (
                          SELECT 1 FROM deliveries earlier
                          WHERE earlier.destination_id = d.destination_id
                            AND earlier.entity_key = d.entity_key
                            AND (earlier.created_at, earlier.id) < (d.created_at, d.id)
                            AND earlier.status IN ('queued', 'retrying', 'in_flight')
                      )
                  )
                ORDER BY d.created_at ASC, d.id ASC
                LIMIT $2
                FOR UPDATE SKIP LOCKED
            ),
            claimed AS (
                UPDATE deliveries
                SET status = 'in_flight',
                    locked_until = NOW() + INTERVAL '30 seconds',
                    attempt_token = gen_random_uuid(),
                    updated_at = NOW()
                FROM candidate
                WHERE deliveries.id = candidate.id
                RETURNING deliveries.id, deliveries.event_id, deliveries.destination_id, 
                          deliveries.attempt_token, deliveries.retry_count, deliveries.entity_key
            )
            SELECT c.*, e.source, e.upstream_event_id, e.raw_body, dest.url, dest.signing_secret,
                   da.override_body
            FROM claimed c
            JOIN events e ON c.event_id = e.id
            JOIN destinations dest ON c.destination_id = dest.id
            LEFT JOIN LATERAL (
                SELECT override_body FROM delivery_attempts 
                WHERE delivery_id = c.id AND override_body IS NOT NULL 
                ORDER BY id DESC LIMIT 1
            ) da ON true
        `;

        const res = await client.query(claimQuery, [destinationId, maxConcurrency]);
        if (res.rows.length === 0) {
            return;
        }

        await Promise.all(res.rows.map(row => executeDelivery(row)));
    } catch (e) {
        console.error(`Error in worker loop for destination ${destinationId}:`, e);
    } finally {
        client.release();
    }
}

async function executeDelivery(delivery: any) {
    const {
        id: deliveryId,
        event_id: eventId,
        destination_id: destinationId,
        attempt_token: attemptToken,
        retry_count: retryCount,
        source,
        upstream_event_id: upstreamEventId,
        raw_body: rawBody,
        url,
        signing_secret: signingSecret,
        override_body: overrideBody
    } = delivery;

    const bodyToSend = overrideBody !== null && overrideBody !== undefined ? overrideBody : rawBody;
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = signPayload(timestamp, bodyToSend, signingSecret);

    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Relay-Signature': signature,
        'X-Relay-Timestamp': timestamp,
        'X-Relay-Event-Id': eventId.toString(),
        'X-Relay-Delivery-Id': deliveryId.toString(),
        'X-Relay-Attempt': (retryCount + 1).toString(),
        'X-Relay-Attempt-Token': attemptToken
    };

    if (overrideBody !== null && overrideBody !== undefined) {
        headers['X-Relay-Modified'] = 'true';
    }

    const startTime = Date.now();
    let responseCode: number | null = null;
    let responseBody = '';
    let responseHeaders: Record<string, string> = {};
    let success = false;
    let errorMessage: string | null = null;
    let deduplicated = false;

    try {
        const result = await httpRequest(url, 'POST', headers, bodyToSend, HTTP_TIMEOUT_MS);
        responseCode = result.statusCode;
        responseHeaders = result.headers;
        responseBody = result.body;
        success = responseCode >= 200 && responseCode < 300;

        try {
            const parsed = JSON.parse(responseBody);
            if (parsed && typeof parsed.deduplicated === 'boolean') {
                deduplicated = parsed.deduplicated;
            }
        } catch (e) {}

        if (!success) {
            errorMessage = `Downstream responded with status ${responseCode}: ${responseBody}`;
        }
    } catch (err: any) {
        responseCode = err.status || 503;
        responseBody = err.message || 'Network/Timeout error';
        errorMessage = err.message || 'Network/Timeout error';
        success = false;
    }

    const durationMs = Date.now() - startTime;
    console.log('EXECUTE DELIVERY:', { deliveryId, url, success, responseCode, responseBody, errorMessage });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const check = await client.query(
            'SELECT attempt_token, status FROM deliveries WHERE id = $1',
            [deliveryId]
        );

        if (check.rows.length === 0 || check.rows[0].attempt_token !== attemptToken) {
            console.log('TOKEN MISMATCH OR ROW GONE:', { check: check.rows, attemptToken });
            await client.query('ROLLBACK');
            return;
        }

        const newRetryCount = retryCount + 1;

        if (success) {
            await client.query(
                `UPDATE deliveries 
                 SET status = 'delivered', locked_until = NULL, attempt_token = NULL, retry_count = $1, updated_at = NOW() 
                 WHERE id = $2`,
                [newRetryCount, deliveryId]
            );
            await client.query(
                `INSERT INTO delivery_attempts (delivery_id, status, response_code, response_body, override_body, attempt_token, duration_ms, request_headers, response_headers, response_snippet, error_message, deduplicated) 
                 VALUES ($1, 'delivered', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                [
                    deliveryId,
                    responseCode,
                    responseBody,
                    overrideBody,
                    attemptToken,
                    durationMs,
                    JSON.stringify(headers),
                    JSON.stringify(responseHeaders),
                    responseBody.slice(0, 1000),
                    errorMessage,
                    deduplicated
                ]
            );
        } else {
            const isRetryable = isStatusCodeRetryable(responseCode) && newRetryCount < MAX_ATTEMPTS;

            if (isRetryable) {
                const backoffSecs = Math.min(300, Math.pow(2, newRetryCount)) + Math.random() * 5;
                await client.query(
                    `UPDATE deliveries 
                     SET status = 'retrying', 
                         retry_count = $1, 
                         locked_until = NOW() + MAKE_INTERVAL(secs => $2), 
                         attempt_token = NULL, 
                         updated_at = NOW() 
                     WHERE id = $3`,
                    [newRetryCount, backoffSecs, deliveryId]
                );
                await client.query(
                    `INSERT INTO delivery_attempts (delivery_id, status, response_code, response_body, override_body, attempt_token, duration_ms, request_headers, response_headers, response_snippet, error_message, deduplicated) 
                     VALUES ($1, 'retrying', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                    [
                        deliveryId,
                        responseCode,
                        responseBody,
                        overrideBody,
                        attemptToken,
                        durationMs,
                        JSON.stringify(headers),
                        JSON.stringify(responseHeaders),
                        responseBody.slice(0, 1000),
                        errorMessage,
                        deduplicated
                    ]
                );
            } else {
                await client.query(
                    `UPDATE deliveries 
                     SET status = 'needs_attention', 
                         retry_count = $1, 
                         locked_until = NULL, 
                         attempt_token = NULL, 
                         updated_at = NOW() 
                     WHERE id = $2`,
                    [newRetryCount, deliveryId]
                );
                await client.query(
                    `INSERT INTO delivery_attempts (delivery_id, status, response_code, response_body, override_body, attempt_token, duration_ms, request_headers, response_headers, response_snippet, error_message, deduplicated) 
                     VALUES ($1, 'needs_attention', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                    [
                        deliveryId,
                        responseCode,
                        responseBody,
                        overrideBody,
                        attemptToken,
                        durationMs,
                        JSON.stringify(headers),
                        JSON.stringify(responseHeaders),
                        responseBody.slice(0, 1000),
                        errorMessage,
                        deduplicated
                    ]
                );
            }
        }

        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error(`Error recording delivery attempt for delivery ${deliveryId}:`, e);
    } finally {
        client.release();
    }
}

function isStatusCodeRetryable(code: number | null): boolean {
    if (!code) return true;
    if (code === 408 || code === 429 || (code >= 500 && code <= 599)) return true;
    return false;
}

interface HttpResult {
    statusCode: number;
    headers: Record<string, string>;
    body: string;
}

function httpRequest(urlStr: string, method: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
        const url = new URL(urlStr);
        const lib = url.protocol === 'https:' ? https : http;

        const options = {
            hostname: url.hostname,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname + url.search,
            method,
            headers: {
                ...headers,
                'Content-Length': Buffer.byteLength(body)
            }
        };

        const req = lib.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                const respHeaders: Record<string, string> = {};
                for (const [k, v] of Object.entries(res.headers)) {
                    if (typeof v === 'string') respHeaders[k] = v;
                    else if (Array.isArray(v)) respHeaders[k] = v.join(', ');
                }

                resolve({
                    statusCode: res.statusCode || 500,
                    headers: respHeaders,
                    body: data
                });
            });
        });

        req.on('error', (err: any) => {
            err.status = 503;
            reject(err);
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy();
            const err: any = new Error('HTTP Request Timeout');
            err.status = 408;
            reject(err);
        });

        req.write(body);
        req.end();
    });
}

export function startWorkers() {
    return setInterval(async () => {
        try {
            const client = await pool.connect();
            const dests = await client.query('SELECT id, max_concurrency FROM destinations WHERE paused = false');
            client.release();

            for (const dest of dests.rows) {
                processDestinationQueue(dest.id, dest.max_concurrency).catch(err => {
                    console.error(`Worker error for dest ${dest.id}:`, err);
                });
            }
        } catch (e) {
            console.error('Error fetching destinations for worker tick:', e);
        }
    }, 1000);
}
