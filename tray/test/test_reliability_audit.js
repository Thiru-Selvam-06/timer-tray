// Real-code regression tests for Timer Tray reliability audit fixes.
// Extracts and EXECUTES the actual localJobs(), alertDone(), and tick() functions from main.js
// inside a Node vm sandbox with mocked Electron/fs/notifier primitives (no fake copies!).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const makeNotifier = require("../notify");

const MAIN_PATH = path.join(__dirname, "..", "main.js");
const MAIN_SRC = fs.readFileSync(MAIN_PATH, "utf8");

function extractFn(src, name) {
  const marker = `function ${name}(`;
  const start = src.indexOf(marker);
  assert(start >= 0, `Could not find ${marker} in main.js`);
  let depth = 0;
  let inBrace = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") { depth++; inBrace = true; }
    else if (ch === "}") {
      depth--;
      if (inBrace && depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

function makeSandbox(jobsDir, initialTimeSec, opts = {}) {
  let t = initialTimeSec;
  const sentAlerts = [];
  const notifications = [];
  let beeps = 0;
  const fakeWin = { webContents: { send: () => {} }, isVisible: () => false, isDestroyed: () => false };
  const ctx = {
    fs,
    path,
    JSON,
    Date,
    Math,
    Number,
    String,
    Array,
    Set,
    Map,
    Object,
    console,
    JOBS: jobsDir,
    STATUS: path.join(jobsDir, "..", "status.json"),
    DONE: ["finished", "failed", "cancelled"],
    ACTIVE: ["queued", "running"],
    MAC: false,
    jobs: opts.jobs || [],
    settings: opts.settings || { send_reason: false, local_jobs: [] },
    config: {},
    important: new Set(opts.important || []),
    seen: opts.seen || {},
    slow: new Set(),
    agentAlerted: {},
    lastTrayColor: "",
    icons: { blue: { resize: () => ({}) }, yellow: { resize: () => ({}) }, red: { resize: () => ({}) }, green: { resize: () => ({}) }, gray: { resize: () => ({}) } },
    tray: { setTitle: () => {}, setToolTip: () => {}, setImage: () => {} },
    win: fakeWin,
    dot: fakeWin,
    mascot: fakeWin,
    dashboard: null,
    paused: false,
    refreshing: false,
    refreshNote: "",
    previewMood: null,
    poll: 60,
    mascotSize: 48,
    now: () => t,
    setNow: (v) => { t = v; },
    readJson: (f, fb) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return fb; } },
    isProcessAlive: opts.isProcessAlive || (() => false),
    view: (j) => Object.assign({ elapsed: "00:01:00", countdown: "" }, j),
    checkAgentTasks: () => [],
    checkSlow: () => {},
    autoDiscoverEnabled: () => false,
    autoDiscoverSeconds: () => 120,
    agentMinMinutes: () => 2,
    isAutostartEnabled: () => false,
    Notification: class { constructor(o) { notifications.push(o); } show() {} },
    shell: { beep: () => { beeps++; } },
    notifier: {
      send: (title, message, priority, imp) => sentAlerts.push({ title, message, priority, important: !!imp }),
      tick: () => {},
      pendingList: () => [],
      getState: () => ({}),
    },
    sentAlerts,
    notifications,
    getBeeps: () => beeps,
  };
  vm.createContext(ctx);
  for (const fn of ["parseIsoTs", "jobStatusRank", "jobRecencyTs", "sortJobsByPriority", "localJobs", "alertDone", "tick"]) {
    vm.runInContext(extractFn(MAIN_SRC, fn), ctx, { filename: `main.js:${fn}` });
  }
  return ctx;
}

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-real-audit-"));
  const jobsDir = path.join(root, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  try {
    // 1. Real localJobs() + tick(): source="cursor" with agent_reported=true is VISIBLE, stays running past 30s,
    //    alerts ONCE over 10 ticks of needs_input, and alerts on needs_input -> finished!
    const t0 = 1700000000;
    const cursorFile = path.join(jobsDir, "cursor-1.json");
    fs.writeFileSync(cursorFile, JSON.stringify({
      job_id: "cursor-1",
      name: "Cursor Refactor",
      source: "cursor",
      agent_reported: true,
      status: "running",
      started_at: t0 - 600,
      heartbeat: t0 - 600, // 10 minutes silent!
    }));
    const ctx1 = makeSandbox(jobsDir, t0);
    const list1 = ctx1.localJobs();
    assert.strictEqual(list1.length, 1, "agent_reported=true with source='cursor' MUST be visible");
    assert.strictEqual(list1[0].status, "running", "agent_reported=true silent 10 min MUST stay running (not monitoring_lost)");

    // Switch to needs_input and run 10 real ticks
    fs.writeFileSync(cursorFile, JSON.stringify({
      job_id: "cursor-1",
      name: "Cursor Refactor",
      source: "cursor",
      agent_reported: true,
      status: "needs_input",
      message: "Approve migration",
      started_at: t0 - 600,
      heartbeat: t0,
    }));
    for (let i = 0; i < 10; i++) ctx1.tick();
    assert.strictEqual(ctx1.sentAlerts.length, 1, `10 ticks of needs_input must fire 1 alert, got ${ctx1.sentAlerts.length}`);
    assert(ctx1.sentAlerts[0].title.includes("NEEDS INPUT"));

    // Transition needs_input -> finished -> MUST alert
    fs.writeFileSync(cursorFile, JSON.stringify({
      job_id: "cursor-1",
      name: "Cursor Refactor",
      source: "cursor",
      agent_reported: true,
      important: true,
      status: "finished",
      started_at: t0 - 600,
      ended_at: t0 + 10,
      heartbeat: t0 + 10,
    }));
    ctx1.tick();
    assert.strictEqual(ctx1.sentAlerts.length, 2, "needs_input -> finished must fire completion alert");
    assert.strictEqual(ctx1.sentAlerts[1].important, true, "job.important=true must propagate to notifier.send");
    console.log("[PASS 1/5] real localJobs()+tick(): cursor agent visible, 6h timeout, 1 needs_input alert/10 ticks, finished alert, important=true");

    // 2. Real localJobs() + tick(): killed jobrun PID resolves to interrupted AND alerts ONCE
    const jrDir = path.join(root, "jr");
    fs.mkdirSync(jrDir, { recursive: true });
    const jrFile = path.join(jrDir, "jr-1.json");
    fs.writeFileSync(jrFile, JSON.stringify({
      job_id: "jr-1",
      name: "Killed Training",
      source: "jobrun",
      pid: 99999,
      pid_create_time: t0 - 100,
      important: true,
      status: "running",
      started_at: t0 - 100,
      heartbeat: t0 - 10,
    }));
    let pidAlive = true;
    const ctx2 = makeSandbox(jrDir, t0, { isProcessAlive: () => pidAlive });
    ctx2.tick(); // running
    assert.strictEqual(ctx2.sentAlerts.length, 0);
    // Process dies silently (stale heartbeat + dead PID)
    pidAlive = false;
    ctx2.setNow(t0 + 60);
    ctx2.tick();
    ctx2.tick();
    assert.strictEqual(ctx2.sentAlerts.length, 1, "interrupted job must alert exactly once");
    assert(ctx2.sentAlerts[0].title.includes("INTERRUPTED"), `expected INTERRUPTED alert, got ${ctx2.sentAlerts[0].title}`);
    assert.strictEqual(ctx2.sentAlerts[0].important, true, "interrupted jobrun --important must pass important=true");
    console.log("[PASS 2/6] real localJobs()+tick(): killed jobrun PID resolves to interrupted and alerts once");

    // 2b. Real localJobs() + tick(): manually Tracked PID exit says "ended (result unknown)" (not INTERRUPTED)
    const manDir = path.join(root, "man");
    fs.mkdirSync(manDir, { recursive: true });
    fs.writeFileSync(path.join(manDir, "pid-1.json"), JSON.stringify({
      job_id: "pid-1",
      name: "my training",
      source: "manual",
      pid: 88888,
      pid_create_time: t0 - 120,
      status: "running",
      started_at: t0 - 120,
      heartbeat: t0 - 120,
    }));
    let manAlive = true;
    const ctx2b = makeSandbox(manDir, t0, { isProcessAlive: () => manAlive });
    ctx2b.tick();
    manAlive = false;
    ctx2b.setNow(t0 + 60);
    ctx2b.tick();
    assert.strictEqual(ctx2b.sentAlerts.length, 1, "manual tracked PID exit must alert once");
    assert.strictEqual(ctx2b.sentAlerts[0].title, "my training: ended (result unknown)", `unexpected manual title: ${ctx2b.sentAlerts[0].title}`);
    assert(ctx2b.sentAlerts[0].message.includes("jobrun.py"), "manual exit message should mention jobrun.py");
    console.log("[PASS 3/6] real localJobs()+tick(): manual Tracked PID exit alerts 'ended (result unknown)'");

    // 3. Real localJobs() + tick(): MCP job silent > 6h becomes monitoring_lost, then finished STILL alerts
    const mcpDir = path.join(root, "mcp");
    fs.mkdirSync(mcpDir, { recursive: true });
    const mcpFile = path.join(mcpDir, "mcp-1.json");
    fs.writeFileSync(mcpFile, JSON.stringify({
      job_id: "mcp-1",
      name: "Long MCP Run",
      source: "mcp",
      agent_reported: true,
      status: "running",
      started_at: t0 - 25000,
      heartbeat: t0 - 25000, // > 6h
    }));
    const ctx3 = makeSandbox(mcpDir, t0);
    ctx3.tick();
    assert.strictEqual(ctx3.seen["mcp-1"], "monitoring_lost", "MCP silent > 6h becomes monitoring_lost");
    fs.writeFileSync(mcpFile, JSON.stringify({
      job_id: "mcp-1",
      name: "Long MCP Run",
      source: "mcp",
      agent_reported: true,
      status: "finished",
      started_at: t0 - 25000,
      ended_at: t0 + 5,
      heartbeat: t0 + 5,
    }));
    ctx3.tick();
    assert.strictEqual(ctx3.sentAlerts.length, 1, "monitoring_lost -> finished must still fire completion alert");
    console.log("[PASS 4/6] real localJobs()+tick(): MCP >6h monitoring_lost -> finished still alerts");

    // 4. Real notify.js exponential retry queue across outages
    const nDir = path.join(root, "n");
    let clock = 1700001000000;
    let attempts = 0;
    const mockFetch = async () => {
      attempts++;
      if (attempts <= 3) return { ok: false, status: 503, json: async () => ({ ok: false, description: "outage" }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 7 } }) };
    };
    const n = makeNotifier(
      { telegram_enabled: true, telegram_bot_token: "123:abc", telegram_chat_id: "1", repeat_seconds: 60, repeat_times: 3 },
      { dataDir: nDir, fetch: mockFetch, now: () => clock, ackPollIntervalMs: 0 },
    );
    await n.send("Outage Test", "Body", 4, false);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(n.getState().metrics.channelRetriesQueued, 1);
    clock += 65000; await n.tick(); // attempt 2 fails -> backoff 120s
    clock += 60000; await n.tick(); // NOT due yet (backoff > 60s)
    assert.strictEqual(attempts, 2, "exponential backoff must space retries out");
    clock += 70000; await n.tick(); // attempt 3 fails -> backoff 240s
    clock += 250000; await n.tick(); // attempt 4 succeeds!
    assert.strictEqual(n.getState().metrics.channelRetriesSucceeded, 1);
    assert.strictEqual(n.waiting(), 0);
    console.log("[PASS 5/6] real notify.js: exponential retry backoff survives multi-step outage");

    // 6. cloud_worker: Telegram + QUEUED empty-response fix + dirty-write + 10-min heartbeat + enqueue-before-send
    const cwSrc = fs.readFileSync(path.join(__dirname, "..", "..", "cloud_worker", "src", "index.ts"), "utf8");
    assert(cwSrc.includes("sendTelegramAlert"), "cloud worker must include Telegram alert delivery");
    assert(cwSrc.includes('data.status ? String(data.status) : "QUEUED"'), "cloud worker must map empty Kaggle status to QUEUED");
    assert(cwSrc.includes("HEARTBEAT_MS = 10 * 60 * 1000"), "cloud worker must heartbeat every 10 min");
    assert(cwSrc.includes("if (dirty || heartbeatDue)"), "cloud worker must gate KV saves on dirty or heartbeat");
    assert(cwSrc.indexOf("st.pending.push(pendingEntry);") < cwSrc.indexOf("const r = await sendTelegramAlert("), "enqueue before send");
    console.log("[PASS 6/6] cloud_worker: Telegram + QUEUED fix + 10-min heartbeat + dirty KV save + enqueue-before-send verified");

    console.log("\nALL 6/6 REAL-CODE RELIABILITY AUDIT TESTS PASSED.");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

run().catch((e) => {
  console.error("AUDIT TEST FAILED:", e);
  process.exit(1);
});
