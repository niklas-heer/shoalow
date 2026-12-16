import { expect, test } from "bun:test";
import { legacySiteOrigin, siteEvents, siteOrigin } from "../../site-events.ts";
import { type CounterBindings, recordEvent } from "../src/metrics.ts";

test("the private counter only gets approved action names from this game", async () => {
  const calls: unknown[] = [];
  const keys: string[] = [];
  const env = {
    COUNTERS: {
      async record(...args: [string]) {
        calls.push(args);
        return true;
      },
    },
    EVENT_LIMIT: {
      async limit({ key }: { key: string }) {
        keys.push(key);
        return { success: true };
      },
    },
  };
  function send(
    event: string,
    extra: Record<string, string> = {},
    body?: string,
    bindings: CounterBindings = env,
    origin = siteOrigin,
  ) {
    return recordEvent(
      new Request(`${origin}/_events/${event}`, {
        method: "POST",
        headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Site-Event": "1", ...extra },
        ...(body ? { body } : {}),
      }),
      bindings,
    );
  }
  for (const event of siteEvents) expect((await send(event)).status).toBe(204);
  expect((await send("view", {}, undefined, env, legacySiteOrigin)).status).toBe(204);
  expect((await send("club-race")).status).toBe(404);
  expect((await send("view?name=Alice")).status).toBe(404);
  expect((await recordEvent(new Request(`${siteOrigin}/_events/view`), env)).status).toBe(405);
  await send("view", {}, "unexpected data");
  await send("view", { DNT: "1" });
  await send("view", { "Sec-GPC": "1" });
  await send("view", { "User-Agent": "crawler" });
  await send("view", { "Sec-Fetch-Site": "cross-site" });
  await send("view", { Origin: "https://another.example" });
  await send("view", { Origin: legacySiteOrigin }, undefined, env, siteOrigin);
  await send("view", { Origin: siteOrigin }, undefined, env, legacySiteOrigin);
  await send("view", {}, undefined, env, "https://another.example");
  await send("view", { "X-Site-Event": "0" });
  expect((await send("view", {}, undefined, {})).status).toBe(503);
  expect(
    (
      await send("view", {}, undefined, {
        ...env,
        EVENT_LIMIT: {
          async limit() {
            return { success: false };
          },
        },
      })
    ).status,
  ).toBe(429);
  expect(
    (
      await send("view", {}, undefined, {
        ...env,
        COUNTERS: {
          async record() {
            throw Error("offline");
          },
        },
      })
    ).status,
  ).toBe(503);
  expect(calls).toEqual([...siteEvents, "view"].map((event) => [event]));
  expect(keys).toEqual([...siteEvents, "view", "view"]);
});
