import { Pool, type PoolConfig } from 'pg'

let pool: Pool | null = null

function buildPoolConfig(): PoolConfig {
  const connectionString = process.env.DATABASE_URL?.trim()
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL no está definida. Configura la cadena de conexión PostgreSQL.',
    )
  }

  const max = Number.parseInt(process.env.PG_POOL_MAX ?? '10', 10)
  const sslExplicit = process.env.DATABASE_SSL
  let ssl: PoolConfig['ssl'] = false
  if (sslExplicit === 'true' || sslExplicit === '1') {
    ssl = { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
  } else if (
    process.env.NODE_ENV === 'production' &&
    sslExplicit !== 'false' &&
    sslExplicit !== '0'
  ) {
    ssl = { rejectUnauthorized: false }
  }

  return {
    connectionString,
    max: Number.isFinite(max) ? max : 10,
    connectionTimeoutMillis: 10_000,
    ssl,
  }
}

/** Pool compartido para la app (Mastra tools, API, PostgresStore, etc.). */
export function getPool(): Pool {
  if (!pool) pool = new Pool(buildPoolConfig())
  return pool
}

/** Cierra el pool (tests o shutdown). */
export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end()
    pool = null
  }
}
