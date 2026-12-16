import { defineConfig, devices } from "@playwright/test";

const PORT = 4317;
const DATA = "../../.data/e2e";

/** `E2E_SERVER=worker` plays against the Cloudflare Worker in workerd instead of the Bun server. */
const worker = process.env.E2E_SERVER === "worker";
const server = worker
  ? {
      command: [
        `rm -rf ${DATA} && node ../worker/node_modules/wrangler/bin/wrangler.js dev -c ../worker/wrangler.jsonc`,
        `--infer-origin-from-routes=false --ip 127.0.0.1 --port ${PORT} --inspector-port 0 --persist-to ${DATA} --var BOT_DELAY_MS:40`,
        "--show-interactive-dev-session=false",
      ].join(" "),
      env: { WRANGLER_SEND_METRICS: "false" },
    }
  : {
      command: `rm -rf ${DATA} && bun ../server/src/main.ts`,
      // CI runs the browsers in a container as root; the server only accepts that when told to.
      env: { PORT: String(PORT), STATIC_DIR: "dist", DATA_DIR: DATA, BOT_DELAY_MS: "40", ALLOW_ROOT: "1" },
    };

export default defineConfig({
  testDir: "e2e",
  timeout: 120_000,
  fullyParallel: false,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] }, testIgnore: /mobile/ },
    // Safari on iPhone and iPad, in both orientations.
    { name: "iphone", use: { ...devices["iPhone 15"] }, testMatch: /mobile/ },
    { name: "iphone-landscape", use: { ...devices["iPhone 15 landscape"] }, testMatch: /mobile/ },
    { name: "ipad", use: { ...devices["iPad (gen 7)"] }, testMatch: /mobile/ },
    { name: "ipad-landscape", use: { ...devices["iPad (gen 7) landscape"] }, testMatch: /mobile/ },
  ],
  webServer: {
    ...server,
    url: `http://127.0.0.1:${PORT}/healthz`,
    reuseExistingServer: false,
  },
});
