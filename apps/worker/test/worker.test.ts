import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GameEvent, makeRandom, type RoomView, type Stats } from "@shoalow/game";
import { Room } from "../../server/src/room.ts";
import { StatsBook } from "../../server/src/stats.ts";
import { Store } from "../../server/src/store.ts";
import { App, Client, until } from "./harness.ts";

/**
 * The Worker and its Durable Object, running in workerd with the configuration that gets
 * deployed. Run `mise run build` first: the Worker serves the built client.
 */

const FAST = { burst: 10_000, perSecond: 10_000 };
const TOKEN = "test-import-token-0123456789-0123456789";

/** One app per group; each test uses its own client addresses and tables. */
function withApp(vars: Parameters<typeof App.start>[0]): () => App {
  let app: App | null = null;
  beforeAll(async () => {
    app = await App.start(vars);
  }, 90_000);
  afterAll(async () => {
    await app?.remove();
  }, 30_000);
  return () => app as App;
}

const statsOf = async (app: App, client = "1.1.1.1") =>
  (await (await app.get("/api/stats", {}, client)).json()) as Stats;

function assertNoHiddenValues(room: RoomView): void {
  for (const board of room.game?.boards ?? [])
    for (const card of board.cards) if (card && !card.faceUp) expect(Object.keys(card)).toEqual(["faceUp"]);
  const text = JSON.stringify(room);
  for (const secret of ["drawPile", "rng", "key", "token"]) expect(text).not.toContain(`"${secret}"`);
}

describe("playing", () => {
  const app = withApp({ LIMITS: { messages: FAST, createRoom: FAST, joinRoom: FAST, connect: FAST, stats: FAST } });

  test("two people and a bot play a complete game, and the statistics count it", async () => {
    const before = await statsOf(app());
    const ids = ["11111111-aaaa-4bbb-8ccc-000000000001", "22222222-aaaa-4bbb-8ccc-000000000002"];
    const { code, token } = await app().createRoom("1.1.1.1", { player: ids[0], targetScore: 40 });
    expect(code).toMatch(/^[A-Z2-9]{5}$/);
    const benToken = await app().join(code.toLowerCase(), "Ben", "1.1.1.1", { player: ids[1] });
    const anna = await Client.open(app(), code, token);
    const ben = await Client.open(app(), code, benToken);
    await anna.see((r) => r.seats.length === 2 && r.seats.every((s) => s.connected));
    expect((await statsOf(app())).live).toEqual({ players: 2, tables: 1, games: 0 });

    ben.send({ t: "addBot", level: "easy" });
    await until(() => ben.errors.length > 0);
    expect(ben.errors[0]).toMatch(/only the host/);
    anna.send({ t: "addBot", level: "normal" });
    await anna.see((r) => r.seats.length === 3);
    anna.autoplay = true;
    ben.autoplay = true;
    anna.send({ t: "start" });
    const final = await ben.see((r) => r.game?.phase === "gameOver", 60_000);
    for (const view of [...anna.views, ...ben.views]) assertNoHiddenValues(view);
    expect(final.game?.totals.some((t) => t >= 40)).toBe(true);
    expect(final.game?.winners.length).toBeGreaterThan(0);
    expect((await app().post(`/api/rooms/${code}/join`, { name: "Cleo" })).status).toBe(409);

    const after = await statsOf(app());
    expect(after).toMatchObject({
      players: before.players + 2,
      tables: before.tables + 1,
      gamesStarted: before.gamesStarted + 1,
      gamesFinished: before.gamesFinished + 1,
      rounds: before.rounds + (final.game?.rounds.length ?? 0),
    });
    expect(after.decks.find((d) => d.players === 3)?.deckSize).toBe(72);
    const text = JSON.stringify(after);
    for (const secret of [...ids, "Anna", "Ben", code]) expect(text).not.toContain(secret);
    anna.ws.close();
    ben.ws.close();
  }, 90_000);

  test("games, seats and statistics survive a restart", async () => {
    const { code, token } = await app().createRoom("1.1.1.1", { targetScore: 50 });
    let anna = await Client.open(app(), code, token);
    anna.send({ t: "addBot", level: "normal" });
    await anna.see((r) => r.seats.length === 2);
    anna.autoplay = true;
    anna.send({ t: "start" });
    await anna.see((r) => r.game?.phase === "turn" && (r.game?.turn ?? 0) >= 6);
    anna.autoplay = false;
    await anna.sync();
    await Bun.sleep(100);
    const before = anna.latest;
    const stats = await statsOf(app());

    await app().restart();
    expect({ ...(await statsOf(app())), live: null }).toEqual({ ...stats, live: null });
    anna = await Client.open(app(), code, token);
    const back = await anna.see(() => true);
    expect(back.game).toEqual(before?.game ?? null);
    expect(back.settings.targetScore).toBe(50);
    anna.play();
    const done = await anna.see((r) => r.game?.phase === "gameOver", 60_000);
    expect(done.game?.winners.length).toBeGreaterThan(0);
    anna.ws.close();
  }, 120_000);

  test("a bot covers for someone who is away until they return, but never pushes anyone out", async () => {
    const { code, token } = await app().createRoom();
    const benToken = await app().join(code);
    const anna = await Client.open(app(), code, token);
    let ben = await Client.open(app(), code, benToken);
    await anna.see((r) => r.seats.length === 2 && r.seats[1]?.connected === true);
    anna.send({ t: "start" });
    anna.send({ t: "takeover", seat: 1, bot: true });
    await until(() => anna.errors.length > 0);
    expect(anna.errors).toEqual(["that player is still connected"]);
    ben.ws.close();
    await anna.see((r) => r.seats[1]?.connected === false);
    anna.send({ t: "takeover", seat: 1, bot: true });
    await anna.see((r) => r.seats[1]?.takenOver === true && r.game?.boards[1]?.initialFlips === 2);
    ben = await Client.open(app(), code, benToken);
    const back = await ben.see((r) => r.seats[1]?.connected === true);
    expect(back.seats[1]?.takenOver).toBe(false);
    expect(back.you).toBe(1);
    anna.ws.close();
    ben.ws.close();
  });

  test("leaving revokes the seat everywhere, and a table without people is gone", async () => {
    const { code, token } = await app().createRoom();
    const benToken = await app().join(code);
    const anna = await Client.open(app(), code, token);
    const annaToo = await Client.open(app(), code, token);
    const ben = await Client.open(app(), code, benToken);
    anna.send({ t: "start" });
    await ben.see((r) => r.status === "playing");
    anna.send({ t: "leave" });
    await ben.see((r) => r.host === 1 && r.seats[0]?.kind === "bot");
    await until(() => anna.closed !== null && annaToo.closed !== null);
    expect([anna.removed, annaToo.removed]).toEqual([true, true]);
    expect(await (await app().get(`/api/rooms/${code}?token=${token}`)).json()).toMatchObject({ seated: false });
    expect((await app().get(`/ws?room=${code}&token=${token}`)).status).toBe(404);
    ben.send({ t: "stopGame" });
    await ben.see((r) => r.status === "lobby" && r.game === null);
    ben.send({ t: "leave" });
    await until(() => ben.closed !== null);
    expect((await app().get(`/api/rooms/${code}`)).status).toBe(404);
  });

  test("bad requests get clear errors", async () => {
    expect((await app().post("/api/rooms", { name: "   " })).status).toBe(400);
    for (const targetScore of [0, 501, 50.5, "50", null])
      expect((await app().post("/api/rooms", { name: "Anna", targetScore })).status).toBe(400);
    expect((await app().post("/api/rooms/ZZZZZ/join", { name: "Ben" })).status).toBe(404);
    expect((await app().get("/api/nothing")).status).toBe(404);
    expect((await app().get("/api/rooms", { method: "DELETE" })).status).toBe(404);
    expect((await app().post("/api/rooms", { name: "Anna", pad: "x".repeat(20_000) })).status).toBe(413);
    const { code, token } = await app().createRoom();
    expect(await (await app().get(`/api/rooms/${code}`)).json()).toEqual({ code, status: "lobby", players: 1 });
    expect((await app().get(`/ws?room=${code}&token=${token}`)).status).toBe(400);
    expect(await (await app().get("/healthz")).text()).toBe("ok");
    const anna = await Client.open(app(), code, token);
    anna.ws.send("{not json");
    anna.send({ t: "start" });
    await anna.sync();
    expect(anna.errors).toEqual(["malformed message", "add at least one more player or bot"]);
    anna.ws.close();
  });

  test("junk, binary and oversized messages never break a table", async () => {
    const { code, token } = await app().createRoom();
    const client = await Client.open(app(), code, token);
    const random = makeRandom(99);
    const fragments = ['{"t":', '"action"', ',"action":', '{"type":"swap","index":', "1e999", "null", "}", "[", '"'];
    for (let i = 0; i < 300; i++) {
      let text = "";
      for (let k = 0; k <= random() * 6; k++) text += fragments[Math.floor(random() * fragments.length)];
      client.ws.send(text);
    }
    client.ws.send(new Uint8Array([0, 159, 146, 150, 255]));
    await client.sync();
    expect(client.errors.length).toBeGreaterThan(200);
    expect(new Set(client.errors)).toEqual(new Set(["malformed message"]));
    client.ws.send(JSON.stringify({ t: "ping", pad: "🐙".repeat(1500) }));
    await until(() => client.closed !== null);
    expect(client.closed?.code).toBe(1009);
    const again = await Client.open(app(), code, token);
    expect((await again.see(() => true)).seats).toHaveLength(1);
    again.ws.close();
  });

  test("messages that change nothing are neither saved nor broadcast, and the log stays bounded", async () => {
    const { code, token } = await app().createRoom();
    const client = await Client.open(app(), code, token);
    await client.see(() => true);
    const heard = client.views.length;
    for (let i = 0; i < 10; i++) client.send({ t: "setBotSpeed", speed: "normal" });
    for (let i = 0; i < 5; i++) client.send({ t: "stopGame" });
    await client.sync();
    expect(client.views).toHaveLength(heard);
    client.send({ t: "setBotSpeed", speed: "slow" });
    await client.sync();
    client.ws.close();
    await app().stop();
    const db = app().database();
    expect(db.query("SELECT id, message FROM log WHERE code = ?").all(code)).toEqual([
      { id: 1, message: '{"t":"setBotSpeed","speed":"slow"}' },
    ]);
    db.close();
    await app().start();
  }, 60_000);
});

describe("limits", () => {
  const slow = (burst: number) => ({ burst, perSecond: 0.001 });
  const app = withApp({
    LIMITS: {
      createRoom: slow(3),
      lookupRoom: slow(5),
      stats: slow(3),
      messages: { burst: 5, perSecond: 1 },
      messageStrikes: 20,
      socketsPerClient: 4,
    },
  });

  test("floods from one address are turned away, others can still play", async () => {
    for (let i = 0; i < 3; i++) await app().createRoom("6.6.6.6");
    const refused = await app().post("/api/rooms", { name: "Spam" }, "6.6.6.6");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    // A whole IPv6 /64 counts as one address.
    for (let i = 0; i < 3; i++) await app().createRoom(`2001:db8:1:2::${i + 1}`);
    expect((await app().post("/api/rooms", { name: "Spam" }, "2001:db8:1:2::ff")).status).toBe(429);
    await app().createRoom("7.7.7.7");

    const lookups: number[] = [];
    for (let i = 0; i < 7; i++) lookups.push((await app().get("/api/rooms/ABCDE", {}, "6.6.6.6")).status);
    expect(lookups).toEqual([404, 404, 404, 404, 404, 429, 429]);
    const stats: number[] = [];
    for (let i = 0; i < 5; i++) stats.push((await app().get("/api/stats", {}, "6.6.6.6")).status);
    expect(stats).toEqual([200, 200, 200, 429, 429]);
  });

  test("a client flooding messages is warned and cut off; the table plays on", async () => {
    const { code, token } = await app().createRoom("10.0.0.1");
    const benToken = await app().join(code, "Ben", "10.0.0.2");
    const flooder = await Client.open(app(), code, token, "10.0.0.1");
    const calm = await Client.open(app(), code, benToken, "10.0.0.2");
    for (let i = 0; i < 200; i++) flooder.send({ t: "setTarget", score: 10 + i });
    await until(() => flooder.closed !== null);
    expect(flooder.closed?.code).toBe(1008);
    expect(flooder.errors).toEqual(["too many messages, slow down"]);
    const view = await calm.see((r) => r.seats[0]?.connected === false);
    expect(view.settings.targetScore).toBeLessThan(20);
    await calm.sync();
    calm.ws.close();
  });

  test("a seat keeps three connections and an address its share", async () => {
    const { code, token } = await app().createRoom("10.0.1.1");
    const tabs: Client[] = [];
    for (let i = 0; i < 4; i++) tabs.push(await Client.open(app(), code, token, "8.8.8.8"));
    await until(() => tabs[0]?.closed !== null);
    expect(tabs[0]?.closed?.code).toBe(4001);
    for (const tab of tabs.slice(1)) await tab.sync();
    const other = await app().createRoom("10.0.1.2");
    await Client.open(app(), other.code, other.token, "8.8.8.8");
    expect((await app().get(`/ws?room=${code}&token=${token}`, {}, "8.8.8.8")).status).toBe(429);
    await Client.open(app(), code, token, "9.9.9.9");
  });

  test("cross-site requests and posts that are not JSON are refused", async () => {
    const evil = { Origin: "https://evil.example" };
    const client = "10.0.2.1";
    expect((await app().post("/api/rooms", { name: "Anna" }, client, evil)).status).toBe(403);
    expect((await app().post("/api/rooms", { name: "Anna" }, client, { Origin: "null" })).status).toBe(403);
    expect((await app().post("/api/rooms", { name: "Anna" }, client, { "Content-Type": "text/plain" })).status).toBe(
      415,
    );
    const own = await app().post("/api/rooms", { name: "Anna" }, client, { Origin: app().url });
    expect(own.status).toBe(200);
    const { code, token } = own.body;
    expect((await app().post(`/api/rooms/${code}/join`, { name: "Eve" }, client, evil)).status).toBe(403);
    expect((await app().get(`/ws?room=${code}&token=${token}`, { headers: evil }, client)).status).toBe(403);
  });

  test("pages, assets and errors carry security headers, and odd paths are harmless", async () => {
    const script = readdirSync(join(import.meta.dir, "../../web/dist/assets")).find((f) => f.endsWith(".js"));
    for (const path of ["/", "/r/ABCDE", `/assets/${script}`, "/api/nothing", "/healthz"]) {
      const res = await app().get(path);
      const csp = res.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("frame-ancestors 'self' https://nheer.io");
      expect(csp).toContain(`ws://${new URL(app().url).host}`);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    }
    const page = await (await app().get("/")).text();
    expect(page).toContain(`/assets/${script}`);
    expect((await app().get(`/assets/${script}`)).headers.get("Cache-Control")).toContain("immutable");
    for (const path of ["/cards", "/.env", "/..%2fsecret.txt", "/..%5csecret.txt", "/assets/gone.js"]) {
      const res = await app().get(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-cache");
      expect(await res.text()).toBe(page);
    }
    expect((await app().get("/%E0%A4%A")).status).toBe(400);
    expect((await app().get("/a%00b")).status).toBe(400);
    expect((await app().get("/", { method: "DELETE" })).status).toBe(405);
    expect((await app().get("/", { method: "HEAD" })).status).toBe(200);
    for (const [path, canonical] of [
      ["/", "https://shoalow.nheer.io/"],
      ["/cards", "https://shoalow.nheer.io/cards"],
      ["/cards/", "https://shoalow.nheer.io/cards"],
      ["/learn", "https://shoalow.nheer.io/learn"],
      ["/whats-new", "https://shoalow.nheer.io/whats-new"],
    ] as const) {
      expect((await app().get(path)).headers.get("Link")).toBe(`<${canonical}>; rel="canonical"`);
    }
    for (const path of ["/r/ABCDE", `/assets/${script}`, "/.env", "/api/nothing", "/healthz"]) {
      expect((await app().get(path)).headers.get("Link")).toBeNull();
    }
  });

  test("without a configured token there is no statistics import", async () => {
    const res = await app().post("/api/admin/import-stats", {}, "10.0.3.1", { Authorization: "Bearer undefined" });
    expect(res.status).toBe(404);
  });
});

describe("a full server", () => {
  const app = withApp({ LIMITS: { rooms: 2, evictAfterMs: 0, createRoom: FAST } });

  test("the longest idle lobby gives way and busy tables stay", async () => {
    const busy = await app().createRoom();
    const watcher = await Client.open(app(), busy.code, busy.token);
    const idle = await app().createRoom();
    expect((await app().post("/api/rooms", { name: " " })).status).toBe(400);
    expect((await app().get(`/api/rooms/${idle.code}`)).status).toBe(200);
    const fresh = await app().createRoom();
    expect((await app().get(`/api/rooms/${idle.code}`)).status).toBe(404);
    expect((await app().get(`/api/rooms/${busy.code}`)).status).toBe(200);
    await watcher.sync();
    await Client.open(app(), fresh.code, fresh.token);
    expect((await app().post("/api/rooms", { name: "Late" })).status).toBe(503);
  });
});

describe("over time", () => {
  const app = withApp({ LIMITS: { messages: FAST, createRoom: FAST, joinRoom: FAST }, IDLE_CONN_MS: 2000 });

  test("a connection that goes silent counts as away, one with a heartbeat stays", async () => {
    const { code, token } = await app().createRoom();
    const benToken = await app().join(code);
    const anna = await Client.open(app(), code, token);
    const silent = await Client.open(app(), code, benToken);
    await anna.see((r) => r.seats[1]?.connected === true);
    const beat = setInterval(() => anna.send({ t: "ping" }), 500);
    try {
      await anna.see((r) => r.seats[1]?.connected === false);
      await until(() => silent.closed !== null);
      // The server closes with 1001, which Bun's client reports as 1000.
      expect(silent.closed?.reason).toBe("connection timed out");
      await Bun.sleep(3000);
      expect(anna.closed).toBeNull();
    } finally {
      clearInterval(beat);
      anna.ws.close();
    }
  }, 20_000);

  test("old tables are deleted, unreadable ones are left alone, failed saves are made up for", async () => {
    const old = await app().createRoom();
    const broken = await app().createRoom();
    const kept = await app().createRoom();
    await app().stop();
    const db = app().database();
    db.query("UPDATE rooms SET updated_at = ? WHERE code = ?").run(Date.now() - 31 * 24 * 3600 * 1000, old.code);
    db.query("UPDATE rooms SET snapshot = '{not json' WHERE code = ?").run(broken.code);
    db.run("UPDATE schedule SET at = 1");
    // Keep the failure active across slow Worker startups. Creating another table
    // releases the trigger only after the client has observed the failed save.
    db.run("CREATE TABLE simulated_failure AS SELECT value FROM counters WHERE key = 'tables'");
    db.run(`CREATE TRIGGER fail BEFORE UPDATE ON rooms WHEN NEW.snapshot LIKE '%"botSpeed":"slow"%'
      AND (SELECT value FROM counters WHERE key = 'tables') = (SELECT value FROM simulated_failure)
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    db.close();
    await app().start();

    const anna = await Client.open(app(), kept.code, kept.token);
    const beat = setInterval(() => anna.send({ t: "ping" }), 500);
    try {
      expect((await app().get(`/api/rooms/${broken.code}`)).status).toBe(404);
      await until(() => app().log.includes(`deleted idle room ${old.code}`));
      expect((await app().get(`/api/rooms/${old.code}`)).status).toBe(404);

      anna.send({ t: "setBotSpeed", speed: "slow" });
      await anna.see((r) => r.botSpeed === "slow");
      await until(() => app().log.includes("could not save: "));
      await app().createRoom();
      await Bun.sleep(11_000); // The retry timer runs every ten seconds.
    } finally {
      clearInterval(beat);
      anna.ws.close();
    }
    await app().stop();
    const after = app().database();
    const row = after.query<{ snapshot: string }, [string]>("SELECT snapshot FROM rooms WHERE code = ?");
    expect(JSON.parse(row.get(kept.code)?.snapshot ?? "").botSpeed).toBe("slow");
    expect(row.get(broken.code)?.snapshot).toBe("{not json");
    after.close();
    await app().start();
  }, 120_000);
});

describe("secondary writes", () => {
  const app = withApp({});

  test("a failed player count or cleanup schedule does not strand a seat", async () => {
    await statsOf(app());
    await app().stop();
    const db = app().database();
    for (const table of ["players", "schedule"]) {
      db.run(`CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    }
    db.close();
    await app().start();
    const { code, token } = await app().createRoom("1.1.1.1", { player: "11111111-aaaa-4bbb-8ccc-000000000001" });
    const guest = await app().join(code, "Ben", "1.1.1.1", { player: "22222222-aaaa-4bbb-8ccc-000000000002" });
    await until(() => app().log.includes("could not count a player") && app().log.includes("could not set the alarm"));
    await app().restart();
    for (const seat of [token, guest]) {
      const room = await app().get(`/api/rooms/${code}?token=${seat}`);
      expect(await room.json()).toMatchObject({ players: 2, seated: true });
    }
  }, 90_000);
});

describe("hibernation", () => {
  const app = withApp({ LIMITS: { createRoom: FAST }, BOT_DELAY_MS: 300 });

  test("the server sleeps while people only send heartbeats, and a move wakes it where it was", async () => {
    const { code, token } = await app().createRoom();
    const benToken = await app().join(code);
    const anna = await Client.open(app(), code, token);
    const ben = await Client.open(app(), code, benToken);
    anna.send({ t: "addBot", level: "normal" });
    anna.send({ t: "start" });
    // The bot turns over its cards, then everyone waits for Anna and Ben.
    const before = await ben.see((r) => r.game?.boards[2]?.initialFlips === 2);
    const wakes = () => app().log.split("game server awake").length - 1;
    expect(wakes()).toBe(1);
    for (let i = 0; i < 7; i++) {
      await Bun.sleep(5000);
      await anna.heartbeat();
    }
    expect(wakes()).toBe(1);

    anna.send({ t: "action", action: { type: "flip", index: 0 } });
    const after = await ben.see((r) => r.game?.boards[0]?.initialFlips === 1);
    await until(() => wakes() === 2);
    expect(app().log).toContain("game server awake with 2 open connections");
    expect(after.game?.boards[2]).toEqual(before.game?.boards[2] as never);
    expect(after.seats.map((s) => s.connected)).toEqual([true, true, true]);
    anna.autoplay = true;
    anna.play();
    ben.play();
    await ben.see((r) => (r.game?.turn ?? 0) >= 4 && r.game?.phase === "turn");
  }, 90_000);
});

describe("importing the old server's statistics", () => {
  const app = withApp({ IMPORT_TOKEN: TOKEN });

  test("needs the token, shows a dry run, adds everything once and survives a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shoalow-import-"));
    try {
      // The old server's database, written by the old server's own code.
      const path = join(dir, "shoalow.sqlite");
      const old = new Store(path);
      const book = new StatsBook(old);
      const shared = "33333333-aaaa-4bbb-8ccc-000000000003";
      book.player(shared);
      book.player("44444444-aaaa-4bbb-8ccc-000000000004");
      for (let i = 0; i < 5; i++) book.table();
      const { room } = Room.create("ABCDE", "Anna");
      room.handle(0, { t: "addBot", level: "normal" });
      const started = room.handle(0, { t: "start" });
      if (started.ok) book.game(started.events);
      book.game([
        { type: "roundEnded", round: 1, deckSize: 48, turns: 40, firstReshuffle: 30, result: { scores: [-3, 12] } },
      ] as unknown as GameEvent[]);
      const oldView = book.view({ players: 0, tables: 0, games: 0 });

      await app().createRoom("1.1.1.1", { player: shared });
      await app().createRoom("1.1.1.1", { player: "55555555-aaaa-4bbb-8ccc-000000000005" });
      const before = await statsOf(app());

      const out = join(dir, "stats.json");
      const script = join(import.meta.dir, "../scripts/stats.ts");
      const run = async (...args: string[]) => {
        const child = Bun.spawn(["bun", script, ...args], {
          env: { ...process.env, IMPORT_TOKEN: TOKEN },
          stdout: "pipe",
          stderr: "pipe",
        });
        const text = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
        return { code: await child.exited, text };
      };
      // The old database is still open here, so its newest changes are only in the -wal file.
      expect(await run("export", path, out)).toMatchObject({ code: 0 });
      old.close();

      const data = await Bun.file(out).json();
      const path2 = "/api/admin/import-stats?apply=1";
      expect((await app().post(path2, data)).status).toBe(401);
      expect((await app().post(path2, data, "1.1.1.1", { Authorization: `Bearer ${TOKEN}x` })).status).toBe(401);
      const auth = { Authorization: `Bearer ${TOKEN}` };
      for (const bad of [
        "{not json",
        { ...data, counters: { ...data.counters, tables: -1 } },
        { ...data, counters: { ...data.counters, hacked: 1 } },
        { ...data, players: [["not a hash", 1, 2]] },
      ])
        expect((await app().post(path2, bad, "1.1.1.1", auth)).status).toBe(400);

      const dry = await run("import", out, app().url);
      expect(dry.code).toBe(0);
      expect(dry.text).toContain("Dry run");
      expect(await statsOf(app())).toEqual(before);

      expect((await run("import", out, app().url, "--apply")).text).toContain("Imported.");
      const after = await statsOf(app());
      expect(after).toMatchObject({
        since: Math.min(oldView.since, before.since),
        players: 3,
        playersMonth: 3,
        tables: 7,
        gamesStarted: 1,
        rounds: 1,
        bestRound: -3,
        decks: [{ players: 2, deckSize: 48, rounds: 1, reshuffled: 1, progress: 0.75 }],
      });
      const again = await run("import", out, app().url, "--apply");
      expect(again.code).toBe(1);
      expect(again.text).toContain("already imported");
      await app().restart();
      expect(await statsOf(app())).toEqual(after);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
