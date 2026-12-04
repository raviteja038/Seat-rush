process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5433/seats_test';
process.env.HOLD_TTL_SECONDS = '2';
process.env.PG_POOL_MAX = '30';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { app, sweepExpired } = require('../src/app');
const { migrate, pool } = require('../src/db');

let base, srv;
before(async () => {
  await migrate();
  await pool.query('TRUNCATE reservations, events, users RESTART IDENTITY CASCADE');
  await new Promise((r) => { srv = app.listen(0, r); });
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => { srv.close(); await pool.end(); });

const api = async (method, path, { token, body, headers } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const newUser = async (tag = 'u') => {
  const email = `${tag}${randomUUID().slice(0, 8)}@t.dev`;
  const r = await api('POST', '/api/signup', { body: { email, password: 'password123', name: tag } });
  assert.equal(r.status, 201);
  return r.body.token;
};
const newEvent = async (token, capacity) => (await api('POST', '/api/events', { token, body: { name: 'E' + capacity, capacity } })).body.event;
const rawBooks = async (eventId) => (await pool.query(
  `SELECT capacity,
    COALESCE((SELECT SUM(seats) FROM reservations WHERE event_id=$1 AND status='held' AND expires_at>clock_timestamp()),0)::int holds,
    COALESCE((SELECT SUM(seats) FROM reservations WHERE event_id=$1 AND status='confirmed'),0)::int conf
   FROM events WHERE id=$1`, [eventId])).rows[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('accounts: signup, duplicate, login, bad password, auth required', async () => {
  const email = 'a@b.co';
  assert.equal((await api('POST', '/api/signup', { body: { email, password: 'password123', name: 'A' } })).status, 201);
  assert.equal((await api('POST', '/api/signup', { body: { email: 'A@B.co', password: 'password123', name: 'A' } })).status, 409);
  assert.equal((await api('POST', '/api/login', { body: { email, password: 'password123' } })).status, 200);
  assert.equal((await api('POST', '/api/login', { body: { email, password: 'nope-nope' } })).status, 401);
  assert.equal((await api('GET', '/api/events')).status, 401);
});

test('G1: last seat, 40 concurrent requests -> exactly one wins', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 1);
  const users = await Promise.all(Array.from({ length: 40 }, () => newUser()));
  const rs = await Promise.all(users.map((t) => api('POST', `/api/events/${ev.id}/holds`, { token: t, body: { seats: 1 } })));
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  assert.equal(rs.filter((r) => r.status === 409).length, 39);
  const b = await rawBooks(ev.id);
  assert.equal(b.holds + b.conf, 1);
});

test('G1: capacity 50, 200 concurrent holds of 1-4 seats never exceed capacity', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 50);
  const users = await Promise.all(Array.from({ length: 200 }, () => newUser()));
  const rs = await Promise.all(users.map((t, i) => api('POST', `/api/events/${ev.id}/holds`, { token: t, body: { seats: (i % 4) + 1 } })));
  const won = rs.filter((r) => r.status === 201).reduce((n, r) => n + r.body.hold.seats, 0);
  assert.ok(won <= 50, `oversold: ${won}`);
  assert.ok(won >= 47, `suspiciously under-sold: ${won}`); // 4-seat max leftover is 3
  const b = await rawBooks(ev.id);
  assert.equal(b.holds, won);
  assert.ok(rs.every((r) => [201, 409].includes(r.status)));
});

test('G1: database itself refuses an oversell even if the app is bypassed', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 3);
  const uid = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
  const ins = (n) => pool.query(`INSERT INTO reservations(event_id,user_id,seats,status,expires_at) VALUES ($1,$2,$3,'confirmed',now()+interval '1 hour')`, [ev.id, uid, n]);
  await ins(2);
  await assert.rejects(ins(2), /capacity exceeded/);
  await ins(1);
});

test('G1: concurrent raw SQL inserts bypassing the app are also serialised by the DB', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 5);
  const uid = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
  const ins = () => pool.query(`INSERT INTO reservations(event_id,user_id,seats,status,expires_at) VALUES ($1,$2,1,'confirmed',now()+interval '1 hour')`, [ev.id, uid]);
  const rs = await Promise.allSettled(Array.from({ length: 25 }, ins));
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 5);
});

test('G2: lapsed hold frees seats lazily (no sweeper), sweeper then marks it expired', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 2);
  const a = await newUser(); const b = await newUser();
  const h = await api('POST', `/api/events/${ev.id}/holds`, { token: a, body: { seats: 2 } });
  assert.equal(h.status, 201);
  assert.ok(h.body.hold.seconds_left >= 1 && h.body.hold.seconds_left <= 2);
  assert.equal((await api('GET', `/api/events/${ev.id}`, { token: b })).body.event.available, 0);
  assert.equal((await api('POST', `/api/events/${ev.id}/holds`, { token: b, body: { seats: 1 } })).status, 409);
  await sleep(2300);
  assert.equal((await api('GET', `/api/events/${ev.id}`, { token: b })).body.event.available, 2);
  assert.equal((await api('POST', `/api/events/${ev.id}/holds`, { token: b, body: { seats: 2 } })).status, 201);
  const mine = await api('GET', '/api/me/reservations', { token: a });
  assert.equal(mine.body.reservations[0].effective_status, 'expired');
  await sweepExpired();
  assert.equal((await pool.query('SELECT status FROM reservations WHERE id=$1', [h.body.hold.id])).rows[0].status, 'expired');
});

test('confirm after TTL is refused (410) and cannot resurrect seats someone else took', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 1);
  const a = await newUser(); const b = await newUser();
  const h = await api('POST', `/api/events/${ev.id}/holds`, { token: a, body: { seats: 1 } });
  await sleep(2300);
  await api('POST', `/api/events/${ev.id}/holds`, { token: b, body: { seats: 1 } });
  const c = await api('POST', `/api/holds/${h.body.hold.id}/confirm`, { token: a, headers: { 'Idempotency-Key': randomUUID() } });
  assert.equal(c.status, 410);
  const bk = await rawBooks(ev.id);
  assert.equal(bk.holds + bk.conf, 1);
});

test('G3: 25 concurrent confirms with the same key -> exactly one booking, same id back', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 5);
  const u = await newUser();
  const h = (await api('POST', `/api/events/${ev.id}/holds`, { token: u, body: { seats: 3 } })).body.hold;
  const key = randomUUID();
  const rs = await Promise.all(Array.from({ length: 25 }, () => api('POST', `/api/holds/${h.id}/confirm`, { token: u, headers: { 'Idempotency-Key': key } })));
  assert.ok(rs.every((r) => [200, 201].includes(r.status)), JSON.stringify(rs.map((r) => r.status)));
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  assert.equal(new Set(rs.map((r) => r.body.booking.id)).size, 1);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM reservations WHERE event_id=$1 AND status='confirmed'`, [ev.id])).rows[0].n, 1);
  const bk = await rawBooks(ev.id);
  assert.deepEqual([bk.holds, bk.conf], [0, 3]);
  // later retry, after TTL would have passed, still returns the stored booking
  await sleep(2200);
  const again = await api('POST', `/api/holds/${h.id}/confirm`, { token: u, headers: { 'Idempotency-Key': key } });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
});

test('G3: missing key -> 400; same key on another hold -> 409; new key on confirmed hold -> 409', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 5);
  const u = await newUser();
  const h1 = (await api('POST', `/api/events/${ev.id}/holds`, { token: u, body: { seats: 1 } })).body.hold;
  const h2 = (await api('POST', `/api/events/${ev.id}/holds`, { token: u, body: { seats: 1 } })).body.hold;
  assert.equal((await api('POST', `/api/holds/${h1.id}/confirm`, { token: u })).status, 400);
  const key = randomUUID();
  assert.equal((await api('POST', `/api/holds/${h1.id}/confirm`, { token: u, headers: { 'Idempotency-Key': key } })).status, 201);
  assert.equal((await api('POST', `/api/holds/${h2.id}/confirm`, { token: u, headers: { 'Idempotency-Key': key } })).status, 409);
  assert.equal((await api('POST', `/api/holds/${h1.id}/confirm`, { token: u, headers: { 'Idempotency-Key': randomUUID() } })).status, 409);
});

test('G4: other users get 403 on confirm and cancel; nothing changes', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 5);
  const owner = await newUser(); const thief = await newUser();
  const h = (await api('POST', `/api/events/${ev.id}/holds`, { token: owner, body: { seats: 2 } })).body.hold;
  assert.equal((await api('POST', `/api/holds/${h.id}/confirm`, { token: thief, headers: { 'Idempotency-Key': randomUUID() } })).status, 403);
  assert.equal((await api('POST', `/api/reservations/${h.id}/cancel`, { token: thief })).status, 403);
  assert.equal((await pool.query('SELECT status FROM reservations WHERE id=$1', [h.id])).rows[0].status, 'held');
  assert.equal((await api('POST', `/api/holds/${h.id}/confirm`, { token: owner, headers: { 'Idempotency-Key': randomUUID() } })).status, 201);
  assert.equal((await api('POST', `/api/reservations/${h.id}/cancel`, { token: thief })).status, 403);
  assert.equal((await api('GET', '/api/me/reservations', { token: thief })).body.reservations.length, 0);
  assert.equal((await api('POST', `/api/holds/999999/confirm`, { token: thief, headers: { 'Idempotency-Key': 'x' } })).status, 404);
});

test('cancel hold and cancel booking both return seats; cancel is idempotent', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 4);
  const u = await newUser();
  const h = (await api('POST', `/api/events/${ev.id}/holds`, { token: u, body: { seats: 2 } })).body.hold;
  const b = (await api('POST', `/api/events/${ev.id}/holds`, { token: u, body: { seats: 2 } })).body.hold;
  await api('POST', `/api/holds/${b.id}/confirm`, { token: u, headers: { 'Idempotency-Key': randomUUID() } });
  assert.equal((await api('GET', `/api/events/${ev.id}`, { token: u })).body.event.available, 0);
  assert.equal((await api('POST', `/api/reservations/${h.id}/cancel`, { token: u })).status, 200);
  assert.equal((await api('GET', `/api/events/${ev.id}`, { token: u })).body.event.available, 2);
  assert.equal((await api('POST', `/api/reservations/${b.id}/cancel`, { token: u })).status, 200);
  assert.equal((await api('POST', `/api/reservations/${b.id}/cancel`, { token: u })).status, 200);
  assert.equal((await api('GET', `/api/events/${ev.id}`, { token: u })).body.event.available, 4);
});

test('validation: bad seat counts, bad capacity, unknown event', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 5);
  for (const seats of [0, -1, 1.5, '2', 11, null]) {
    assert.equal((await api('POST', `/api/events/${ev.id}/holds`, { token: org, body: { seats } })).status, 400, String(seats));
  }
  for (const capacity of [0, -5, 2.5, '10', null]) {
    assert.equal((await api('POST', '/api/events', { token: org, body: { name: 'x', capacity } })).status, 400, String(capacity));
  }
  assert.equal((await api('POST', `/api/events/99999/holds`, { token: org, body: { seats: 1 } })).status, 404);
});

test('G5: chaos - random holds/confirms/cancels in parallel; books reconcile exactly', async () => {
  const org = await newUser('org');
  const ev = await newEvent(org, 30);
  const users = await Promise.all(Array.from({ length: 30 }, () => newUser()));
  const worker = async (t, i) => {
    for (let k = 0; k < 6; k++) {
      const h = await api('POST', `/api/events/${ev.id}/holds`, { token: t, body: { seats: 1 + ((i + k) % 3) } });
      if (h.status !== 201) continue;
      const roll = (i * 7 + k * 3) % 4;
      if (roll === 0) await api('POST', `/api/reservations/${h.body.hold.id}/cancel`, { token: t });
      else if (roll === 1 || roll === 2) {
        const c = await api('POST', `/api/holds/${h.body.hold.id}/confirm`, { token: t, headers: { 'Idempotency-Key': randomUUID() } });
        if (roll === 2 && c.status === 201) await api('POST', `/api/reservations/${c.body.booking.id}/cancel`, { token: t });
      }
    }
  };
  await Promise.all(users.map(worker));
  const b = await rawBooks(ev.id);
  assert.ok(b.holds + b.conf <= b.capacity);
  const api1 = (await api('GET', `/api/events/${ev.id}`, { token: org })).body.event;
  assert.equal(api1.available, b.capacity - b.holds - b.conf);
  assert.equal(api1.active_holds, b.holds);
  assert.equal(api1.confirmed_bookings, b.conf);
  const rec = (await api('GET', '/api/reconcile', { token: org })).body;
  assert.equal(rec.ok, true);
  await sleep(2300); await sweepExpired();
  const after = await rawBooks(ev.id);
  assert.equal(after.holds, 0);
  assert.equal(after.conf, b.conf);
});
