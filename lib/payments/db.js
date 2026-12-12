import pg from 'pg';

/** @type {pg.Pool | null} */
let pool = null;

/**
 * Lazily creates the shared connection pool so the store keeps booting when
 * payments are disabled and no database is configured.
 *
 * @param {string} connectionString
 * @returns {pg.Pool}
 */
export function getPool(connectionString) {
  if (!pool) {
    pool = new pg.Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
    pool.on('error', (err) => {
      console.error('[billing] idle Postgres client error:', err.message);
    });
  }
  return pool;
}

/**
 * Runs `fn` inside a transaction. Any thrown error rolls everything back.
 *
 * @template T
 * @param {pg.Pool} db
 * @param {(client: pg.PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTransaction(db, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
