import express from 'express';

const router = express.Router();

interface SeenRecord {
    headers: Record<string, string | string[] | undefined>;
    body: any;
}

const mockSeen: Record<string, SeenRecord[]> = {
    storefront: [],
    fulfillment: []
};

const mockSeenDeliveries: Record<string, Set<string>> = {
    storefront: new Set(),
    fulfillment: new Set()
};

const destinationModes: Record<string, string> = {
    storefront: 'healthy',
    fulfillment: 'healthy'
};

export function setMockMode(destination: string, mode: string) {
    destinationModes[destination] = mode;
}

export function getMockSeen(destination: string): SeenRecord[] {
    return mockSeen[destination] || [];
}

export function getMockSeenDeliveries(destination: string): string[] {
    return Array.from(mockSeenDeliveries[destination] || []);
}

export function clearMockSeen() {
    mockSeen.storefront = [];
    mockSeen.fulfillment = [];
    mockSeenDeliveries.storefront.clear();
    mockSeenDeliveries.fulfillment.clear();
}

['storefront', 'fulfillment'].forEach(slug => {
    router.post(`/${slug}`, async (req, res) => {
        const mode = destinationModes[slug] || 'healthy';

        if (mode === 'slow') {
            await new Promise(resolve => setTimeout(resolve, 4000));
        }

        if (mode === 'failing') {
            return res.status(500).json({ error: 'Mock destination internal server error' });
        }

        const deliveryId = req.headers['x-relay-delivery-id'] as string;
        let deduplicated = false;

        if (deliveryId) {
            if (mockSeenDeliveries[slug].has(deliveryId)) {
                deduplicated = true;
            } else {
                mockSeenDeliveries[slug].add(deliveryId);
            }
        }

        mockSeen[slug].push({
            headers: req.headers as Record<string, any>,
            body: req.body
        });

        res.status(200).json({ ok: true, deduplicated });
    });
});

export default router;
