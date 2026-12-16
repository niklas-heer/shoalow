# Keeping the old Fly address

After the Cloudflare migration, the existing Fly machine serves a temporary redirect. Keep its original 1 GB volume mounted for rollback. Fly still charges for the volume and for the time the machine spends awake.

The redirect keeps the path for bookmarks and drops the query string so seat tokens stay on the original host. It answers the Fly health check locally. Old clients need to reload before they can play. The game has no shared login, so returning players enter their name again on the new domain.

## Refresh the redirect

Run these commands from the repository root with the Fly CLI signed in. Use the existing machine with the Bun image and the existing volume. Verify the destination first. Save the original machine configuration privately before changing it.

```sh
fly machines list -a shoalow
bun test apps/server/test/fly-redirect.test.ts
bun build apps/server/src/fly-redirect.ts --target=bun --outfile=.data/redirect.js
```

Set the machine's `init.exec` to `["/usr/local/bin/bun", "/app/redirect.js"]`. In its `files` array, set `guest_path` to `/app/redirect.js` and `raw_value` to the base64-encoded bundle. Keep the image, volume, services, checks and automatic stop settings unchanged. Apply the edited configuration with `fly machine update <machine-id> -a shoalow --machine-config <file>`.

Verify `/healthz` returns 200, `/cards` redirects to `https://shoalow.nheer.io/cards` with 307, and `/ws` returns 410. Use the saved configuration to undo the redirect. Restoring the previous Fly server only restores data from before the move. Keep Cloudflare as the sole game server unless you have reconciled newer games and statistics.
