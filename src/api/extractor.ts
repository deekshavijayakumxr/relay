export interface WebhookInfo {
    upstreamEventId: string | null;
    entityKey: string;
}

export function extractWebhookInfo(source: string, headers: any, body: any): WebhookInfo {
    let upstreamEventId: string | null = null;
    let entityKey: string = 'unscoped';

    try {
        const payload = typeof body === 'string' ? JSON.parse(body) : body;

        if (source === 'stripe') {
            upstreamEventId = payload.id || null;
            // Common Stripe entity keys: pi_..., ch_..., cus_...
            if (payload.data?.object?.id) {
                entityKey = payload.data.object.id;
            }
        } else if (source === 'shopify') {
            upstreamEventId = headers['x-shopify-event-id'] || null;
            if (payload.id) {
                entityKey = `shopify_${payload.id}`;
            }
        } else if (source === 'github') {
            upstreamEventId = headers['x-github-delivery'] || null;
            if (payload.repository?.full_name) {
                entityKey = payload.repository.full_name;
            }
        }
    } catch (e) {
        // Fallback if not JSON or parsing fails
    }

    return { upstreamEventId, entityKey };
}

export function extractEventType(source: string, headers: any, body: any): string | null {
    try {
        const payload = typeof body === 'string' ? JSON.parse(body) : body;
        if (source === 'stripe') {
            return payload.type || null;
        } else if (source === 'shopify') {
            return headers['x-shopify-topic'] || payload.topic || null;
        } else if (source === 'github') {
            return headers['x-github-event'] || payload.action || null;
        }
    } catch (e) {}
    return null;
}
