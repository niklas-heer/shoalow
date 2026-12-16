import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientMessage,
  chooseAction,
  legalActions,
  makeRandom,
  type RoomView,
  type ServerMessage,
} from "@shoalow/game";

/** Runs the real Worker with its real configuration in workerd, through `wrangler dev`. */

const ROOT = join(import.meta.dir, "..");
/** Lets a test pretend to be several clients, as Cloudflare's own header does in production. */
const CLIENT = "x-test-client";

export class App {
  log = "";
  url = "";
  private child: ReturnType<typeof Bun.spawn> | null = null;
  private readonly dir = mkdtempSync(join(tmpdir(), "shoalow-worker-"));

  private constructor(private readonly vars: Record<string, string>) {}

  static async start(vars: { LIMITS?: object } & Record<string, unknown> = {}): Promise<App> {
    const app = new App(
      Object.fromEntries(
        Object.entries({ BOT_DELAY_MS: 0, CLIENT_IP_HEADER: CLIENT, ...vars }).map(([k, v]) => [
          k,
          typeof v === "object" ? JSON.stringify(v) : String(v),
        ]),
      ),
    );
    await app.start();
    return app;
  }

  async start(): Promise<void> {
    this.log = "";
    const child = Bun.spawn(
      [
        "node",
        join(ROOT, "node_modules/wrangler/bin/wrangler.js"),
        "dev",
        "--infer-origin-from-routes=false",
        ...["--ip", "127.0.0.1", "--port", "0", "--inspector-port", "0"],
        ...["--persist-to", this.dir, "--show-interactive-dev-session=false"],
        ...Object.entries(this.vars).flatMap(([k, v]) => ["--var", `${k}:${v}`]),
      ],
      {
        cwd: ROOT,
        env: { ...process.env, CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    this.child = child;
    for (const stream of [child.stdout, child.stderr])
      (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) this.log += decoder.decode(chunk, { stream: true });
      })();
    await until(() => /Ready on (http:\S+)/.test(this.log) || child.exitCode !== null, 60_000);
    const url = this.log.match(/Ready on (http:\S+)/)?.[1];
    if (!url) throw new Error(`wrangler dev did not start:\n${this.log}`);
    this.url = url.replace("localhost", "127.0.0.1");
  }

  async stop(): Promise<void> {
    this.child?.kill("SIGTERM");
    await this.child?.exited;
    this.child = null;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async remove(): Promise<void> {
    await this.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** The Durable Object's database file; open it only while the app is stopped. */
  database(): Database {
    const dir = join(this.dir, "v3/do/shoalow-GameServer");
    const file = readdirSync(dir).find((f) => /^[0-9a-f]{64}\.sqlite$/.test(f));
    if (!file) throw new Error("no database yet");
    return new Database(join(dir, file));
  }

  get(path: string, init: RequestInit = {}, client = "1.1.1.1"): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set(CLIENT, client);
    return fetch(`${this.url}${path}`, { redirect: "manual", ...init, headers });
  }

  async post(path: string, body: unknown, client = "1.1.1.1", headers: Record<string, string> = {}) {
    const res = await this.get(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
      client,
    );
    return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, string> };
  }

  async createRoom(client = "1.1.1.1", body: object = {}): Promise<{ code: string; token: string }> {
    const r = await this.post("/api/rooms", { name: "Anna", ...body }, client);
    if (r.status !== 200) throw new Error(`creating a table answered ${r.status}`);
    return { code: r.body.code as string, token: r.body.token as string };
  }

  async join(code: string, name = "Ben", client = "1.1.1.1", extra: object = {}): Promise<string> {
    const r = await this.post(`/api/rooms/${code}/join`, { name, ...extra }, client);
    if (r.status !== 200) throw new Error(`joining answered ${r.status}`);
    return r.body.token as string;
  }
}

export async function until(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

/** A WebSocket client that records everything and can play with the Normal bot's logic. */
export class Client {
  messages: ServerMessage[] = [];
  views: RoomView[] = [];
  closed: { code: number; reason: string } | null = null;
  autoplay = false;
  private acted = new Set<string>();
  private readonly random = makeRandom(7);

  private constructor(readonly ws: WebSocket) {}

  static async open(app: App, code: string, token: string, client = "1.1.1.1"): Promise<Client> {
    const url = `${app.url.replace("http", "ws")}/ws?room=${code}&token=${token}`;
    const self = new Client(new WebSocket(url, { headers: { [CLIENT]: client } } as unknown as string[]));
    self.ws.onmessage = (e) => self.receive(JSON.parse(String(e.data)) as ServerMessage);
    self.ws.onclose = (e) => {
      self.closed = { code: e.code, reason: e.reason };
    };
    await until(() => self.ws.readyState === WebSocket.OPEN || self.closed !== null);
    if (self.closed) throw new Error("socket refused");
    return self;
  }

  get latest(): RoomView | undefined {
    return this.views.at(-1);
  }

  get errors(): string[] {
    return this.messages.flatMap((m) => (m.t === "error" ? [m.message] : []));
  }

  get removed(): boolean {
    return this.messages.some((m) => m.t === "removed");
  }

  get pongs(): number {
    return this.messages.filter((m) => m.t === "pong").length;
  }

  send(msg: ClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** The browser's heartbeat, which the runtime answers without the game server. */
  async heartbeat(): Promise<void> {
    const before = this.pongs;
    this.send({ t: "ping" });
    await until(() => this.pongs > before);
  }

  /** A ping the game server itself must answer, after everything sent before it. */
  async sync(): Promise<void> {
    const before = this.pongs;
    this.ws.send('{"t":"ping","sync":true}');
    await until(() => this.pongs > before);
  }

  async see(pred: (r: RoomView) => boolean, timeoutMs = 10_000): Promise<RoomView> {
    await until(() => this.latest !== undefined && pred(this.latest), timeoutMs);
    return this.latest as RoomView;
  }

  /** Plays from the latest state on. */
  play(): void {
    this.autoplay = true;
    if (this.latest) this.move(this.latest);
  }

  private receive(msg: ServerMessage): void {
    this.messages.push(msg);
    if (msg.t !== "room") return;
    this.views.push(msg.room);
    if (this.autoplay) this.move(msg.room);
  }

  private move(room: RoomView): void {
    const g = room.game;
    if (!g) return;
    const once = (key: string, msg: ClientMessage | null) => {
      if (!msg || this.acted.has(key)) return;
      this.acted.add(key);
      this.send(msg);
    };
    if (g.phase === "roundOver") {
      if (room.you === room.host) once(`next:${g.round}`, { t: "nextRound" });
      return;
    }
    if (legalActions(g).length === 0) return;
    const action = chooseAction(g, "normal", this.random);
    once(
      `${g.round}:${g.turn}:${g.stage}:${g.current}:${g.boards[room.you]?.initialFlips}`,
      action && { t: "action", action },
    );
  }
}
