# SeatRush - limited-capacity event booking

Node 18+ / Express / PostgreSQL. Users sign up, browse events with live availability, place a short
hold (default 120 s), confirm it into a booking with an idempotency key, or cancel. A hold that is not
confirmed releases itself.

Live app:https://seat-booking-system-0jn4.onrender.com/·  Repo: https://github.com/raviteja038/Seat-rush.git

## Quick start on your computer (Windows / Mac / Linux)

1. Install Node 18+ from nodejs.org.
2. Get a Postgres database - pick ONE:
   - **Easiest, no install:** create a free project at supabase.com or neon.tech, copy its connection string
     into `DATABASE_URL` in the `.env` file (also set `PGSSL=true`).
   - **Docker:** run `docker compose up -d` (the default `.env` already matches it).
   - **Installed Postgres:** create a database called `seats` and edit `DATABASE_URL` in `.env`.
3. In this folder run `npm install` (skip if `node_modules` is already here), then `npm start`.
4. Open [http://localhost:3000](https://seat-booking-system-0jn4.onrender.com/), sign up, create an event, hold seats, confirm.

## Run it

```bash
cp .env.example .env        # fill DATABASE_URL and JWT_SECRET
npm install
npm start                   # creates tables on boot, serves UI + API on $PORT
npm test                    # needs TEST_DATABASE_URL (a throwaway Postgres DB; tables are TRUNCATED)
```

Deploy: any host that runs Node + gives you Postgres. `render.yaml` is included (Render web service +
set `DATABASE_URL` to a Supabase/Neon/Render Postgres URL). On Hostinger use a Node.js app plan and
point `DATABASE_URL` at a Postgres database. Set `NODE_ENV=production`, `JWT_SECRET`, and `PGSSL=true`
if the database needs TLS. The schema migrates itself on startup.

## API

All except signup/login need `Authorization: Bearer <token>`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/signup`, `/api/login` | accounts, returns JWT |
| POST | `/api/events` `{name, capacity}` | create event (creator = organiser) |
| GET | `/api/events`, `/api/events/:id` | list / one, with `available`, `active_holds`, `confirmed_bookings` |
| POST | `/api/events/:id/holds` `{seats: 1-10}` | hold seats; 201 with `seconds_left`, 409 if they don't fit |
| POST | `/api/holds/:id/confirm` + `Idempotency-Key` header | hold -> booking. 201 first time, 200 + `replayed:true` on retry |
| POST | `/api/reservations/:id/cancel` | cancel a hold or a booking, seats return immediately |
| GET | `/api/me/reservations` | my holds and bookings (`effective_status` accounts for lapsed TTL) |
| GET | `/api/reconcile` | recomputes every event's books and reports `ok` |

## How each guarantee is enforced

**Data model.** One `reservations` row per hold; confirming flips that same row to `confirmed`.
"Live" seats = `confirmed` rows + `held` rows whose `expires_at` is in the future. There is no separate
counter that could drift: availability is always `capacity - live seats`, computed from the rows, so
**G5** holds by construction and `/api/reconcile` plus the tests re-derive it independently from raw SQL.

**G1 No oversell - two layers, both in Postgres.**
1. The hold endpoint opens a transaction, takes `SELECT ... FROM events WHERE id=$1 FOR UPDATE`
   (a row lock that serialises every writer for that event), then runs a *single*
   `INSERT ... SELECT ... WHERE capacity - live_seats >= n`. No row inserted means "not enough seats" (409).
2. A `BEFORE INSERT/UPDATE` trigger (`enforce_capacity`) re-checks the same rule under the same lock and
   raises if it would be broken. So even a bug in the app, or someone writing SQL directly, can't oversell.
   Tests fire raw concurrent `INSERT`s that bypass the API to prove this.
Different events never block each other (the lock is per event row).

**G2 Holds release themselves.** Every capacity calculation ignores holds past `expires_at`, using the
database clock (`clock_timestamp()`), so seats are bookable again the instant the TTL passes (lazy expiry,
no job needed). A sweeper also runs every 5 s to flip lapsed holds to `expired` so statuses stay honest.
Confirming a lapsed hold returns 410, and the trigger would reject it anyway if its seats had been resold.

**G3 Confirm is idempotent.** The key is stored on the reservation row, with a unique index on
`(user_id, confirm_key)`. Confirm locks that row (`FOR UPDATE`), so concurrent retries are serialised: the
first flips it to `confirmed`, every later request with the same key sees its own key stored and returns
the same booking (`200`, `replayed: true`). Same key on a *different* hold is `409`; a new key on an already
confirmed hold is `409`. The UI keeps one key per hold across clicks and retries.

**G4 Owners only.** Confirm and cancel load the row and compare `user_id` to the token's user server-side;
mismatch is `403` and nothing is written. Unknown id is `404`.

## Tests (`test/booking.test.js`, real Postgres, real HTTP)

Last seat with 40 concurrent users (exactly 1 wins); 200 concurrent holds on 50 seats (never > 50, and
not under-sold); raw-SQL concurrent inserts rejected by the trigger; lazy expiry without the sweeper;
confirm after expiry refused; 25 parallel confirms with one key -> one booking; key misuse; ownership;
cancel returns seats; validation; a randomised parallel hold/confirm/cancel run that must reconcile exactly.
I also checked the tests have teeth: with the row lock and trigger removed the G1 and G5 tests fail.

## Decisions worth knowing

- Max 10 seats per hold; TTL via `HOLD_TTL_SECONDS`.
- Any signed-in user can create events and becomes its organiser (the spec asks for no admin role).
- Holds do not extend; there is no per-user cap on concurrent holds (a hoarding limit would be the next hardening step).
- Passwords: bcrypt. Sessions: 12 h JWT. No rate limiting yet.
