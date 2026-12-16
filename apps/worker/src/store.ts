import { isRoomSnapshot, type RoomSnapshot } from "@shoalow/server/room";
import type { StatsStore } from "@shoalow/server/stats";
import { type ImportResult, mergeCounters, type StatsExport } from "./stats-export.ts";

/** Trim a room's message log each time it grows by this many entries. */
const TRIM_EVERY = 250;

/**
 * Persistence in the Durable Object's own SQLite: one snapshot per room plus a bounded log of
 * accepted messages. The tables avoid secondary indexes, because every index entry counts as
 * another written row towards Cloudflare's daily allowance.
 */
export class Store implements StatsStore {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY, status TEXT NOT NULL, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS log (
        code TEXT NOT NULL, id INTEGER NOT NULL, seat INTEGER NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (code, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS schedule (job TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS imports (source TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
    `);
  }

  get bytes(): number {
    return this.sql.databaseSize;
  }

  /** When idle rooms are next looked for; null while there are no rooms. */
  get cleanupAt(): number | null {
    return this.sql.exec<{ at: number }>("SELECT at FROM schedule WHERE job = 'cleanup'").toArray()[0]?.at ?? null;
  }

  set cleanupAt(at: number | null) {
    if (at === null) this.sql.exec("DELETE FROM schedule WHERE job = 'cleanup'");
    else
      this.sql.exec("INSERT INTO schedule (job, at) VALUES ('cleanup', ?1) ON CONFLICT(job) DO UPDATE SET at = ?1", at);
  }

  counters(): Map<string, number> {
    const rows = this.sql.exec<{ key: string; value: number }>("SELECT key, value FROM counters").toArray();
    return new Map(rows.map((r) => [r.key, r.value]));
  }

  setCounters(values: ReadonlyMap<string, number>): void {
    this.storage.transactionSync(() => {
      for (const [key, value] of values)
        this.sql.exec(
          "INSERT INTO counters (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
          key,
          value,
        );
    });
  }

  /** Records that an (already hashed) player played now; returns whether they are new. */
  seePlayer(id: string, now = Date.now()): boolean {
    const known = this.sql.exec("SELECT 1 FROM players WHERE id = ?", id).toArray().length > 0;
    this.sql.exec(
      "INSERT INTO players (id, first_seen, last_seen) VALUES (?1, ?2, ?2) ON CONFLICT(id) DO UPDATE SET last_seen = ?2",
      id,
      now,
    );
    return !known;
  }

  /** All players ever, and those seen since `since`. */
  playerCounts(since: number): { total: number; recent: number } {
    return this.sql
      .exec<{ total: number; recent: number }>(
        "SELECT COUNT(*) AS total, COALESCE(SUM(last_seen >= ?), 0) AS recent FROM players",
        since,
      )
      .one();
  }

  /** One room, or null when it does not exist. A row that cannot be read is reported and left alone. */
  load(code: string): RoomSnapshot | null {
    const row = this.sql.exec<{ snapshot: string }>("SELECT snapshot FROM rooms WHERE code = ?", code).toArray()[0];
    if (!row) return null;
    let snap: unknown;
    try {
      snap = JSON.parse(row.snapshot);
    } catch {
      snap = null;
    }
    if (isRoomSnapshot(snap) && snap.code === code) return snap;
    console.error(`room ${code}: unreadable snapshot left in the database, not loaded`);
    return null;
  }

  /** Whether the code is taken, even by a row that cannot be read. */
  has(code: string): boolean {
    return this.sql.exec("SELECT 1 FROM rooms WHERE code = ?", code).toArray().length > 0;
  }

  roomCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rooms").one().n;
  }

  /** Rooms untouched since `before`, in the order they should give way: lobbies first, then the oldest. */
  evictable(before: number): string[] {
    return this.sql
      .exec<{ code: string }>(
        "SELECT code FROM rooms WHERE updated_at <= ? ORDER BY status = 'lobby' DESC, updated_at",
        before,
      )
      .toArray()
      .map((r) => r.code);
  }

  /** Saves the room and, when given, the message that changed it, in one transaction. */
  save(snap: RoomSnapshot, text: string, entry: { seat: number; message: unknown } | undefined, keep: number): void {
    const now = Date.now();
    this.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO rooms (code, status, snapshot, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(code) DO UPDATE SET status = ?2, snapshot = ?3, updated_at = ?4",
        snap.code,
        snap.status,
        text,
        now,
      );
      if (!entry) return;
      const { id } = this.sql
        .exec<{ id: number }>("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM log WHERE code = ?", snap.code)
        .one();
      this.sql.exec(
        "INSERT INTO log (code, id, seat, message, at) VALUES (?, ?, ?, ?, ?)",
        snap.code,
        id,
        entry.seat,
        JSON.stringify(entry.message),
        now,
      );
      if (id % TRIM_EVERY === 0) this.sql.exec("DELETE FROM log WHERE code = ? AND id <= ?", snap.code, id - keep);
    });
  }

  delete(code: string): void {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM rooms WHERE code = ?", code);
      this.sql.exec("DELETE FROM log WHERE code = ?", code);
    });
  }

  /** Deletes rooms untouched for longer than `maxAgeMs`; returns their codes. */
  deleteIdle(maxAgeMs: number): string[] {
    const codes = this.evictable(Date.now() - maxAgeMs);
    for (const code of codes) this.delete(code);
    return codes;
  }

  /**
   * Adds another server's statistics to these, all or nothing. Returns null when that source was
   * imported before. Without `apply` it only reports what would change.
   */
  importStats(data: StatsExport, apply: boolean): ImportResult | null {
    return this.storage.transactionSync(() => {
      if (this.sql.exec("SELECT 1 FROM imports WHERE source = ?", data.source).toArray().length > 0) return null;
      const counters = this.counters();
      const merged = mergeCounters(counters, data.counters);
      const { total } = this.playerCounts(0);
      let players = total;
      for (const [id, first, last] of data.players) {
        if (this.sql.exec("SELECT 1 FROM players WHERE id = ?", id).toArray().length === 0) players += 1;
        if (!apply) continue;
        this.sql.exec(
          "INSERT INTO players (id, first_seen, last_seen) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET first_seen = MIN(first_seen, ?2), last_seen = MAX(last_seen, ?3)",
          id,
          first,
          last,
        );
      }
      if (apply) {
        this.setCounters(merged);
        this.sql.exec("INSERT INTO imports (source, at) VALUES (?, ?)", data.source, Date.now());
      }
      return {
        applied: apply,
        before: { counters: Object.fromEntries(counters), players: total },
        after: { counters: Object.fromEntries(merged), players },
      };
    });
  }
}
