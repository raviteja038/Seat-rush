const express = require('express');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool, tx } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? null : 'dev-secret-change-me');
if (!JWT_SECRET) throw new Error('JWT_SECRET must be set in production');
const HOLD_TTL_SECONDS = Number(process.env.HOLD_TTL_SECONDS || 120);
const MAX_SEATS_PER_HOLD = 10;

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const isPosInt = (v) => Number.isInteger(v) && v > 0;
const parseId = (s) => { const n = Number(s); if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, 'invalid id'); return n; };

// "Live" = confirmed, or held and not past its TTL. Judged by the database clock only.
const EVENT_SELECT = `
  SELECT e.id, e.name, e.capacity, e.organiser_id, e.created_at,
         COALESCE(SUM(r.seats) FILTER (WHERE r.status='held' AND r.expires_at > clock_timestamp()),0)::int AS active_holds,
         COALESCE(SUM(r.seats) FILTER (WHERE r.status='confirmed'),0)::int AS confirmed_bookings
    FROM events e LEFT JOIN reservations r ON r.event_id = e.id`;
const withAvailable = (e) => ({ ...e, available: e.capacity - e.active_holds - e.confirmed_bookings });

const RES_COLS = `r.id, r.event_id, e.name AS event_name, r.seats, r.status, r.created_at, r.confirmed_at, r.cancelled_at, r.expires_at,
  CASE WHEN r.status='held' AND r.expires_at <= clock_timestamp() THEN 'expired' ELSE r.status END AS effective_status,
  CASE WHEN r.status='held' THEN GREATEST(0, floor(extract(epoch FROM (r.expires_at - clock_timestamp()))))::int END AS seconds_left`;

const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- auth ----------
const sign = (u) => jwt.sign({ sub: u.id }, JWT_SECRET, { expiresIn: '12h' });
function auth(req, _res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return next(new HttpError(401, 'login required'));
  try { req.userId = Number(jwt.verify(token, JWT_SECRET).sub); next(); }
  catch { next(new HttpError(401, 'invalid or expired token')); }
}

app.post('/api/signup', wrap(async (req, res) => {
  const { email, password, name } = req.body || {};
  if (typeof email !== 'string' || !/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'valid email required');
  if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'password must be at least 8 characters');
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new HttpError(400, 'name required');
  const hash = await bcrypt.hash(password, 10);
  try {
    const { rows } = await pool.query(
      'INSERT INTO users(email,name,password_hash) VALUES (lower($1),$2,$3) RETURNING id,email,name',
      [email.trim(), name.trim(), hash]);
    res.status(201).json({ user: rows[0], token: sign(rows[0]) });
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'email already registered');
    throw e;
  }
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string') throw new HttpError(400, 'email and password required');
  const { rows } = await pool.query('SELECT id,email,name,password_hash FROM users WHERE email = lower($1)', [email.trim()]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(password, u.password_hash))) throw new HttpError(401, 'wrong email or password');
  res.json({ user: { id: u.id, email: u.email, name: u.name }, token: sign(u) });
}));

// ---------- events ----------
app.post('/api/events', auth, wrap(async (req, res) => {
  const { name, capacity } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new HttpError(400, 'name required (max 200 chars)');
  if (!isPosInt(capacity) || capacity > 1000000) throw new HttpError(400, 'capacity must be a positive integer');
  const { rows } = await pool.query(
    'INSERT INTO events(name,capacity,organiser_id) VALUES ($1,$2,$3) RETURNING id', [name.trim(), capacity, req.userId]);
  const { rows: [e] } = await pool.query(`${EVENT_SELECT} WHERE e.id=$1 GROUP BY e.id`, [rows[0].id]);
  res.status(201).json({ event: withAvailable(e) });
}));

app.get('/api/events', auth, wrap(async (_req, res) => {
  const { rows } = await pool.query(`${EVENT_SELECT} GROUP BY e.id ORDER BY e.id DESC LIMIT 200`);
  res.json({ hold_ttl_seconds: HOLD_TTL_SECONDS, events: rows.map(withAvailable) });
}));

app.get('/api/events/:id', auth, wrap(async (req, res) => {
  const { rows: [e] } = await pool.query(`${EVENT_SELECT} WHERE e.id=$1 GROUP BY e.id`, [parseId(req.params.id)]);
  if (!e) throw new HttpError(404, 'event not found');
  res.json({ event: withAvailable(e) });
}));

// G5: recompute every event's books from raw rows and say whether they balance.
app.get('/api/reconcile', auth, wrap(async (_req, res) => {
  const { rows } = await pool.query(`${EVENT_SELECT} GROUP BY e.id ORDER BY e.id`);
  const events = rows.map(withAvailable).map((e) => ({ ...e, balanced: e.available >= 0 && e.available <= e.capacity }));
  res.json({ ok: events.every((e) => e.balanced), events });
}));

// ---------- hold ----------
app.post('/api/events/:id/holds', auth, wrap(async (req, res) => {
  const eventId = parseId(req.params.id);
  const seats = (req.body || {}).seats;
  if (!isPosInt(seats) || seats > MAX_SEATS_PER_HOLD) throw new HttpError(400, `seats must be an integer 1-${MAX_SEATS_PER_HOLD}`);

  const hold = await tx(async (c) => {
    // Serialise everyone competing for this event. The lock is released at COMMIT.
    const { rows: [ev] } = await c.query('SELECT id FROM events WHERE id=$1 FOR UPDATE', [eventId]);
    if (!ev) throw new HttpError(404, 'event not found');
    // Single conditional INSERT: only inserts if the seats really fit (checked under the lock).
    const { rows } = await c.query(
      `INSERT INTO reservations(event_id,user_id,seats,status,expires_at)
       SELECT e.id,$2::int,$3::int,'held', clock_timestamp() + make_interval(secs => $4::int)
         FROM events e
        WHERE e.id=$1
          AND e.capacity - COALESCE((SELECT SUM(seats) FROM reservations
                 WHERE event_id=e.id AND (status='confirmed' OR (status='held' AND expires_at > clock_timestamp()))),0) >= $3::int
       RETURNING id`,
      [eventId, req.userId, seats, HOLD_TTL_SECONDS]);
    if (!rows.length) {
      const { rows: [e] } = await c.query(`${EVENT_SELECT} WHERE e.id=$1 GROUP BY e.id`, [eventId]);
      throw new HttpError(409, 'not enough seats available', { available: withAvailable(e).available });
    }
    const { rows: [r] } = await c.query(`SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id=r.event_id WHERE r.id=$1`, [rows[0].id]);
    return r;
  });
  res.status(201).json({ hold, hold_ttl_seconds: HOLD_TTL_SECONDS });
}));

// ---------- confirm (idempotent) ----------
app.post('/api/holds/:id/confirm', auth, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const key = req.get('Idempotency-Key');
  if (!key || key.length > 200) throw new HttpError(400, 'Idempotency-Key header required (max 200 chars)');

  const { booking, replayed } = await tx(async (c) => {
    const { rows: [r] } = await c.query('SELECT id,user_id,status,expires_at,confirm_key, expires_at <= clock_timestamp() AS lapsed FROM reservations WHERE id=$1 FOR UPDATE', [id]);
    if (!r) throw new HttpError(404, 'hold not found');
    if (r.user_id !== req.userId) throw new HttpError(403, 'not your hold');   // G4

    const show = async () => (await c.query(`SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id=r.event_id WHERE r.id=$1`, [id])).rows[0];

    // G3: this exact request already succeeded -> return the stored result, create nothing.
    if (r.confirm_key === key) return { booking: await show(), replayed: true };

    // Same key reused for a different hold is a client bug, not a replay.
    const { rows: used } = await c.query('SELECT 1 FROM reservations WHERE user_id=$1 AND confirm_key=$2', [req.userId, key]);
    if (used.length) throw new HttpError(409, 'Idempotency-Key already used for a different hold');

    if (r.status === 'confirmed') throw new HttpError(409, 'hold is already confirmed');
    if (r.status === 'cancelled') throw new HttpError(409, 'hold was cancelled');
    if (r.status === 'expired' || r.lapsed) throw new HttpError(410, 'hold expired; seats were released');

    try {
      await c.query(`UPDATE reservations SET status='confirmed', confirm_key=$2, confirmed_at=now() WHERE id=$1`, [id, key]);
    } catch (e) {
      if (e.code === 'SR001') throw new HttpError(410, 'hold expired and its seats were taken');
      throw e;
    }
    return { booking: await show(), replayed: false };
  });
  res.status(replayed ? 200 : 201).json({ booking, replayed });
}));

// ---------- cancel hold or booking ----------
app.post('/api/reservations/:id/cancel', auth, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const out = await tx(async (c) => {
    const { rows: [r] } = await c.query('SELECT id,user_id,status FROM reservations WHERE id=$1 FOR UPDATE', [id]);
    if (!r) throw new HttpError(404, 'reservation not found');
    if (r.user_id !== req.userId) throw new HttpError(403, 'not your reservation');   // G4
    if (r.status === 'held' || r.status === 'confirmed') {
      await c.query(`UPDATE reservations SET status='cancelled', cancelled_at=now() WHERE id=$1`, [id]);
    } else if (r.status === 'expired') {
      throw new HttpError(409, 'already expired');
    } // already cancelled: idempotent no-op
    return (await c.query(`SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id=r.event_id WHERE r.id=$1`, [id])).rows[0];
  });
  res.json({ reservation: out });
}));

// ---------- my bookings ----------
app.get('/api/me/reservations', auth, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id=r.event_id WHERE r.user_id=$1 ORDER BY r.id DESC LIMIT 200`, [req.userId]);
  res.json({ reservations: rows });
}));

app.get('/api/health', wrap(async (_req, res) => { await pool.query('SELECT 1'); res.json({ ok: true }); }));

app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not found')));
app.use((err, _req, res, _next) => {
  if (err.status) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
  if (err.code === 'SR001') return res.status(409).json({ error: 'not enough seats available' });
  console.error(err);
  res.status(500).json({ error: 'internal error' });
});

// G2 sweeper: flips lapsed holds to 'expired'. Correctness never depends on it (all counts
// already ignore lapsed holds); it just keeps the table tidy and statuses honest.
async function sweepExpired() {
  const { rowCount } = await pool.query(`UPDATE reservations SET status='expired' WHERE status='held' AND expires_at <= clock_timestamp()`);
  return rowCount;
}

module.exports = { app, sweepExpired };
