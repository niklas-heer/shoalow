import { createHash, timingSafeEqual } from "node:crypto";
import { error, json, sameOrigin, securityHeaders } from "@shoalow/server/http";
import { siteOrigin } from "../../site-events.ts";
import type { Env } from "./env.ts";
import { recordEvent } from "./metrics.ts";
import { checkStatsExport } from "./stats-export.ts";

export { GameServer } from "./game-server.ts";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
const CANONICAL_PATHS: Record<string, string> = {
  "/": "/",
  "/learn": "/learn",
  "/learn/": "/learn",
  "/cards": "/cards",
  "/cards/": "/cards",
  "/whats-new": "/whats-new",
  "/whats-new/": "/whats-new",
};

/** Every table lives in this one object, placed in western Europe when it is first created. */
const game = (env: Env) => env.GAME.getByName("main", { locationHint: "weur" });

/** Reads a body up to `max` bytes; returns null when there is more. */
async function readCapped(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return null;
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of (req.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

async function serveStatic(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return error("method not allowed", 405);
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return error("bad path", 400);
  }
  if (decoded.includes("\0")) return error("bad path", 400);
  // Dotfiles are never served, even if one ends up in the build.
  const hidden = decoded.split(/[/\\]/).some((part) => part.startsWith("."));
  const asset = await env.ASSETS.fetch(hidden ? new Request(new URL("/", url), req) : req);
  const res = new Response(asset.body, asset);
  const contentType = res.headers.get("content-type") ?? "";
  // Unknown paths get the page itself, which must never be cached under an asset's name.
  const immutable = url.pathname.startsWith("/assets/") && !contentType.startsWith("text/html");
  res.headers.set("Cache-Control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
  const canonicalPath = CANONICAL_PATHS[url.pathname];
  if (canonicalPath && contentType.startsWith("text/html")) {
    res.headers.set("Link", `<${siteOrigin}${canonicalPath}>; rel="canonical"`);
  }
  return res;
}

/** Adds the old server's statistics. `?apply=1` writes them; without it, this is a dry run. */
async function importStats(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.IMPORT_TOKEN || env.IMPORT_TOKEN.length < 32 || req.method !== "POST") return error("not found", 404);
  const digest = (text: string) => createHash("sha256").update(text).digest();
  if (!timingSafeEqual(digest(req.headers.get("authorization") ?? ""), digest(`Bearer ${env.IMPORT_TOKEN}`)))
    return error("wrong token", 401);
  const body = await readCapped(req, MAX_IMPORT_BYTES);
  if (body === null) return error("too large", 413);
  let data: ReturnType<typeof checkStatsExport>;
  try {
    data = checkStatsExport(JSON.parse(body));
  } catch (e) {
    return error((e as Error).message, 400);
  }
  const result = await game(env).importStats(data, url.searchParams.get("apply") === "1");
  return result ? json(result) : error(`${data.source} was already imported`, 409);
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path.startsWith("/_events/")) return recordEvent(req, env);
  if (path === "/healthz") return new Response("ok");
  if (path === "/ws") {
    if (!sameOrigin(req)) return error("cross-site connections are not allowed", 403);
    return game(env).fetch(req);
  }
  if (path === "/api/admin/import-stats") return importStats(req, env, url);
  if (path.startsWith("/api/")) {
    if (req.method !== "POST") return game(env).fetch(req);
    if (!sameOrigin(req)) return error("cross-site requests are not allowed", 403);
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
      return error("send JSON", 415);
    const body = await readCapped(req, MAX_BODY_BYTES);
    if (body === null) return error("too large", 413);
    const headers = new Headers(req.headers);
    headers.delete("content-length");
    return game(env).fetch(url.href, { method: "POST", headers, body });
  }
  return serveStatic(req, env, url);
}

export default {
  async fetch(req, env): Promise<Response> {
    let res: Response;
    try {
      res = await route(req, env);
    } catch (e) {
      // The path only: query strings can carry seat tokens.
      console.error(`${req.method} ${URL.parse(req.url)?.pathname ?? "(bad URL)"} failed:`, e);
      res = error("something went wrong", 500);
    }
    if (res.status === 101) return res;
    // Responses from the Durable Object and the assets have fixed headers; a copy does not.
    const out = new Response(res.body, res);
    const https = URL.parse(req.url)?.protocol === "https:";
    for (const [name, value] of Object.entries(securityHeaders(req, https))) out.headers.set(name, value);
    return out;
  },
} satisfies ExportedHandler<Env>;
