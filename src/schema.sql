CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS events (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  capacity     INTEGER NOT NULL CHECK (capacity > 0),
  organiser_id INTEGER NOT NULL REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per hold. A hold that is confirmed becomes a booking (same row).
CREATE TABLE IF NOT EXISTS reservations (
  id           SERIAL PRIMARY KEY,
  event_id     INTEGER NOT NULL REFERENCES events(id),
  user_id      INTEGER NOT NULL REFERENCES users(id),
  seats        INTEGER NOT NULL CHECK (seats BETWEEN 1 AND 10),
  status       TEXT NOT NULL CHECK (status IN ('held','confirmed','cancelled','expired')),
  expires_at   TIMESTAMPTZ NOT NULL,
  confirm_key  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS reservations_event_status ON reservations(event_id, status);
CREATE INDEX IF NOT EXISTS reservations_user ON reservations(user_id);
-- G3: one idempotency key can only ever map to one booking per user.
CREATE UNIQUE INDEX IF NOT EXISTS reservations_user_confirm_key
  ON reservations(user_id, confirm_key) WHERE confirm_key IS NOT NULL;

-- G1 backstop. Whatever the application does, the database refuses any write that
-- would push (live holds + confirmed bookings) past capacity. It takes the event
-- row lock, so concurrent writers for one event are serialised here.
CREATE OR REPLACE FUNCTION enforce_capacity() RETURNS trigger AS $$
DECLARE
  cap   INTEGER;
  taken INTEGER;
BEGIN
  IF NEW.status = 'held' AND NEW.expires_at <= clock_timestamp() THEN RETURN NEW; END IF;
  IF NEW.status NOT IN ('held','confirmed') THEN RETURN NEW; END IF;

  SELECT capacity INTO cap FROM events WHERE id = NEW.event_id FOR UPDATE;

  SELECT COALESCE(SUM(seats), 0) INTO taken
    FROM reservations
   WHERE event_id = NEW.event_id
     AND id IS DISTINCT FROM NEW.id
     AND (status = 'confirmed' OR (status = 'held' AND expires_at > clock_timestamp()));

  IF taken + NEW.seats > cap THEN
    RAISE EXCEPTION 'capacity exceeded for event %: % taken, % requested, % capacity',
      NEW.event_id, taken, NEW.seats, cap USING ERRCODE = 'SR001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS reservations_capacity ON reservations;
CREATE TRIGGER reservations_capacity
  BEFORE INSERT OR UPDATE OF status, seats, expires_at ON reservations
  FOR EACH ROW EXECUTE FUNCTION enforce_capacity();
