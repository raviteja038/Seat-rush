require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const url = process.env.DATABASE_URL || 'postgres://postgres@localhost:5433/seats';
const pool = new Pool({
  connectionString: url,
  max: Number(process.env.PG_POOL_MAX || 20),
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
});

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  const c = await pool.connect();
  try {
    // advisory lock so several instances booting at once don't race the DDL
    await c.query('SELECT pg_advisory_lock(7242001)');
    await c.query(sql);
  } finally {
    await c.query('SELECT pg_advisory_unlock(7242001)').catch(() => {});
    c.release();
  }
}

// Run fn inside a transaction on one connection.
async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

module.exports = { pool, migrate, tx };
