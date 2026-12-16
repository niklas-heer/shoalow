# Shoalow

A browser card game for 2 to 10 players: Bun and TypeScript throughout, a pure rules engine in
`packages/game`, a Cloudflare Worker with one SQLite-backed Durable Object in `apps/worker`, and a
Svelte 5 client in `apps/web`. `apps/server` holds the room logic, limits and statistics the Worker
uses, and the previous `Bun.serve` server for Fly.io, kept for a rollback. `README.md` explains the
layout, setup and deployment.

## Checks

- `mise run check`: Biome, TypeScript, svelte-check, and all unit, simulation, server and Worker tests.
- `mise run e2e-worker`: Playwright in Chromium and WebKit against the Worker. `mise run e2e` does the
  same against the Fly.io server.
- `mise run sim`: the long seeded simulations. A failure prints the command that replays it.
- `mise run ci`: the full CI pipeline in Dagger, including a smoke test of the production image.

## Boundaries

- Views must never contain hidden information: face-down cards, the draw pile or the deck key.
  The server sends only what `viewFor` and `eventsFor` allow.
- Deploy only when asked (`mise run deploy`, see `docs/cloudflare.md`). Every table lives in one
  Durable Object. Deleting or renaming its class in `wrangler.jsonc` can delete all games.
- A change to rooms, limits or statistics affects both servers. Run both sets of tests.
- Record consequential choices with `vrdx` in `decisions/`.

## Change notes

Every change a player could notice gets a note on the What's new page, in the same commit. Use
the `updating-change-notes` skill (`.agents/skills/updating-change-notes/SKILL.md`).
