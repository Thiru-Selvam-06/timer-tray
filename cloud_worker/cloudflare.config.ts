import { bindings, defineConfig, triggers } from "@cloudflare/config/public";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "timer-tray-cloud",
    entrypoint,
    compatibilityDate: "2026-12-25",
    env: {
      MONITOR_KV: bindings.kv({
        id: "YOUR_CLOUDFLARE_KV_NAMESPACE_ID",
      }),
    },
    triggers: [
      triggers.scheduled({
        // Runs every 1 minute 24/7 on Cloudflare's edge (even when your PC is OFF!)
        schedule: "* * * * *",
      }),
    ],
  },
});
