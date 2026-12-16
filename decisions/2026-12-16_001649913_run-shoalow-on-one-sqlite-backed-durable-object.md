+++
schema_version = 1
id = "01M9Y3AZ7S9CE6RHN2GBHDA8KX"
title = "Run Shoalow on one SQLite-backed Durable Object"
date = "2026-12-16"
status = "accepted"
tags = ["deployment", "persistence", "cloudflare"]
supersedes = ["01M3PTW17N94KRSJX7NC5B3ASJ"]
superseded_by = []
depends_on = []
related_to = ["01M3Y3MEAZJ5RSN68TDB4XZ4TW", "01M3Y7XVNJKZ8TSGMK99CNNTEA", "01M3PTW16TY5KP5C69JVMNDE74"]
+++
## Decision

Run Shoalow as one Cloudflare Worker named `shoalow`. A single Durable Object with its own SQLite
database holds every table, all WebSocket connections and the statistics. The Worker serves the
built client, checks requests and adds the security headers. The Worker shares the rules, room logic,
limits and statistics with the Fly.io server. It handles connections and database access in
`apps/worker`.

- Connections use the WebSocket Hibernation API. Cloudflare answers the browser's heartbeat, so
  the object can sleep while people think.
- Every accepted move is saved as a room snapshot plus a log entry in one transaction, as before.
  Rooms are read from the database when needed instead of all at startup.
- Bot moves use timers, which keep the object awake until the bot has moved. One alarm closes
  silent connections and deletes tables without play for 30 days.
- The Fly.io server stays in the repository for rollback. Niklas chose to keep the Fly volume
  and redirect old links, so the volume and short machine starts still incur charges.

## Context

On 2026-12-16 Niklas asked to move Shoalow from Fly.io to Cloudflare to reduce hosting costs.
We chose one SQLite-backed Durable Object for the current traffic. On Fly.io the first visitor
waited for a stopped machine to start, and the volume costs money while nobody plays.

### Alternatives considered

- **One Durable Object per table** is Cloudflare's usual pattern and would spread load. It also
  needs a second object for the statistics, the table limit and the limits per address. One object
  keeps the existing single-server design and is enough for this traffic.
- **D1 for storage** would add a network round trip to every move and still need a Durable Object
  for the connections.
- **Alarms for bot moves** would survive every restart, but each one writes another database row.
  Rows written are the tightest allowance of the free plan. A lost timer is set again when someone
  is connected and the object wakes.
- **Static assets without the Worker** would cost no Worker requests. The security headers would
  then live in two places, and an asset missing after a deployment could be cached under the wrong
  content.

## Consequences

- All tables share one object's CPU and draw from the account's allowances. A move writes a
  snapshot and a log entry. Statistics and cleanup add more writes. If traffic outgrows this, split by table code.
- Sleeping clears what is only in memory. Rate limits that have not refilled keep the object
  awake, so quiet moments do not reset them. Cloudflare can still drop an idle object after a minute or two
  without connections. That resets the limits early.
- The exact heartbeat message no longer counts towards the message limit, and there is no limit on
  data waiting for a slow reader.
- Stored logs are off, because they would include the seat tokens in connection URLs.
- After a failed save, the object stays awake and retries every ten seconds.
- Seats and anonymous player IDs belong to a web address, so they do not follow players to the new
  one. Cumulative statistics can be imported once through a route that exists only while a secret
  is set. See `docs/cloudflare.md`.
- `apps/worker/test` runs the deployed configuration in workerd and covers complete games,
  restarts, hibernation, limits, silent connections, failed saves and the import.
