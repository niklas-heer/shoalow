# Shoalow on Cloudflare Workers

Shoalow runs as one Cloudflare Worker named `shoalow`. The Worker serves the web client and passes
`/api` and `/ws` requests to a single Durable Object, a small server with its own SQLite database.
That object holds every table, every connection and the statistics.

## Cutover on 16 December 2026

[Play Shoalow](https://shoalow.nheer.io/). The old Fly address now
[redirects to Cloudflare](fly-redirect.md). No tables were open at cutover. We imported
the original counters and hashed player IDs, checked the totals against Fly, then removed
the temporary import secret. Do not import the same data again under another name.

## Two addresses for the same tables

[shoalow.nheer.io](https://shoalow.nheer.io/) and
[shoalow.niklas-heer.workers.dev](https://shoalow.niklas-heer.workers.dev/) serve the same
Worker. Players on either address can join the same table. Both use the same statistics.

Keep `workers_dev` enabled in `apps/worker/wrangler.jsonc`. Browsers store names, anonymous
player IDs and seat tokens separately for each address. Returning players can use their
original bookmark to keep their seat. On the new address they enter their name again.

The Worker points search engines to the new address with a canonical link header on
`/`, `/learn`, `/cards` and `/whats-new`. It leaves table invites out of those headers.

After verifying the new address, [update the Fly redirect](fly-redirect.md).
Before retiring `workers.dev`, check for active tables and returning players. Inactive
tables expire after 30 days. Warn players before cutting off access to old seats and
remove `legacySiteOrigin` from `apps/site-events.ts` when the address goes offline.

## Deploy

You need a Cloudflare account with a `workers.dev` subdomain. For the hosted game, the `nheer.io`
zone in the same Cloudflare account serves the custom domain `shoalow.nheer.io` defined in `routes`
in `apps/worker/wrangler.jsonc`. For a standalone deployment on another account, remove or change
`routes` in `apps/worker/wrangler.jsonc` first. SQLite-backed objects work on both free and paid plans.

```sh
mise install && mise run install
bun run --cwd apps/worker wrangler login   # or set CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID=...        # only if your login can reach several accounts
mise run deploy-check                   # bundle without uploading
COUNTER_SERVICE=off mise run deploy      # standalone deployment
```

The first deployment creates the Durable Object and its database. There are no secrets or other
resources to set up. The settings are in `apps/worker/wrangler.jsonc`.

To check a deployment, run the smoke test below. It creates a table that expires after 30 days of inactivity.

```sh
bun apps/server/scripts/smoke.ts https://shoalow.nheer.io
```

A deployment closes open connections. Browsers reconnect by themselves, and games continue from
the last saved move.

## Website activity

The hosted game counts visible page loads, practice starts, successful table creation and joins, online play, and online round and game finishes. A page reports each action once. Two players can report one game, and playing again on the same page does not add another count. The totals on the home page still come from the game server.

The browser sends an empty request with an action name. It skips automation, Do Not Track and Global Privacy Control. The Worker checks the origin and limits bursts. Only the action name reaches the private counter. Names, player IDs, table codes, moves and scores stay out of these counts. Play continues if reporting fails.

Deploy the receiving Worker with its `ShoalowMetrics` entrypoint first. Set `COUNTER_SERVICE` to its name and run `mise run deploy`. The command writes the service binding to an ignored configuration under `apps/worker/.wrangler`. Set `COUNTER_SERVICE=off` to deploy without a binding. Only the production origins in `apps/site-events.ts` (`https://shoalow.nheer.io` and, during the transition, `https://shoalow.niklas-heer.workers.dev`) report actions, and each request must match its own origin.

## Run it locally

- `mise run start-worker` builds the client and runs the Worker on port 8787.
- `mise run test-worker` tests the Worker in workerd, Cloudflare's own runtime, with the deployed
  configuration.
- `mise run e2e-worker` runs the browser tests against it.

## How it saves and sleeps

The server normally saves each move before broadcasting it. Cloudflare can then put the object to sleep
after a few quiet seconds while the connections stay open. The next move wakes it, and it reads the
tables it needs from its database. Cloudflare answers the browsers' heartbeats, so a table where
everyone is thinking costs almost nothing.

The object stays awake while a bot is about to move, a save needs a retry or a rate limit is refilling.

While people are connected, an alarm about once a minute closes connections that have been silent
for 70 seconds. The same alarm looks for tables without play for 30 days once a day.

## Limits

The limits per address are the ones in `apps/server/src/limits.ts`, the same as on Fly.io. Cloudflare
sets the address in `CF-Connecting-IP`. Two details differ.

- Cloudflare answers the browser's exact heartbeat message, so it no longer counts towards the
  message limit.
- Workers cannot see how much data waits for a slow reader, so there is no limit for that.

Check [Cloudflare’s allowances](https://developers.cloudflare.com/durable-objects/platform/pricing/)
for the account. Each move writes a snapshot and a log entry. Statistics and cleanup also use
writes. If a save fails, the game continues from memory and retries every ten seconds.
An object restart before the retry succeeds can lose unsaved moves.

## Logs

Stored logs are off in `wrangler.jsonc`. They would include request URLs, and connection URLs carry
seat tokens. To watch errors live, run `bun run --cwd apps/worker wrangler tail`.

## Move the statistics from Fly.io

This adds the old server's totals and its anonymous player IDs to the new ones. You can do it
before or after people play on the new address. Tables stay behind. Browsers keep seats per
address, so players could not rejoin their old tables on the new site.

1. Make sure nobody can play on the old server any more, so that the copy is complete.
2. Copy `/data/shoalow.sqlite` from the Fly volume, and `/data/shoalow.sqlite-wal` too if it
   exists. Keep both in the same folder. The second file holds the newest changes.
3. Export the statistics. The command works on a copy and checks every value.

   ```sh
   mise run stats export path/to/shoalow.sqlite .data/stats.json
   ```

4. Open the import with a temporary secret.

   ```sh
   export IMPORT_TOKEN="$(openssl rand -hex 32)"
   printf %s "$IMPORT_TOKEN" | bun run --cwd apps/worker wrangler secret put IMPORT_TOKEN
   ```

5. Compare the numbers in the dry run, then import them.

   ```sh
   mise run stats import .data/stats.json https://shoalow.nheer.io
   mise run stats import .data/stats.json https://shoalow.nheer.io --apply
   ```

6. Disable the import and clear the token. Keep the backup private.

   ```sh
   bun run --cwd apps/worker wrangler secret delete IMPORT_TOKEN
   unset IMPORT_TOKEN
   ```

The import either adds everything or nothing. The server remembers the source, so importing it a
second time is refused. While `IMPORT_TOKEN` is unset, the import address answers 404.

Player IDs are kept per address too. Someone who played on the old address counts as a new player
on the new one.

## Go back to Fly.io

The previous server is unchanged in `apps/server`, with its `Dockerfile` and `fly.toml`.
`mise run deploy-fly` deploys it, and its volume still has the games from before the move. Games
and statistics from Cloudflare do not go back with it.
