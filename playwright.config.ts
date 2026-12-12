import { defineConfig, devices } from "@playwright/test";

const PORT = 3100;
const BETA_PORT = 3101;
// The beta assistant talks to a local fake of OpenAI, never to the real AI service.
const FAKE_AI = { OPENAI_API_KEY: "e2e-key", OPENAI_BASE_URL: "http://127.0.0.1:4010/v1", OPENAI_MODEL: "fake" };

export default defineConfig({
  testDir: "tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "he-IL",
    timezoneId: "Asia/Jerusalem",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    { name: "tablet", use: { ...devices["Desktop Chrome"], viewport: { width: 768, height: 1024 }, hasTouch: true } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
    { name: "mobile-safari", use: { ...devices["iPhone 15"] } },
  ],
  webServer: [
    {
      command: `NEXT_DIST_DIR=.next-e2e npm run build && NEXT_DIST_DIR=.next-e2e npx next start -p ${PORT}`,
      url: `http://localhost:${PORT}/login`,
      timeout: 240_000,
      reuseExistingServer: false,
      // The assistant runs through n8n: here a local fake of the workflow, never the real service.
      env: { ...FAKE_AI, ASSISTANT_ENGINE: "n8n", N8N_ASSISTANT_URL: "http://127.0.0.1:4011/webhook/musicly-assistant", N8N_ASSISTANT_SECRET: "e2e-n8n-secret" },
    },
    {
      // The same build a second time with the beta assistant (Milestone 10), for tests/e2e/assistant.spec.ts.
      // Web servers start one after another, so the build above is finished by now.
      command: `NEXT_DIST_DIR=.next-e2e npx next start -p ${BETA_PORT}`,
      url: `http://localhost:${BETA_PORT}/login`,
      timeout: 60_000,
      reuseExistingServer: false,
      env: { ...FAKE_AI, ASSISTANT_ENGINE: "beta" },
    },
  ],
});
