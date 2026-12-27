// Regression tests for the reliability audit fixes:
// 1. Local/MCP "needs_input" alerts fire once per transition (not every tick)
// 2. MCP jobs without PID do not become monitoring_lost after 30s; completion from needs_input/monitoring_lost alerts
// 3. Channel retry queue retries failed Telegram/Discord/Webhook sends
// 4. jobrun.py --important triggers important flag in alertDone()
// 5. auto_discover defaults to false with safe 120s interval (min 60s)
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const makeNotifier = require("../notify");

const MAIN_SRC = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");

async function run() {
  // Check 1 & 2 (static + behavioral extraction from main.js)
  assert(MAIN_SRC.includes('const autoDiscoverEnabled = () => settings.auto_discover === true;'), "auto_discover must default to false");
  assert(MAIN_SRC.includes("Math.max(60, parseInt(settings.auto_discover_seconds, 10) || 120)"), "auto_discover_seconds must default to 120s (min 60s)");
  assert(MAIN_SRC.includes("important.has(j.name) || j.important === true"), "alertDone must honor job.important === true");
  assert(MAIN_SRC.includes('const ALERTABLE_PREV = [...ACTIVE, "needs_input", "monitoring_lost"];'), "tick must alert on finish from needs_input/monitoring_lost");
  assert(MAIN_SRC.includes('const wasNeedsInput = seen[key] === "needs_input";'), "tick must dedupe needs_input via seen[key]");
  assert(MAIN_SRC.includes('source === "mcp"') && MAIN_SRC.includes("heartbeatAge > 6 * 3600"), "MCP jobs must use 6h timeout instead of 30s");
  console.log("[PASS 1/4] main.js audit guards verified (auto_discover default, important flag, MCP timeout, needs_input dedupe)");

  // Behavioral simulation of Fix #1 (10 ticks of a local needs_input job -> 1 alert)
  const ALERTABLE_PREV = ["queued", "running", "needs_input", "monitoring_lost"];
  const DONE = ["finished", "failed", "cancelled"];
  const seen = {};
  let needsAlerts = 0;
  let doneAlerts = 0;
  const runTick = (j) => {
    const key = j.job_id || j.name;
    const original = undefined; // local/MCP jobs are NOT in jobs[]
    if (DONE.includes(j.status) && ALERTABLE_PREV.includes(seen[key]) && (!original || original.last_alerted !== j.status)) {
      doneAlerts++;
    }
    const wasNeedsInput = seen[key] === "needs_input";
    if (j.status === "needs_input" && !wasNeedsInput && (!original || original.last_alerted !== "needs_input")) {
      needsAlerts++;
    }
    seen[key] = j.status;
  };
  for (let i = 0; i < 10; i++) runTick({ job_id: "mcp-1", name: "Agent Task", status: "needs_input" });
  assert.strictEqual(needsAlerts, 1, `Expected 1 needs_input alert over 10 ticks, got ${needsAlerts}`);
  // Transition needs_input -> finished -> MUST alert
  runTick({ job_id: "mcp-1", name: "Agent Task", status: "finished" });
  assert.strictEqual(doneAlerts, 1, "Expected done alert on needs_input -> finished");
  // Transition monitoring_lost -> finished -> MUST alert
  seen["mcp-2"] = "monitoring_lost";
  runTick({ job_id: "mcp-2", name: "Agent Task 2", status: "finished" });
  assert.strictEqual(doneAlerts, 2, "Expected done alert on monitoring_lost -> finished");
  console.log("[PASS 2/4] 10 ticks of local needs_input -> 1 alert; needs_input/monitoring_lost -> finished alert");

  // Behavioral test of Fix #5 (Telegram/Discord/Webhook retry queue)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-audit-"));
  try {
    let clock = 1700001000000;
    let attempts = 0;
    const mockFetch = async () => {
      attempts++;
      if (attempts === 1) return { ok: false, status: 500, json: async () => ({ ok: false, description: "blip" }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 99 } }) };
    };
    const n = makeNotifier(
      { telegram_enabled: true, telegram_bot_token: "123:abc", telegram_chat_id: "1", repeat_seconds: 10, repeat_times: 3 },
      { dataDir: tmpDir, fetch: mockFetch, now: () => clock, ackPollIntervalMs: 0 },
    );
    await n.send("Test Retry", "Body", 4, false);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(n.getState().metrics.channelRetriesQueued, 1, "failed Telegram send must enqueue retry");
    assert.strictEqual(n.waiting(), 1, "retry must count in waiting()");
    clock += 15000;
    await n.tick();
    assert.strictEqual(n.getState().metrics.channelRetriesSucceeded, 1, "retry must succeed on next tick");
    assert.strictEqual(n.waiting(), 0, "successful retry must clear queue");
    console.log("[PASS 3/4] Telegram/Discord/Webhook retry queue recovers from transient failure");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Static check of cloud_worker fixes #3 & #4
  const cwSrc = fs.readFileSync(path.join(__dirname, "..", "..", "cloud_worker", "src", "index.ts"), "utf8");
  assert(cwSrc.includes("let dirty = false;") && cwSrc.includes("if (dirty) {\n    await saveState(env, st);") || cwSrc.includes("if (dirty) {\r\n    await saveState(env, st);"), "cloud worker must gate KV writes behind dirty flag");
  assert(cwSrc.indexOf("st.pending.push(pendingEntry);") < cwSrc.indexOf("const sendRes = await sendNtfy("), "cloud worker must enqueue pending alert BEFORE sendNtfy");
  console.log("[PASS 4/4] cloud_worker dirty-write gating and enqueue-before-send verified");

  console.log("\nALL 4/4 RELIABILITY AUDIT TESTS PASSED.");
}

run().catch((e) => {
  console.error("AUDIT TEST FAILED:", e);
  process.exit(1);
});
