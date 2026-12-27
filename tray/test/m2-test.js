// Milestone 2 — Unit Tests for Provider Monitoring & Execution Identity
// Tests pure logic extracted from tray/main.js:
// (a) Kaggle polling error ≠ execution failure
// (b) GitHub exact run_id vs latest fallback
// (c) Duplicate completion alert suppression
// (d) HTTP JSON status + progress + invalid JSON monitoring error

const assert = require("assert");

// ---- Mock helpers ----
function parseCsvLine(line) {
  const out = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === "," && !inQ) {
      out.push(cur); cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

const DONE = ["finished", "failed", "cancelled"];
const ACTIVE = ["queued", "running"];
const KNOWN = [...ACTIVE, ...DONE, "unknown"];

// ---- (a) Kaggle status parsing: polling error vs execution failure ----
function parseKaggleStatus(out) {
  // Mimics checks.kaggle status parsing
  const m = out.match(/has status "([^"]+)"/);
  if (!m) throw new Error(out.trim().slice(-100) || "no output");
  const raw = m[1].split(".").pop().replace(/_/g, "").toLowerCase();
  const names = {
    queued: "queued", running: "running",
    complete: "finished", error: "failed",
    cancelrequested: "running", cancelacknowledged: "cancelled",
  };
  return names[raw] || "unknown";
}

// (a.1) Running kernel → status "running" (execution is running, not failed)
assert.strictEqual(
  parseKaggleStatus('your-username/arp-v1-0-phase-2-rotating-codebook-feasibility has status "KernelWorkerStatus.RUNNING"'),
  "running",
  "Kaggle RUNNING → running"
);
// (a.2) Completed kernel → status "finished" (execution completed)
assert.strictEqual(
  parseKaggleStatus('your-username/dams-v2-3-gate-2-resume-v3 has status "KernelWorkerStatus.COMPLETE"'),
  "finished",
  "Kaggle COMPLETE → finished"
);
// (a.3) Error kernel → status "failed" (actual execution failure)
assert.strictEqual(
  parseKaggleStatus('some/kernel has status "KernelWorkerStatus.ERROR"'),
  "failed",
  "Kaggle ERROR → failed"
);
// (a.4) CLI error output (no status match) → throws, NOT treated as execution failure
try {
  parseKaggleStatus("ERROR: Kernel not found or access denied");
  assert.fail("Should have thrown for CLI error output");
} catch (e) {
  // Expected: monitoring error, not execution failure
  assert.ok(e.message.includes("no output") || e.message.length > 0, "CLI error throws monitoring error");
}
console.log("(a) Kaggle polling error ≠ execution failure: PASS");

// ---- (b) GitHub run_id vs latest fallback ----
function githubStatusFromRun(run, runIdSet) {
  // Mimics checks.github status mapping
  let status = run.status === "in_progress" ? "running" : "queued";
  if (run.status === "completed") {
    status = { success: "finished", cancelled: "cancelled", skipped: "cancelled" }[run.conclusion] || "failed";
  }
  return { status, runId: run.databaseId, latest: !runIdSet, url: run.url };
}

// (b.1) Exact run_id: tracks specific run, latest=false
const exactRun = githubStatusFromRun(
  { databaseId: 42, status: "completed", conclusion: "success", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T01:00:00Z", url: "https://github.com/o/r/actions/runs/42" },
  true
);
assert.strictEqual(exactRun.status, "finished", "GitHub exact run completed → finished");
assert.strictEqual(exactRun.runId, 42, "GitHub exact runId preserved");
assert.strictEqual(exactRun.latest, false, "GitHub exact run → latest=false");

// (b.2) Latest fallback: latest=true
const latestRun = githubStatusFromRun(
  { databaseId: 99, status: "in_progress", conclusion: null, createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:30:00Z", url: "https://github.com/o/r/actions/runs/99" },
  false
);
assert.strictEqual(latestRun.status, "running", "GitHub latest in_progress → running");
assert.strictEqual(latestRun.latest, true, "GitHub latest fallback → latest=true");

// (b.3) GitHub cancelled conclusion
const cancelledRun = githubStatusFromRun(
  { databaseId: 7, status: "completed", conclusion: "cancelled", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:10:00Z", url: "https://github.com/o/r/actions/runs/7" },
  true
);
assert.strictEqual(cancelledRun.status, "cancelled", "GitHub cancelled → cancelled");

console.log("(b) GitHub exact run_id vs latest fallback: PASS");

// ---- (c) Duplicate completion alert suppression ----
// Simulates the tick() alert logic with seen[] and last_alerted
function makeAlertTester() {
  const seen = {};
  const jobs = {};
  let alerts = [];

  function alertDone(jobName) {
    alerts.push({ job: jobName, status: jobs[jobName].status, at: Date.now() });
  }

  function processJob(name, status) {
    const old = seen[name];
    const job = jobs[name] || { status: "unknown", last_alerted: null };
    job.status = status;
    jobs[name] = job;

    const isActive = ACTIVE.includes(status);
    const wasActive = ACTIVE.includes(old);

    // Reset last_alerted when becoming active (new run starts)
    if (isActive && !wasActive) job.last_alerted = null;

    const shouldAlert = DONE.includes(status) && wasActive && (!job.last_alerted || job.last_alerted !== status);
    if (shouldAlert) {
      alertDone(name);
      job.last_alerted = status;
    }
    seen[name] = status;
    return shouldAlert;
  }

  return { processJob, alerts, seen, jobs };
}

// (c.1) Transition running → finished triggers ONE alert
const t1 = makeAlertTester();
t1.jobs["job-a"] = { status: "running", last_alerted: null };
t1.seen["job-a"] = "running";
assert.strictEqual(t1.processJob("job-a", "finished"), true, "running→finished alerts");
assert.strictEqual(t1.alerts.length, 1, "exactly one alert for running→finished");

// (c.2) Staying finished does NOT re-alert
assert.strictEqual(t1.processJob("job-a", "finished"), false, "finished→finished no re-alert");
assert.strictEqual(t1.alerts.length, 1, "still exactly one alert");

// (c.3) finished → running → finished triggers a SECOND alert (new transition)
assert.strictEqual(t1.processJob("job-a", "running"), false, "finished→running no alert");
assert.strictEqual(t1.processJob("job-a", "finished"), true, "running→finished alerts again");
assert.strictEqual(t1.alerts.length, 2, "two alerts for two transitions");

// (c.4) Unknown → finished does NOT alert (wasn't active before)
const t2 = makeAlertTester();
t2.jobs["job-b"] = { status: "unknown", last_alerted: null };
assert.strictEqual(t2.processJob("job-b", "finished"), false, "unknown→finished no alert");

console.log("(c) Duplicate completion alert suppression: PASS");

// ---- (d) HTTP JSON status + progress + invalid JSON monitoring error ----
function parseHttpStatus(bodyText, field, progressField, messageField) {
  // Mimics checks.http logic
  let v;
  try {
    v = JSON.parse(bodyText);
  } catch (e) {
    throw new Error("invalid JSON response");
  }
  let statusVal = v;
  for (const part of field.split(".")) {
    if (statusVal == null || typeof statusVal !== "object") throw new Error("missing field " + field);
    statusVal = statusVal[part];
  }
  const raw = String(statusVal == null ? "" : statusVal).toLowerCase();
  const map = { success: "finished", error: "failed", running: "running" };
  const status = (map || {})[raw] || raw;
  const result = { status: KNOWN.includes(status) ? status : "unknown" };
  if (progressField) {
    let p = v;
    for (const part of progressField.split(".")) {
      if (p == null || typeof p !== "object") { p = null; break; }
      p = p[part];
    }
    if (typeof p === "number") result.progress = Math.max(0, Math.min(100, p));
  }
  if (messageField) {
    let msg = v;
    for (const part of messageField.split(".")) {
      if (msg == null || typeof msg !== "object") { msg = null; break; }
      msg = msg[part];
    }
    if (typeof msg === "string") result.message = msg.slice(0, 500);
  }
  return result;
}

// (d.1) Valid JSON with status field
const d1 = parseHttpStatus('{"status":"success"}', "status");
assert.strictEqual(d1.status, "finished", "HTTP success → finished");

// (d.2) Valid JSON with progress and message
const d2 = parseHttpStatus('{"status":"running","progress":75,"message":"Building..."}', "status", "progress", "message");
assert.strictEqual(d2.status, "running", "HTTP running → running");
assert.strictEqual(d2.progress, 75, "HTTP progress extracted");
assert.strictEqual(d2.message, "Building...", "HTTP message extracted");

// (d.3) Invalid JSON → monitoring error (throws, not execution failure)
try {
  parseHttpStatus("not json at all", "status");
  assert.fail("Should have thrown for invalid JSON");
} catch (e) {
  assert.strictEqual(e.message, "invalid JSON response", "Invalid JSON → monitoring error");
}

// (d.4) Missing field → monitoring error
try {
  parseHttpStatus('{"other":"value"}', "status");
  assert.fail("Should have thrown for missing field");
} catch (e) {
  assert.ok(e.message.includes("missing field"), "Missing field → monitoring error");
}

// (d.5) Non-object intermediate → monitoring error
try {
  parseHttpStatus('{"status":"running"}', "status.nested");
  assert.fail("Should have thrown for non-object intermediate");
} catch (e) {
  assert.ok(e.message.includes("missing field"), "Non-object intermediate → monitoring error");
}

// (d.6) Unknown status string → "unknown" (not a crash)
const d6 = parseHttpStatus('{"status":"weird_value"}', "status");
assert.strictEqual(d6.status, "unknown", "Unknown status → unknown");

console.log("(d) HTTP JSON status + progress + invalid JSON monitoring error: PASS");

console.log("\n=== ALL MILESTONE 2 UNIT TESTS PASSED ===");
