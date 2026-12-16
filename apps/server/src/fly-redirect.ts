import { leaveRoot } from "./privileges.ts";

/** Keep old bookmarks working without running a second game or forwarding seat tokens. */
export function redirect(req: Request): Response {
  const { pathname } = new URL(req.url);
  if (pathname === "/healthz") return new Response("ok");
  if (
    (req.method !== "GET" && req.method !== "HEAD") ||
    pathname === "/ws" ||
    (pathname.startsWith("/api/") && pathname !== "/api/stats")
  ) {
    return Response.json({ error: "Shoalow has moved. Reload to play on the new site." }, { status: 410 });
  }
  const target = new URL("https://shoalow.niklas-heer.workers.dev");
  target.pathname = pathname;
  return new Response(null, {
    status: 307,
    headers: { Location: target.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

if (import.meta.main) {
  console.log(leaveRoot(process.env, process.env.DATA_DIR ?? "/data"));
  Bun.serve({ port: Number(process.env.PORT ?? 8080), fetch: redirect });
}
