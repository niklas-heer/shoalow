import { DurableObject } from "cloudflare:workers";
import {
  BOT_SPEED_FACTOR,
  type ClientMessage,
  eventsFor,
  type GameEvent,
  parseClientMessage,
  type ServerMessage,
} from "@shoalow/game";
import { error, json, newRoomCode, readBody, tooMany } from "@shoalow/server/http";
import { clientKey, DEFAULT_LIMITS, type Limits, RateLimiter } from "@shoalow/server/limits";
import { Room } from "@shoalow/server/room";
import { StatsBook } from "@shoalow/server/stats";
import type { Env } from "./env.ts";
import type { ImportResult, StatsExport } from "./stats-export.ts";
import { Store } from "./store.ts";

/** Kept on each WebSocket by the runtime, so it survives hibernation. Null once the server let go. */
interface ConnData {
  id: string;
  code: string;
  token: string;
  /** Rate-limit key of the client address. */
  client: string;
  strikes: number;
  opened: number;
  /** When the last message other than a heartbeat arrived. */
  heard: number;
}

interface Conn {
  ws: WebSocket;
  data: ConnData;
}

/** Close code for a connection that gave way to a newer one for the same seat. */
const REPLACED_CLOSE_CODE = 4001;
const DAY_MS = 24 * 60 * 60 * 1000;
const IDLE_ROOM_MS = 30 * DAY_MS;
/** A connection silent for this long is gone; browsers send a heartbeat every 25 seconds. */
const IDLE_CONN_MS = 70 * 1000;
const PRUNE_MS = 10 * 1000;
const RETRY_SAVE_MS = 10 * 1000;
const MAX_MESSAGE_BYTES = 4 * 1024;
/** Above this size there are no new tables and no message log; running games still save. */
const MAX_DB_BYTES = 400 * 1024 * 1024;

/**
 * The game server: every table, its WebSockets and the statistics, in one Durable Object.
 *
 * Rooms are read from SQLite when someone needs them and saved on every change, so the runtime
 * may hibernate this object between messages and wake it with the connections still open. A
 * pending timer keeps it awake: bot moves, a save to retry, and rate limits that have not
 * refilled yet. One alarm covers what must happen even after hibernation.
 */
export class GameServer extends DurableObject<Env> {
  private readonly limits: Limits;
  private readonly botDelayMs: number;
  private readonly idleConnMs: number;
  private readonly store: Store;
  private statsBook: StatsBook | null = null;
  /** Rooms in use. Others stay in the database until needed. */
  private readonly rooms = new Map<string, Room>();
  private readonly conns = new Map<string, Conn>();
  private readonly connsByRoom = new Map<string, Set<Conn>>();
  private readonly connsByClient = new Map<string, number>();
  private readonly botTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The snapshot last written per room in use; an identical one is not written or broadcast again. */
  private readonly lastSaved = new Map<string, string>();
  /** Rooms whose last save failed. */
  private readonly unsaved = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the alarm set by this instance fires, if it set one. */
  private alarmAt: number | null = null;
  private readonly limiters;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.limits = { ...DEFAULT_LIMITS, ...(env.LIMITS ? (JSON.parse(env.LIMITS) as Partial<Limits>) : {}) };
    this.botDelayMs = Number(env.BOT_DELAY_MS ?? 1400);
    this.idleConnMs = Number(env.IDLE_CONN_MS ?? IDLE_CONN_MS);
    this.store = new Store(ctx.storage);
    this.limiters = {
      createRoom: new RateLimiter(this.limits.createRoom),
      joinRoom: new RateLimiter(this.limits.joinRoom),
      lookupRoom: new RateLimiter(this.limits.lookupRoom),
      connect: new RateLimiter(this.limits.connect),
      stats: new RateLimiter(this.limits.stats),
      messages: new RateLimiter(this.limits.messages),
    };
    // The browser's heartbeat, byte for byte: the runtime answers it without waking this object.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(
        JSON.stringify({ t: "ping" } satisfies ClientMessage),
        JSON.stringify({ t: "pong" } satisfies ServerMessage),
      ),
    );
    for (const ws of ctx.getWebSockets()) {
      const data = ws.deserializeAttachment() as ConnData | null;
      if (data && ws.readyState === WebSocket.OPEN) this.track({ ws, data });
    }
    for (const code of this.connsByRoom.keys()) {
      const room = this.room(code);
      if (room) this.scheduleBots(room);
    }
    console.log(`game server awake with ${this.conns.size} open connections`);
  }

  // ---------------------------------------------------------------- HTTP

  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const client = clientKey(req.headers.get(this.env.CLIENT_IP_HEADER ?? "cf-connecting-ip"));

    if (path === "/ws") return this.openSocket(req, url, client);

    if (path === "/api/stats" && req.method === "GET") {
      const wait = this.take("stats", client);
      if (wait) return tooMany(wait);
      return json(this.stats.view(this.live()), 200, { "Cache-Control": "no-store" });
    }

    if (path === "/api/rooms" && req.method === "POST") {
      const wait = this.take("createRoom", client);
      if (wait) return tooMany(wait);
      return this.createRoom(await readBody(req));
    }

    const match = path.match(/^\/api\/rooms\/([A-Za-z0-9]{5})(\/join)?$/);
    const joining = !!match?.[2] && req.method === "POST";
    const looking = !!match && !match[2] && req.method === "GET";
    if (!joining && !looking) return error("not found", 404);
    const wait = this.take(joining ? "joinRoom" : "lookupRoom", client);
    if (wait) return tooMany(wait);
    const code = (match?.[1] ?? "").toUpperCase();
    // Read the body first: from here on nothing may interleave with another request.
    const body = joining ? await readBody(req) : {};
    const room = this.room(code);
    if (!room) return error("no room with that code", 404);
    try {
      if (looking) {
        const token = url.searchParams.get("token");
        const seated = token === null ? {} : { seated: room.seatOf(token) !== -1 };
        return json({ code, status: room.snap.status, players: room.snap.seats.length, ...seated });
      }
      const joined = room.join(body.name);
      if ("error" in joined) return error(joined.error, 409);
      this.countPlayer(body.player);
      this.persist(room, { seat: room.seatOf(joined.token), message: { t: "join" } });
      this.broadcast(room);
      return json({ code, token: joined.token });
    } finally {
      this.release(code);
    }
  }

  private async createRoom(body: Awaited<ReturnType<typeof readBody>>): Promise<Response> {
    let code = newRoomCode();
    while (this.rooms.has(code) || this.store.has(code)) code = newRoomCode();
    const created = Room.createChecked(code, body.name, body.targetScore);
    if ("error" in created) return error(created.error, 400);
    if (this.store.bytes > MAX_DB_BYTES || !this.makeSpace()) return error("too many open rooms, try again later", 503);
    this.rooms.set(code, created.room);
    this.persist(created.room);
    this.stats.table();
    this.countPlayer(body.player);
    this.release(code);
    await this.scheduleAlarm();
    return json({ code, token: created.token });
  }

  private async openSocket(req: Request, url: URL, client: string): Promise<Response> {
    const wait = this.take("connect", client);
    if (wait) return tooMany(wait);
    if (this.conns.size >= this.limits.sockets) return error("the server is busy, try again soon", 503);
    if ((this.connsByClient.get(client) ?? 0) >= this.limits.socketsPerClient) return tooMany(30);
    const code = (url.searchParams.get("room") ?? "").toUpperCase();
    const token = url.searchParams.get("token") ?? "";
    const room = this.room(code);
    const seat = room ? room.seatOf(token) : -1;
    if (!room || seat === -1) {
      this.release(code);
      return error("unknown room or seat", 404);
    }
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      this.release(code);
      return error("expected a WebSocket upgrade", 400);
    }

    const now = Date.now();
    const pair = new WebSocketPair();
    const conn: Conn = {
      ws: pair[1],
      data: { id: crypto.randomUUID(), code, token, client, strikes: 0, opened: now, heard: now },
    };
    this.ctx.acceptWebSocket(conn.ws);
    conn.ws.serializeAttachment(conn.data);
    this.track(conn);
    // A seat with too many open connections drops its oldest.
    const same = [...(this.connsByRoom.get(code) ?? [])].filter((other) => other.data.token === token);
    same.sort((a, b) => a.data.opened - b.data.opened);
    for (const old of same
      .filter((other) => other !== conn)
      .slice(0, Math.max(0, same.length - this.limits.socketsPerSeat)))
      this.drop(old, REPLACED_CLOSE_CODE, "replaced by a newer connection");
    if (room.reclaim(seat)) this.persist(room, { seat, message: { t: "reclaim" } });
    this.broadcast(room);
    this.scheduleBots(room);
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Adds another server's statistics; the Worker has checked the token and the data. */
  importStats(data: StatsExport, apply: boolean): ImportResult | null {
    // Creating the book first fixes this server's own start date.
    void this.stats;
    const result = this.store.importStats(data, apply);
    if (result?.applied) this.statsBook = null;
    return result;
  }

  // ---------------------------------------------------------------- WebSockets

  override webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): void {
    const conn = this.connOf(ws);
    if (!conn) return;
    const { data } = conn;
    const size = typeof raw === "string" ? new TextEncoder().encode(raw).byteLength : raw.byteLength;
    if (size > MAX_MESSAGE_BYTES) {
      this.leave(conn, 1009, "message too big");
      return;
    }
    if (this.take("messages", data.id)) {
      data.strikes += 1;
      ws.serializeAttachment(data);
      if (data.strikes >= this.limits.messageStrikes) this.leave(conn, 1008, "too many messages");
      else if (data.strikes === 1) this.send(conn, { t: "error", message: "too many messages, slow down" });
      return;
    }
    data.heard = Date.now();
    ws.serializeAttachment(data);
    const msg = typeof raw === "string" ? parseClientMessage(raw) : null;
    if (!msg) {
      this.send(conn, { t: "error", message: "malformed message" });
      return;
    }
    try {
      this.onMessage(conn, msg);
    } catch (e) {
      console.error(`room ${data.code}: message ${msg.t} failed:`, e);
      this.send(conn, { t: "error", message: "something went wrong, please try again" });
    }
  }

  override webSocketClose(ws: WebSocket): void {
    const conn = this.connOf(ws);
    if (conn) this.gone(conn);
  }

  override webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws);
  }

  private connOf(ws: WebSocket): Conn | undefined {
    const data = ws.deserializeAttachment() as ConnData | null;
    return data ? this.conns.get(data.id) : undefined;
  }

  private onMessage(conn: Conn, msg: ClientMessage): void {
    if (msg.t === "ping") {
      this.send(conn, { t: "pong" });
      return;
    }
    const room = this.room(conn.data.code);
    const seat = room ? room.seatOf(conn.data.token) : -1;
    if (!room || seat === -1) {
      this.send(conn, { t: "removed" });
      this.drop(conn, 1000, "removed");
      return;
    }
    // A bot may stand in for someone who is away, not push out someone who is still here.
    if (msg.t === "takeover" && msg.bot && this.isConnected(room)(msg.seat)) {
      this.send(conn, { t: "error", message: "that player is still connected" });
      return;
    }
    const outcome = room.handle(seat, msg);
    if (!outcome.ok) {
      this.send(conn, { t: "error", message: outcome.error });
      return;
    }
    for (const token of outcome.removedTokens ?? []) {
      for (const other of [...(this.connsByRoom.get(room.code) ?? [])]) {
        if (other.data.token !== token) continue;
        this.send(other, { t: "removed" });
        this.drop(other, 1000, "removed");
      }
    }
    if (!room.snap.seats.some((s) => s.kind === "human")) {
      this.removeRoom(room.code);
      return;
    }
    if (!this.persist(room, { seat, message: msg })) return;
    this.stats.game(outcome.events);
    if (msg.t === "stopGame") this.stopBots(room.code);
    this.broadcast(room, outcome.events);
    this.scheduleBots(room);
    this.release(room.code);
  }

  private send(conn: Conn, msg: ServerMessage): void {
    try {
      conn.ws.send(JSON.stringify(msg));
    } catch {
      // Already closing; its close event or the next sweep removes it.
    }
  }

  private broadcast(room: Room, raw: GameEvent[] = []): void {
    const connected = this.isConnected(room);
    const events = eventsFor(raw, room.snap.game?.settings ?? room.snap.settings);
    for (const conn of this.connsByRoom.get(room.code) ?? []) {
      const seat = room.seatOf(conn.data.token);
      if (seat !== -1) this.send(conn, { t: "room", room: room.view(seat, connected), events });
    }
  }

  private isConnected(room: Room): (seat: number) => boolean {
    const tokens = new Set([...(this.connsByRoom.get(room.code) ?? [])].map((c) => c.data.token));
    return (seat) => tokens.has(room.snap.seats[seat]?.token ?? "");
  }

  private track(conn: Conn): void {
    const { id, code, client } = conn.data;
    this.conns.set(id, conn);
    const set = this.connsByRoom.get(code) ?? new Set();
    this.connsByRoom.set(code, set.add(conn));
    this.connsByClient.set(client, (this.connsByClient.get(client) ?? 0) + 1);
  }

  private untrack(conn: Conn): void {
    const { id, code, client } = conn.data;
    if (!this.conns.delete(id)) return;
    const set = this.connsByRoom.get(code);
    set?.delete(conn);
    if (set?.size === 0) this.connsByRoom.delete(code);
    const left = (this.connsByClient.get(client) ?? 1) - 1;
    if (left > 0) this.connsByClient.set(client, left);
    else this.connsByClient.delete(client);
  }

  /** Closes a connection from this side. Its seat counts as away at once, even if the peer never answers. */
  private drop(conn: Conn, code: number, reason: string): void {
    this.untrack(conn);
    try {
      conn.ws.serializeAttachment(null);
      conn.ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /** Drops a connection and tells the rest of the table. */
  private leave(conn: Conn, code: number, reason: string): void {
    this.drop(conn, code, reason);
    this.gone(conn);
  }

  /** A connection ended: the table shows its player as away. */
  private gone(conn: Conn): void {
    this.untrack(conn);
    const room = this.connsByRoom.has(conn.data.code) ? this.room(conn.data.code) : null;
    if (room) this.broadcast(room);
    this.release(conn.data.code);
  }

  // ---------------------------------------------------------------- rooms

  private room(code: string): Room | null {
    const known = this.rooms.get(code);
    if (known) return known;
    const snap = this.store.load(code);
    if (!snap) return null;
    const room = new Room(snap);
    this.rooms.set(code, room);
    this.lastSaved.set(code, JSON.stringify(room.snap));
    return room;
  }

  /** Lets go of a saved room that nobody is connected to and no bot is playing in. */
  private release(code: string): void {
    if (this.connsByRoom.has(code) || this.botTimers.has(code) || this.unsaved.has(code)) return;
    this.rooms.delete(code);
    this.lastSaved.delete(code);
  }

  /**
   * Saves the room and logs the message that changed it. Returns false when nothing changed.
   * After a failed write the game carries on from memory, and the timer that tries again also
   * keeps this object from hibernating, which would lose the change.
   */
  private persist(room: Room, entry?: { seat: number; message: unknown }): boolean {
    const text = JSON.stringify(room.snap);
    if (this.lastSaved.get(room.code) === text) return false;
    this.save(room, text, entry);
    return true;
  }

  private save(room: Room, text: string, entry?: { seat: number; message: unknown }): void {
    try {
      const logged = this.store.bytes > MAX_DB_BYTES ? undefined : entry;
      this.store.save(room.snap, text, logged, this.limits.logPerRoom);
      this.lastSaved.set(room.code, text);
      this.unsaved.delete(room.code);
    } catch (e) {
      console.error(`room ${room.code}: could not save: ${(e as Error).message}`);
      this.unsaved.add(room.code);
      this.retryTimer ??= setTimeout(() => {
        this.retryTimer = null;
        for (const code of [...this.unsaved]) {
          const unsaved = this.rooms.get(code);
          if (unsaved) this.save(unsaved, JSON.stringify(unsaved.snap));
          this.release(code);
        }
      }, RETRY_SAVE_MS);
    }
  }

  private removeRoom(code: string): void {
    this.forget(code);
    try {
      this.store.delete(code);
    } catch (e) {
      console.error(`room ${code}: could not delete: ${(e as Error).message}`);
    }
  }

  /** Drops a room from memory only. */
  private forget(code: string): void {
    this.stopBots(code);
    this.rooms.delete(code);
    this.lastSaved.delete(code);
    this.unsaved.delete(code);
  }

  /**
   * Makes space for a new room when the server is full: the room that nobody is connected to
   * and that has been idle longest gives way, lobbies before games. Fails if every room is
   * in use or was touched recently.
   */
  private makeSpace(): boolean {
    if (this.store.roomCount() < this.limits.rooms) return true;
    const victim = this.store
      .evictable(Date.now() - this.limits.evictAfterMs)
      .find((code) => !this.connsByRoom.has(code));
    if (!victim) return false;
    console.log(`server full: removed idle room ${victim}`);
    this.removeRoom(victim);
    return true;
  }

  private stopBots(code: string): void {
    clearTimeout(this.botTimers.get(code));
    this.botTimers.delete(code);
  }

  /** A timer is enough here: if it is lost, waking up with people at the table sets it again. */
  private scheduleBots(room: Room): void {
    if (this.botTimers.has(room.code) || room.pendingBot() === null) return;
    const opening = room.snap.game?.phase === "initialFlip";
    const delay = this.botDelayMs * BOT_SPEED_FACTOR[room.botSpeed];
    const timer = setTimeout(
      () => {
        this.botTimers.delete(room.code);
        if (this.rooms.get(room.code) !== room) return;
        try {
          this.playBot(room);
        } catch (e) {
          console.error(`room ${room.code}: bot move failed:`, e);
        }
        this.release(room.code);
      },
      opening ? delay / 3 : delay,
    );
    this.botTimers.set(room.code, timer);
  }

  private playBot(room: Room): void {
    const step = room.botStep();
    if (!step) return;
    if (!step.outcome.ok) {
      console.error(`room ${room.code}: bot at seat ${step.seat} chose an illegal move: ${step.outcome.error}`);
      return;
    }
    this.persist(room, { seat: step.seat, message: { t: "action", action: step.action, bot: true } });
    this.stats.game(step.outcome.events);
    this.broadcast(room, step.outcome.events);
    this.scheduleBots(room);
  }

  // ---------------------------------------------------------------- statistics and limits

  /** Read from the database on first use, since most wake-ups do not need it. */
  private get stats(): StatsBook {
    this.statsBook ??= new StatsBook(this.store);
    return this.statsBook;
  }

  /** Counting must never stop someone from sitting down, even when the database refuses to write. */
  private countPlayer(id: unknown): void {
    try {
      this.stats.player(id);
    } catch (e) {
      console.error(`could not count a player: ${(e as Error).message}`);
    }
  }

  /** Who is here right now: people connected, the tables they sit at, and games among those. */
  private live(): { players: number; tables: number; games: number } {
    let players = 0;
    let games = 0;
    for (const [code, set] of this.connsByRoom) {
      players += new Set([...set].map((c) => c.data.token)).size;
      if (this.room(code)?.snap.status === "playing") games += 1;
    }
    return { players, tables: this.connsByRoom.size, games };
  }

  private take(kind: keyof GameServer["limiters"], key: string): number {
    this.pruneLater();
    return this.limiters[kind].take(key);
  }

  /** Stays awake until every allowance has refilled, so hibernating cannot reset a limit early. */
  private pruneLater(): void {
    this.pruneTimer ??= setTimeout(() => {
      this.pruneTimer = null;
      for (const limiter of Object.values(this.limiters)) limiter.prune();
      if (Object.values(this.limiters).some((limiter) => limiter.size > 0)) this.pruneLater();
    }, PRUNE_MS);
  }

  // ---------------------------------------------------------------- alarm

  private lastHeard(conn: Conn): number {
    const heartbeat = this.ctx.getWebSocketAutoResponseTimestamp(conn.ws)?.getTime() ?? 0;
    return Math.max(conn.data.heard, heartbeat);
  }

  override async alarm(): Promise<void> {
    this.alarmAt = null;
    try {
      // A phone that lost its network never says goodbye; without this its seat would look taken forever.
      for (const conn of [...this.conns.values()])
        if (Date.now() - this.lastHeard(conn) >= this.idleConnMs) this.leave(conn, 1001, "connection timed out");
      const cleanupAt = this.store.cleanupAt;
      if (cleanupAt !== null && Date.now() >= cleanupAt) this.deleteIdleRooms();
    } catch (e) {
      console.error("housekeeping failed:", e);
    }
    await this.scheduleAlarm();
  }

  private deleteIdleRooms(): void {
    this.store.cleanupAt = Date.now() + DAY_MS;
    for (const code of this.store.deleteIdle(IDLE_ROOM_MS)) {
      console.log(`deleted idle room ${code}`);
      this.forget(code);
      for (const conn of [...(this.connsByRoom.get(code) ?? [])]) this.drop(conn, 1000, "room expired");
    }
    if (this.store.roomCount() === 0) this.store.cleanupAt = null;
  }

  /** Sets the alarm for whatever is due first. One that fires early only checks and sets the next. */
  private async scheduleAlarm(): Promise<void> {
    try {
      let due = this.store.cleanupAt ?? Number.POSITIVE_INFINITY;
      if (due === Number.POSITIVE_INFINITY && this.store.roomCount() > 0) {
        due = Date.now() + DAY_MS;
        this.store.cleanupAt = due;
      }
      for (const conn of this.conns.values()) due = Math.min(due, this.lastHeard(conn) + this.idleConnMs);
      if (due === Number.POSITIVE_INFINITY) return;
      // Never at once, so a problem that repeats cannot turn into a busy loop.
      due = Math.max(due, Date.now() + this.idleConnMs / 7);
      if (this.alarmAt !== null && this.alarmAt <= due) return;
      this.alarmAt = due;
      await this.ctx.storage.setAlarm(due);
    } catch (e) {
      this.alarmAt = null;
      console.error(`could not set the alarm: ${(e as Error).message}`);
    }
  }
}
