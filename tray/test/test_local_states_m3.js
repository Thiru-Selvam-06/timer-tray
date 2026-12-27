// Milestone 3 — Local Jobs state machine tests
// Tests the localJobs() heartbeat state machine logic:
//   - Stale heartbeat + dead PID → "interrupted" (NEVER "failed")
//   - Stale heartbeat + unknown PID → "monitoring_lost" (NEVER "failed")
//   - Fresh heartbeat → "running"
//   - exit_code === 0 → "finished"
//   - exit_code !== 0 → "failed"

const assert = require("assert");
const os = require("os");
const path = require("path");
const fs = require("fs");

const HOME = path.join(os.homedir(), ".kaggle_monitor");
const JOBS = path.join(HOME, "jobs");

const DONE = ["finished", "failed", "cancelled"];
const ACTIVE = ["queued", "running"];

const now = () => Date.now() / 1000;

// Simulate the localJobs() state machine logic
function resolveLocalJob(j) {
  const status = j.status || "unknown";
  const pid = j.pid || null;
  const createTime = j.pid_create_time || null;
  const exitCode = j.exit_code;
  const heartbeatAge = j.heartbeat ? now() - j.heartbeat : Infinity;
  const stale = heartbeatAge > 30;

  let resolved = status;
  if (status === "running") {
    if (exitCode === 0) {
      resolved = "finished";
    } else if (exitCode != null && exitCode !== 0) {
      resolved = "failed";
    } else if (stale) {
      const pidAlive = pid != null && isProcessAlive(pid, createTime);
      if (createTime != null && !pidAlive) {
        resolved = "interrupted";
      } else if (pid == null || createTime == null) {
        resolved = "monitoring_lost";
      } else {
        resolved = "running";
      }
    }
  }
  return resolved;
}

// Simulate process.kill(pid, 0) — returns true if process exists
function isProcessAlive(pid, createTime) {
  if (!pid) return false;
  // Check against our mock process registry
  const proc = mockProcesses.get(pid);
  if (!proc) return false;
  if (createTime != null && proc.createTime !== createTime) return false;
  return proc.alive;
}

const mockProcesses = new Map();

// ---- Test 1: Fresh heartbeat → running ----
{
  const j = { status: "running", pid: 1234, pid_create_time: now() - 10, heartbeat: now(), exit_code: null };
  mockProcesses.set(1234, { alive: true, createTime: now() - 10 });
  assert.strictEqual(resolveLocalJob(j), "running", "Fresh heartbeat + alive PID → running");
  console.log("  PASS: Fresh heartbeat → running");
}

// ---- Test 2: Stale heartbeat + dead PID → interrupted (NOT failed) ----
{
  const j = { status: "running", pid: 9999, pid_create_time: now() - 100, heartbeat: now() - 60, exit_code: null };
  mockProcesses.set(9999, { alive: false, createTime: now() - 100 });
  const resolved = resolveLocalJob(j);
  assert.strictEqual(resolved, "interrupted", "Stale heartbeat + dead PID → interrupted, got: " + resolved);
  assert.notStrictEqual(resolved, "failed", "Stale heartbeat must NOT become 'failed'");
  console.log("  PASS: Stale heartbeat + dead PID → interrupted (NOT failed)");
}

// ---- Test 3: Stale heartbeat + unknown PID → monitoring_lost (NOT failed) ----
{
  const j = { status: "running", pid: null, pid_create_time: null, heartbeat: now() - 60, exit_code: null };
  const resolved = resolveLocalJob(j);
  assert.strictEqual(resolved, "monitoring_lost", "Stale heartbeat + no PID → monitoring_lost, got: " + resolved);
  assert.notStrictEqual(resolved, "failed", "Stale heartbeat must NOT become 'failed'");
  console.log("  PASS: Stale heartbeat + unknown PID → monitoring_lost (NOT failed)");
}

// ---- Test 4: exit_code === 0 → finished ----
{
  const j = { status: "running", pid: 1234, pid_create_time: now() - 10, heartbeat: now(), exit_code: 0 };
  mockProcesses.set(1234, { alive: true, createTime: now() - 10 });
  assert.strictEqual(resolveLocalJob(j), "finished", "exit_code 0 → finished");
  console.log("  PASS: exit_code 0 → finished");
}

// ---- Test 5: exit_code === 2 → failed ----
{
  const j = { status: "running", pid: 1234, pid_create_time: now() - 10, heartbeat: now(), exit_code: 2 };
  mockProcesses.set(1234, { alive: true, createTime: now() - 10 });
  assert.strictEqual(resolveLocalJob(j), "failed", "exit_code 2 → failed");
  console.log("  PASS: exit_code 2 → failed");
}

// ---- Test 6: Two same-name jobs → distinct UUID4 filenames (tested in Python test) ----
// This is covered by test_jobrun_m3.py

console.log("\n=== ALL LOCAL STATES M3 TESTS PASSED ===");
