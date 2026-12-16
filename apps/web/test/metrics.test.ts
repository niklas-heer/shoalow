import { expect, test } from "bun:test";
import { legacySiteOrigin, siteOrigin } from "../../site-events.ts";
import { count, countVisiblePage } from "../src/lib/metrics.ts";

test("only visible pages count, once per action and without credentials or a payload", async () => {
  const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const browser = { webdriver: false, doNotTrack: "0", globalPrivacyControl: false };
  const calls: { path: string; options: RequestInit }[] = [];
  const mocks = {
    document: page,
    location: { origin: siteOrigin },
    navigator: browser,
    fetch: async (path: string, options: RequestInit) => {
      calls.push({ path, options });
      throw new Error("offline");
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  try {
    for (const [key, value] of Object.entries(mocks))
      Object.defineProperty(globalThis, key, { configurable: true, value });
    countVisiblePage();
    expect(calls).toHaveLength(0);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    page.dispatchEvent(new Event("visibilitychange"));
    count("view");
    browser.webdriver = true;
    count("practice");
    browser.webdriver = false;
    browser.doNotTrack = "1";
    count("practice");
    browser.doNotTrack = "0";
    browser.globalPrivacyControl = true;
    count("practice");
    browser.globalPrivacyControl = false;
    mocks.location.origin = "https://elsewhere.example";
    count("practice");
    mocks.location.origin = siteOrigin;
    expect(calls).toHaveLength(1);
    count("practice");
    count("practice");
    mocks.location.origin = legacySiteOrigin;
    count("create-table");
    mocks.location.origin = siteOrigin;
    await Promise.resolve();
    expect(calls.map((c) => c.path)).toEqual(["/_events/view", "/_events/practice", "/_events/create-table"]);
    for (const { options } of calls) {
      expect(options).toMatchObject({
        method: "POST",
        credentials: "omit",
        referrerPolicy: "origin",
        redirect: "error",
        headers: { "X-Site-Event": "1" },
      });
      expect(options.body).toBeUndefined();
    }
  } finally {
    for (const key of Object.keys(mocks)) {
      const descriptor = Reflect.get(original, key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
