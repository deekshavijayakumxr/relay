import { Pool } from 'pg';

const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/relay',
    max: process.env.PG_POOL_MAX ? parseInt(process.env.PG_POOL_MAX, 10) : undefined,
});

export default pool;
