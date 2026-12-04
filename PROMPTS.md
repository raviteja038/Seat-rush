# PROMPTS.md - where the AI was wrong, and what I did about it

> Draft written from what actually happened while this was built with Claude. **Kittu: edit this to your own
> voice and add your own prompts and mistakes before submitting - the reviewers read it to see how *you* used the
> tool. Delete any entry that didn't happen to you.**

## Prompts I used (in order)
1. Pasted the full problem statement and asked for a complete backend + UI + tests + deploy notes.
2. (add your follow-ups here: deploy errors, UI changes, anything you re-prompted)

## Where the AI was wrong / risky, and what I did

**1. Parameter typing bug in the hold query (caught by running tests).**
The first version of the conditional `INSERT ... SELECT ... WHERE capacity - taken >= $3` used `$3` both as an
inserted value and inside a comparison. Postgres refused with `inconsistent types deduced for parameter $3` and every
hold returned 500, which cascaded into 8 failing tests. The code *looked* fine. Fix: explicit casts (`$3::int`).
Lesson: AI-written SQL has to be run against a real database, not eyeballed.

**2. "It passes" is not proof it works - tests needed teeth.**
Concurrency tests can pass for the wrong reason (e.g. requests happen to be serial). I made a throwaway copy,
removed the `FOR UPDATE` row lock and disabled the trigger, and re-ran: the G1 and G5 tests failed as they should.
Only then did I trust the green run.

**3. Design choice I made on purpose instead of accepting the first idea.**
A common AI answer is a `remaining` counter column decremented with `UPDATE ... WHERE remaining >= n`. That is valid
but needs expiry bookkeeping and can drift from reality (G5 risk). I chose to derive availability from the
reservation rows themselves (confirmed + unexpired holds), take a per-event row lock, and add a DB trigger as a
backstop so the guarantee holds even if application code is wrong.

**4. Idempotency edge cases the obvious solution misses.**
Simply "look up key, else create" races under concurrent retries. I lock the reservation row (`FOR UPDATE`) so
retries serialise, and handle: same key on a different hold (409), new key on an already-confirmed hold (409),
retry after the TTL has passed (still returns the stored booking), confirm of a lapsed hold (410).

**5. Time source.** Easy to compare expiry with the app server's clock; I use the database clock everywhere
(`clock_timestamp()`) so there is one source of truth even with several app instances.

## Things I still don't trust / would do next
- No rate limiting or per-user cap on concurrent holds (one user could hold everything for 2 minutes).
- Load-tested with 200 concurrent requests locally, not at production scale.
