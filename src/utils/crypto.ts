import crypto from 'crypto';

const SECRET = process.env.RELAY_SECRET || 'relay_secret_key';

export function signPayload(timestamp: string, body: string, secret?: string): string {
    const s = secret || SECRET;
    const payload = `${timestamp}.${body}`;
    return crypto.createHmac('sha256', s).update(payload).digest('hex');
}
