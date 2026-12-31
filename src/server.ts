import fs from 'fs';
import path from 'path';
import app from './app';
import pool from './db/pool';
import { startWorkers } from './worker';

const PORT = process.env.PORT || 3000;

async function applySchema() {
    const schemaPath = path.join(__dirname, 'db', 'schema.sql');
    let schemaSql: string;
    try {
        schemaSql = fs.readFileSync(schemaPath, 'utf8');
    } catch (e) {
        const altPath = path.join(__dirname, '../src/db/schema.sql');
        schemaSql = fs.readFileSync(altPath, 'utf8');
    }
    console.log('Applying database schema idempotently...');
    await pool.query(schemaSql);
    console.log('Database schema applied successfully.');
}

async function main() {
    try {
        await applySchema();
    } catch (err) {
        console.error('Failed to apply schema on boot:', err);
        process.exit(1);
    }

    const server = app.listen(PORT, () => {
        console.log(`Relay listening on port ${PORT}`);
    });

    const workerTimer = startWorkers();

    const shutdown = async (signal: string) => {
        console.log(`Received ${signal}, shutting down gracefully...`);
        server.close(async () => {
            console.log('HTTP server closed.');
            clearInterval(workerTimer);
            try {
                await pool.end();
                console.log('Database pool closed.');
            } catch (err) {
                console.error('Error closing database pool:', err);
            }
            process.exit(0);
        });

        setTimeout(() => {
            console.error('Could not close connections in time, forcefully shutting down');
            process.exit(1);
        }, 10_000);
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
