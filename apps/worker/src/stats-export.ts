/** Cumulative statistics taken out of the Fly.io server's database, ready to import. */
export interface StatsExport {
  version: 1;
  /** Where the numbers come from. Each source can be imported once. */
  source: string;
  counters: Record<string, number>;
  /** Hashed player IDs with when each was first and last seen. */
  players: [id: string, firstSeen: number, lastSeen: number][];
}

/** What an import did, or would do in a dry run. */
export interface ImportResult {
  applied: boolean;
  before: { counters: Record<string, number>; players: number };
  after: { counters: Record<string, number>; players: number };
}

const COUNTER_KEY =
  /^(since|tables|gamesStarted|gamesFinished|rounds|columnsCleared|reshuffles|bestRound|deck:\d{1,2}:\d{1,3}:(rounds|reshuffled|progress))$/;
const PLAYER_HASH = /^[0-9a-f]{64}$/;

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isTime = (v: unknown, now: number): v is number => isCount(v) && v > 0 && v <= now;

/** Checks an export completely before anything is written; throws with the first problem. */
export function checkStatsExport(raw: unknown, now = Date.now()): StatsExport {
  const fail = (what: string): never => {
    throw new Error(`not a statistics export: ${what}`);
  };
  if (typeof raw !== "object" || raw === null) return fail("expected an object");
  const { version, source, counters, players } = raw as Record<string, unknown>;
  if (version !== 1) return fail("unknown version");
  if (typeof source !== "string" || !/^[\w.-]{1,64}$/.test(source)) return fail("bad source");
  if (typeof counters !== "object" || counters === null || Array.isArray(counters)) return fail("bad counters");
  for (const [key, value] of Object.entries(counters)) {
    if (!COUNTER_KEY.test(key)) return fail(`unknown counter ${key.slice(0, 40)}`);
    const ok =
      key === "since" ? isTime(value, now) : key === "bestRound" ? Number.isSafeInteger(value) : isCount(value);
    if (!ok) return fail(`bad value for ${key}`);
  }
  if (!("since" in counters)) return fail("no start date");
  if (!Array.isArray(players)) return fail("bad players");
  for (const p of players) {
    if (!Array.isArray(p) || p.length !== 3 || typeof p[0] !== "string" || !PLAYER_HASH.test(p[0]))
      return fail("bad player");
    if (!isTime(p[1], now) || !isTime(p[2], now) || p[1] > p[2]) return fail("bad player dates");
  }
  if (new Set(players.map((p) => p[0])).size !== players.length) return fail("a player appears twice");
  return { version, source, counters: counters as Record<string, number>, players };
}

/** Adds up two sets of counters; the start date and best round keep the lower value. */
export function mergeCounters(a: ReadonlyMap<string, number>, b: Record<string, number>): Map<string, number> {
  const merged = new Map(a);
  for (const [key, value] of Object.entries(b)) {
    const own = merged.get(key);
    if (own === undefined) merged.set(key, value);
    else merged.set(key, key === "since" || key === "bestRound" ? Math.min(own, value) : own + value);
  }
  return merged;
}
