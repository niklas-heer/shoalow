import { expect, test } from "bun:test";
import { redirect } from "../src/fly-redirect.ts";

const send = (path: string, method = "GET") => redirect(new Request(`https://shoalow.fly.dev${path}`, { method }));

test("Fly keeps the health check and sends old links only to Shoalow", async () => {
  expect(await send("/healthz").text()).toBe("ok");
  for (const path of ["/", "/cards", "/whats-new", "/r/ABCDE", "/api/stats", "//other.example"]) {
    const response = send(`${path}?token=private`);
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`https://shoalow.niklas-heer.workers.dev${path}`);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  }
  expect(send("/", "HEAD").status).toBe(307);
});

test("old clients cannot send moves or seat tokens to the new game", () => {
  for (const response of [send("/ws?token=private"), send("/api/rooms/ABCDE"), send("/api/rooms", "POST")]) {
    expect(response.status).toBe(410);
    expect(response.headers.get("location")).toBeNull();
  }
});
