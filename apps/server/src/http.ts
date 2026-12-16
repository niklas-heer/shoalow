import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from "@shoalow/game";

/** HTTP helpers shared by the Bun server and the Cloudflare Worker, so both answer alike. */

export function newRoomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(ROOM_CODE_LENGTH));
  return [...bytes].map((b) => ROOM_CODE_ALPHABET[b % ROOM_CODE_ALPHABET.length]).join("");
}

export const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(body, { status, headers });
export const error = (message: string, status: number) => json({ error: message }, status);
export const tooMany = (retryAfter: number) =>
  json({ error: "too many requests, please wait a moment" }, 429, { "Retry-After": String(retryAfter) });

export async function readBody(
  req: Pick<Request, "json">,
): Promise<{ name?: unknown; targetScore?: unknown; player?: unknown }> {
  try {
    const body: unknown = await req.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

/** Browsers always send Origin on cross-site requests; other clients may leave it out. */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  try {
    return new URL(origin).host === req.headers.get("host");
  } catch {
    return false;
  }
}

/** Headers for every HTTP response. The page talks only to its own origin. */
export function securityHeaders(req: Request, https: boolean): Record<string, string> {
  const host = req.headers.get("host") ?? "";
  const sockets = /^[\w.:[\]-]+$/.test(host) ? ` wss://${host} ws://${host}` : "";
  const headers: Record<string, string> = {
    "Content-Security-Policy": [
      "default-src 'self'",
      "script-src 'self'",
      // Svelte sets inline styles for layout and animation.
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      `connect-src 'self'${sockets}`,
      "manifest-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
  if (https) headers["Strict-Transport-Security"] = "max-age=31536000";
  return headers;
}
