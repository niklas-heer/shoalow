/**
 * Moves the cumulative statistics from the Fly.io server's database to the Worker.
 *
 *   bun apps/worker/scripts/stats.ts export <shoalow.sqlite> <out.json> [source name]
 *   IMPORT_TOKEN=... bun apps/worker/scripts/stats.ts import <out.json> <https://worker> [--apply]
 *
 * `export` reads a copy and never changes the database it is given. Keep the `-wal` file next to
 * the database if there is one: it holds the newest changes. `import` is a dry run without `--apply`.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkStatsExport, type ImportResult } from "../src/stats-export.ts";

function usage(): never {
  console.error("usage: stats.ts export <shoalow.sqlite> <out.json> [source] | import <out.json> <url> [--apply]");
  process.exit(2);
}

async function exportStats(path: string, out: string, source: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "shoalow-export-"));
  try {
    const copy = join(dir, "db.sqlite");
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
    const db = new Database(copy);
    const counters = db.query<{ key: string; value: number }, []>("SELECT key, value FROM counters").all();
    const players = db
      .query<{ id: string; first_seen: number; last_seen: number }, []>("SELECT id, first_seen, last_seen FROM players")
      .all();
    db.close();
    const data = checkStatsExport({
      version: 1,
      source,
      counters: Object.fromEntries(counters.map((c) => [c.key, c.value])),
      players: players.map((p) => [p.id, p.first_seen, p.last_seen]),
    });
    await Bun.write(out, `${JSON.stringify(data)}\n`);
    console.log(`Wrote ${counters.length} counters and ${players.length} players from ${source} to ${out}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function importStats(path: string, base: string, apply: boolean): Promise<void> {
  const token = process.env.IMPORT_TOKEN;
  if (!token) throw new Error("set IMPORT_TOKEN to the Worker's secret");
  const url = new URL("/api/admin/import-stats", base);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))
    throw new Error("refusing to send the token without https");
  if (apply) url.searchParams.set("apply", "1");
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: await Bun.file(path).text(),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`${url.host} answered ${res.status}: ${await res.text()}`);
  const { before, after, applied } = (await res.json()) as ImportResult;
  console.table(
    Object.fromEntries([
      ["players", { before: before.players, after: after.players }],
      ...Object.entries(after.counters).map(([key, value]) => [key, { before: before.counters[key], after: value }]),
    ]),
  );
  console.log(applied ? "Imported." : "Dry run: nothing was changed. Repeat with --apply to import.");
}

const [command, file, target, extra] = process.argv.slice(2);
if (!file || !target) usage();
try {
  if (command === "export") await exportStats(file, target, extra ?? "shoalow.fly.dev");
  else if (command === "import") await importStats(file, target, extra === "--apply");
  else usage();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
