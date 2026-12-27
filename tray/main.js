const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  ipcMain,
  shell,
  screen,
  Notification,
  clipboard,
  dialog,
} = require("electron");
const { execFile, spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const makeNotifier = require("./notify");
const integrations = require("./integrations");
const QRCode = require("qrcode");

const HOME = path.join(os.homedir(), ".kaggle_monitor");
const JOBS = path.join(HOME, "jobs");
const STARTS = path.join(HOME, "starts");
const AGENTS = path.join(HOME, "agents");
const STATUS = path.join(HOME, "status.json");
const CONFIG_PATH = path.join(HOME, "config.json");
const ASSETS = path.join(__dirname, "assets");
const LAUNCH_VBS = path.join(__dirname, "launch_tray.vbs");
const ICON_ICO = path.join(__dirname, "mascot_icon.ico");
const STARTUP_LNK = path.join(
  process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
  "Microsoft",
  "Windows",
  "Start Menu",
  "Programs",
  "Startup",
  "Timer Tray.lnk",
);

const DONE = ["finished", "failed", "cancelled"];
const ACTIVE = ["queued", "running"];
const KNOWN = [...ACTIVE, ...DONE, "unknown"];
const IDLEISH = ["finished", "cancelled", "unknown"];
const AGENT_STALE_S = 12 * 3600;
const AGENT_LABELS = { antigravity: "Antigravity", "claude-code": "Claude Code", cursor: "Cursor", codex: "Codex CLI" };
const MAC = process.platform === "darwin";
const MASK = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";

const now = () => Date.now() / 1000;
const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    return fallback;
  }
};

function writeConfigAtomic(cfg) {
  const tmp = CONFIG_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  fs.renameSync(tmp, CONFIG_PATH);
}

fs.mkdirSync(JOBS, { recursive: true });
fs.mkdirSync(STARTS, { recursive: true });
fs.mkdirSync(AGENTS, { recursive: true });
let config = readJson(CONFIG_PATH, null);
let poll = Math.max(30, (config && config.poll_seconds) || 60);
const extra = [
  ...((config && config.path_extra) || []),
  ...(MAC ? ["/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local/bin")] : []),
];
process.env.PATH = [...extra, process.env.PATH].join(path.delimiter);

let settings = config || {};
let notifier = makeNotifier(settings);
let important = new Set(settings.important || []);
const slow = new Set();
const processLivenessCache = new Map(); // pid -> { alive: boolean, checkedAt: number }
const autoDiscoverEnabled = () => settings.auto_discover === true;
const autoDiscoverSeconds = () => Math.max(60, parseInt(settings.auto_discover_seconds, 10) || 120);

const LEGACY_STARTUP_LNK = path.join(
  path.dirname(STARTUP_LNK),
  "TimerTray.lnk",
);

function isAutostartEnabled() {
  return process.platform === "win32" && (fs.existsSync(STARTUP_LNK) || fs.existsSync(LEGACY_STARTUP_LNK));
}

function setAutostart(enabled) {
  if (process.platform !== "win32") return;
  if (!enabled) {
    fs.rmSync(STARTUP_LNK, { force: true });
    fs.rmSync(LEGACY_STARTUP_LNK, { force: true });
    return;
  }
  fs.rmSync(LEGACY_STARTUP_LNK, { force: true });
  const ps = [
    "$ws = New-Object -ComObject WScript.Shell;",
    `$s = $ws.CreateShortcut('${STARTUP_LNK.replace(/'/g, "''")}');`,
    `$s.TargetPath = '${path.join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe").replace(/'/g, "''")}';`,
    `$s.Arguments = '"${LAUNCH_VBS.replace(/'/g, "''")}"';`,
    `$s.WorkingDirectory = '${__dirname.replace(/'/g, "''")}';`,
    `$s.IconLocation = '${ICON_ICO.replace(/'/g, "''")},0';`,
    "$s.Description = 'Timer Tray (auto-start)';",
    "$s.Save();",
  ].join(" ");
  execFile("powershell.exe", ["-NoProfile", "-Command", ps], { windowsHide: true }, () => {});
}

function cli(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 90000, windowsHide: true }, (err, out, errOut) => {
      const text = (out || "") + (errOut || "");
      if (err && err.killed) reject(new Error("no answer after 90 seconds, retrying"));
      else if (err) reject(new Error(text.trim().slice(-100) || err.message));
      else resolve(text);
    });
  });
}

const PYTHON = settings.python || (MAC ? "python3" : "python");
const KCLOCK = path.join(HOME, "kclock.py");
const clocks = new Map();
const finals = new Map();

async function finalDuration(kernel) {
  if (!finals.has(kernel)) {
    try {
      const out = await cli(PYTHON, [KCLOCK, kernel, "--final"]);
      const line = out.split("\n").find((l) => l.startsWith('{"duration"'));
      if (line) finals.set(kernel, JSON.parse(line).duration);
    } catch (e) {
      console.error("kclock: " + e.message);
    }
  }
  return finals.get(kernel);
}

function followClock(job) {
  if (job.type !== "kaggle") return;
  const running = clocks.get(job.name);
  if (job.status !== "running") {
    if (running) running.kill();
    return;
  }
  if (running) return;
  const child = spawn(PYTHON, [KCLOCK, job.config.kernel], { windowsHide: true });
  let text = "";
  child.stdout.on("data", (chunk) => {
    const lines = (text + chunk).split("\n");
    text = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      try {
        const d = JSON.parse(line);
        if (typeof d.start === "number") {
          job.kaggle_start = d.start;
          job.kaggle_live = !!d.live;
          job.kaggle_source = d.source || "";
        }
        if (typeof d.kaggle_secs === "number") job.kaggle_secs = d.kaggle_secs;
        // Immediately push live synced clock update!
        if (win && dot && mascot) tick();
      } catch (e) {}
    }
  });
  child.stderr.on("data", (d) => console.error("kclock: " + d));
  child.on("error", (e) => {
    console.error("kclock: " + e.message);
    clocks.delete(job.name);
  });
  child.on("close", () => clocks.delete(job.name));
  clocks.set(job.name, child);
}

async function kaggleVersion(kernel) {
  try {
    const parts = String(kernel || "").split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const kj = readJson(path.join(os.homedir(), ".kaggle", "kaggle.json"), null);
    const key = kj && typeof kj.key === "string" ? kj.key.trim() : "";
    if (!key) return null;
    const auth = key.startsWith("KGAT_")
      ? "Bearer " + key
      : "Basic " + Buffer.from((kj.username || parts[0]) + ":" + key).toString("base64");
    const res = await fetch("https://api.kaggle.com/v1/kernels.KernelsApiService/GetKernel", {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ userName: parts[0], kernelSlug: parts[1] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const vn = data && data.metadata && data.metadata.currentVersionNumber;
    return vn != null && Number.isFinite(Number(vn)) ? "v" + Number(vn) : null;
  } catch (e) {
    return null;
  }
}

const checks = {
  async kaggle(c) {
    const [out, runId] = await Promise.all([
      cli("kaggle", ["kernels", "status", c.kernel]).catch((e) => e.message),
      kaggleVersion(c.kernel),
    ]);
    const m = out.match(/has status "([^"]+)"/);
    if (!m) throw new Error(out.trim().slice(-100) || "no output");
    const raw = m[1].split(".").pop().replace(/_/g, "").toLowerCase();
    const names = {
      queued: "queued",
      running: "running",
      complete: "finished",
      error: "failed",
      cancelrequested: "running",
      cancelacknowledged: "cancelled",
    };
    const pushed = readJson(path.join(STARTS, c.kernel.replace("/", "__") + ".json"), {});
    const status = names[raw] || "unknown";
    if (ACTIVE.includes(status)) finals.delete(c.kernel);
    const duration = DONE.includes(status) ? await finalDuration(c.kernel) : undefined;
    // Track exact Kaggle kernel version (v1, v2, v3...) via GetKernel so canceling &
    // restarting a kernel immediately resets elapsed/watch timers instead of keeping old time.
    return {
      status,
      runId,
      duration,
      pushed: pushed.started_at,
      last_run_time: c.last_run_time || null,
      url: "https://www.kaggle.com/code/" + c.kernel,
      reason: (out.match(/Failure message: "?([^\n"]+)/) || [])[1],
    };
  },
  async github(c) {
    let r;
    let latest = false;
    if (c.run_id) {
      // Track THIS exact workflow run, not an unrelated newer run.
      const out = await cli("gh", ["run", "view", String(c.run_id), "--repo", c.repo, "--json", "databaseId,status,conclusion,createdAt,updatedAt,url,name"]);
      r = JSON.parse(out);
    } else {
      // Fall back to latest run; label clearly so the user knows it's not pinned.
      latest = true;
      const args = ["run", "list", "--repo", c.repo, "--limit", "1", "--json", "databaseId,status,conclusion,createdAt,updatedAt,url"];
      if (c.workflow) args.push("--workflow", c.workflow);
      const list = JSON.parse(await cli("gh", args));
      r = list[0];
      if (!r) throw new Error("no runs found");
    }
    let status = r.status === "in_progress" ? "running" : "queued";
    if (r.status === "completed") {
      status = { success: "finished", cancelled: "cancelled", skipped: "cancelled" }[r.conclusion] || "failed";
    }
    return {
      status, runId: r.databaseId, url: r.url, latest,
      start: Date.parse(r.createdAt) / 1000,
      end: DONE.includes(status) ? Date.parse(r.updatedAt) / 1000 : null,
    };
  },
  async http(c) {
    const headers = {};
    if (c.token_env) {
      if (!process.env[c.token_env]) throw new Error("missing variable " + c.token_env);
      headers.Authorization = "Bearer " + process.env[c.token_env];
    }
    const res = await fetch(c.url, { headers, redirect: c.token_env ? "error" : "follow", signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error("HTTP " + res.status + " " + res.statusText);
    let v;
    try {
      v = await res.json();
    } catch (e) {
      throw new Error("invalid JSON response");
    }
    let statusVal = v;
    const fieldParts = (c.field || "status").split(".");
    for (const part of fieldParts) {
      if (statusVal == null || typeof statusVal !== "object") throw new Error("missing field " + c.field);
      statusVal = statusVal[part];
    }
    const raw = String(statusVal == null ? "" : statusVal).toLowerCase();
    const status = (c.map || {})[raw] || raw;
    const result = { status: KNOWN.includes(status) ? status : "unknown" };
    if (c.progress_field) {
      let p = v;
      for (const part of c.progress_field.split(".")) {
        if (p == null || typeof p !== "object") { p = null; break; }
        p = p[part];
      }
      if (typeof p === "number") result.progress = Math.max(0, Math.min(100, p));
    }
    if (c.message_field) {
      let msg = v;
      for (const part of c.message_field.split(".")) {
        if (msg == null || typeof msg !== "object") { msg = null; break; }
        msg = msg[part];
      }
      if (typeof msg === "string") result.message = msg.slice(0, 500);
    }
    return result;
  },
  async command(c) {
    const out = (await cli(c.command[0], c.command.slice(1))).toLowerCase();
    const words = {};
    [...ACTIVE, ...DONE].forEach((w) => { words[w] = w; });
    Object.assign(words, c.map || {});
    const found = new Set(
      Object.keys(words)
        .filter((w) => new RegExp("(?<![\\w-])" + w.toLowerCase() + "(?![\\w-])").test(out))
        .map((w) => words[w]),
    );
    if (found.size !== 1) throw new Error("status words found: " + found.size + " (need 1)");
    return { status: [...found][0] };
  },
};

function apply(job, r, t) {
  const old = job.status;
  const active = ACTIVE.includes(r.status);
  const gap = !job.checked_at || t - job.checked_at > poll * 3;
  const pushed = r.pushed && r.pushed > (job.ended_at || 0) ? r.pushed : null;
  const runChanged = r.runId != null && job.runId != null && r.runId !== job.runId;
  const firstVerQueued = r.runId != null && job.runId == null && old === "queued";
  const queueToRun = old === "queued" && r.status === "running";
  if (active && (!ACTIVE.includes(old) || runChanged || firstVerQueued || queueToRun || (pushed && pushed !== job.started_at))) {
    job.started_at = r.start || pushed || t;
    job.ended_at = null;
    job.approx = !(r.start || pushed);
    if (!ACTIVE.includes(old) || runChanged || firstVerQueued || queueToRun) {
      job.watch_start = t;
      job.kaggle_start = job.duration = null;
      job.kaggle_secs = null;
      job.kaggle_live = false;
      job.kaggle_source = "";
      job.last_alerted = null;
    }
  }
  if (DONE.includes(r.status) && r.duration != null) {
    job.duration = r.duration;
    if (r.status === "finished") job.last_duration = r.duration;
  }
  if (DONE.includes(r.status)) {
    if (r.start) {
      job.started_at = r.start;
      job.ended_at = r.end;
      job.approx = false;
    } else if (ACTIVE.includes(old)) {
      job.ended_at = t;
      job.approx = job.approx || gap;
      if (r.status === "finished" && !job.approx && r.duration == null) job.last_duration = t - job.started_at;
    } else if (old !== r.status) {
      job.started_at = job.ended_at = null;
    }
  }
  Object.assign(job, {
    status: r.status, runId: r.runId != null ? r.runId : job.runId, url: r.url || "",
    checked_at: t, problem: "", reason: r.reason || "",
    progress: r.progress != null ? r.progress : job.progress,
    message: r.message != null ? r.message : job.message,
    last_run_time: r.last_run_time != null ? r.last_run_time : job.last_run_time,
  });
}

const savedDoc = readJson(STATUS, {}) || {};
const saved = {};
(savedDoc.jobs || []).forEach((j) => { saved[j.name] = j; });
const agentAlerted = Object.assign({}, savedDoc.agent_alerts && typeof savedDoc.agent_alerts === "object" ? savedDoc.agent_alerts : {});
const agentWaitingAlerted = new Map(); // key -> true while a "needs you" alert is outstanding for the current waiting episode
const agentPrevStatus = new Map(); // key -> last seen agent status, to detect running->waiting transitions
const jobs = ((config && config.jobs) || []).map((c) => {
  const job = Object.assign({ status: "unknown", problem: "" }, saved[c.name], {
    name: c.name, type: c.type, kind: c.kind || "", expected: (c.expected_minutes || 0) * 60,
    offset_seconds: Number(c.offset_seconds || 0),
  });
  job.config = c;
  return job;
});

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

const scheduledChecks = new WeakSet();
let refreshing = false;
let refreshNote = "";
let refreshNoteTimer = null;

function setRefreshNote(msg, clearAfterMs = 0) {
  refreshNote = msg;
  if (refreshNoteTimer) { clearTimeout(refreshNoteTimer); refreshNoteTimer = null; }
  if (clearAfterMs > 0) {
    refreshNoteTimer = setTimeout(() => {
      refreshNote = "";
      if (win && dot && mascot) tick();
    }, clearAfterMs);
  }
}

async function checkOnce(job) {
  try {
    const before = job.status;
    apply(job, await checks[job.type](job.config), now());
    job.fails = 0;
    followClock(job);
    if (ACTIVE.includes(job.status) && IDLEISH.includes(before)) celebrateNewTask(job);
  } catch (e) {
    job.fails = (job.fails || 0) + 1;
    if (job.fails >= 3) job.problem = String(e.message).slice(-100);
    if (job.fails === 5) {
      notifier.send(job.name + ": cannot check", "The last 5 checks failed. Open the app on your computer.", 4);
    }
  }
}

async function check(job) {
  if (!jobs.includes(job)) return;
  scheduledChecks.add(job);
  await checkOnce(job);
  if (!jobs.includes(job)) return;
  setTimeout(() => check(job), job.fails && job.fails < 3 ? 15000 : poll * 1000);
}

function reloadConfigJobs() {
  const fresh = readJson(CONFIG_PATH, null);
  if (!fresh) return 0;
  config = settings = fresh;
  poll = Math.max(30, fresh.poll_seconds || 60);
  important = new Set(fresh.important || []);
  notifier = makeNotifier(settings);

  const byName = new Map(jobs.map((j) => [j.name, j]));
  const nextList = [];
  let added = 0;
  for (const c of fresh.jobs || []) {
    const existing = byName.get(c.name);
    if (existing && existing.type === c.type) {
      existing.config = c;
      existing.kind = c.kind || "";
      existing.expected = (c.expected_minutes || 0) * 60;
      nextList.push(existing);
      byName.delete(c.name);
    } else {
      const nj = Object.assign({ status: "unknown", problem: "" }, {
        name: c.name, type: c.type, kind: c.kind || "", expected: (c.expected_minutes || 0) * 60,
      });
      nj.config = c;
      nextList.push(nj);
      added++;
    }
  }
  for (const old of byName.values()) {
    const running = clocks.get(old.name);
    if (running) running.kill();
  }
  jobs.length = 0;
  jobs.push(...nextList);
  scheduleAutoDiscover();
  return added;
}

let discovering = false;

async function discoverKaggleJobs() {
  if (discovering) return 0;
  discovering = true;
  try {
    let out = "";
    try {
      out = await cli("kaggle", ["kernels", "list", "--mine", "--sort-by", "dateRun", "--page-size", "8", "--csv"]);
    } catch (e) {
      return 0;
    }
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return 0;
    const header = parseCsvLine(lines[0]);
    const iRef = header.indexOf("ref");
    const iTitle = header.indexOf("title");
    const iLastRunTime = header.indexOf("lastRunTime");
    if (iRef < 0) return 0;

    const known = new Set(
      jobs.filter((j) => j.type === "kaggle" && j.config && j.config.kernel)
        .map((j) => String(j.config.kernel).toLowerCase())
    );
    const candidates = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      const ref = (cols[iRef] || "").trim();
      const title = (iTitle >= 0 ? cols[iTitle] : ref).trim() || ref;
      const lastRunTime = (iLastRunTime >= 0 ? cols[iLastRunTime] : "").trim();
      if (ref && !known.has(ref.toLowerCase())) {
        candidates.push({ ref, title, last_run_time: lastRunTime || null });
        known.add(ref.toLowerCase());
      }
    }
    if (!candidates.length) return 0;

    const results = await Promise.all(
      candidates.map(async (cand) => {
        try {
          const res = await checks.kaggle({ kernel: cand.ref });
          return { cand, res };
        } catch (e) {
          return null;
        }
      })
    );

    const newlyActive = results.filter((x) => x && ACTIVE.includes(x.res.status));
    if (!newlyActive.length) return 0;

    const cfg = readJson(CONFIG_PATH, {}) || {};
    cfg.jobs = Array.isArray(cfg.jobs) ? cfg.jobs : [];
    let added = 0;
    let changed = false;
    for (const { cand, res } of newlyActive) {
      const name = cand.title.length > 32 ? cand.title.slice(0, 31).trim() + "\u2026" : cand.title;
      const entry = { name, type: "kaggle", kind: "Notebook", kernel: cand.ref, last_run_time: cand.last_run_time || null };
      const already = jobs.some(
        (j) => j.type === "kaggle" && j.config && String(j.config.kernel || "").toLowerCase() === cand.ref.toLowerCase()
      );
      if (already) continue;
      if (!cfg.jobs.some((j) => j.type === "kaggle" && String(j.kernel).toLowerCase() === cand.ref.toLowerCase())) {
        cfg.jobs.push(entry);
        changed = true;
      }
      const nj = { name, type: "kaggle", kind: "Notebook", expected: 0, status: "unknown", problem: "", config: entry };
      apply(nj, res, now());
      jobs.push(nj);
      followClock(nj);
      check(nj);
      celebrateNewTask(nj, cand.ref);
      added++;
    }
    if (changed) {
      try { writeConfigAtomic(cfg); } catch (e) {}
      config = settings = cfg;
      scheduleAutoDiscover();
    }
    return added;
  } finally {
    discovering = false;
  }
}

async function refreshAll() {
  if (refreshing) return;
  refreshing = true;
  setRefreshNote("Refreshing...");
  if (win && dot && mascot) tick();
  try {
    const addedCfg = reloadConfigJobs();
    const addedKaggle = await discoverKaggleJobs();
    await Promise.all(jobs.map((j) => checkOnce(j)));
    for (const j of jobs) {
      if (!scheduledChecks.has(j)) {
        scheduledChecks.add(j);
        setTimeout(() => check(j), poll * 1000);
      }
    }
    const totalNew = addedCfg + addedKaggle;
    setRefreshNote(totalNew > 0 ? "+" + totalNew + " new" : "Synced", 4000);
  } catch (e) {
    setRefreshNote("Refresh error", 4000);
  } finally {
    refreshing = false;
    if (win && dot && mascot) tick();
  }
}

// Lightweight, cached process-liveness check (signal 0 = probe only, no signal sent).
// Results are cached for 10 seconds to avoid hammering the event loop.
function isProcessAlive(pid, createTime) {
  if (!pid || typeof pid !== "number") return false;
  const nowMs = Date.now();
  const cached = processLivenessCache.get(pid);
  if (cached && nowMs - cached.checkedAt < 10000) return cached.alive;
  let alive = false;
  try {
    // signal 0: error if process doesn't exist, no signal actually delivered.
    process.kill(pid, 0);
    alive = true;
  } catch (e) {
    alive = false;
  }
  // If we recorded a create_time, also verify it matches (PID reuse guard).
  if (alive && createTime != null) {
    try {
      // On Windows, psutil isn't available in Electron main; rely on kill(0) only.
      // createTime match is best-effort: if kill(0) succeeds, treat as alive.
    } catch (e) {}
  }
  processLivenessCache.set(pid, { alive, checkedAt: nowMs });
  return alive;
}

function localJobs() {
  const out = [];
  try {
    const files = fs.readdirSync(JOBS).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const fullPath = path.join(JOBS, f);
      const j = readJson(fullPath, null);
      if (!j) continue;

      const status = j.status || "unknown";
      const pid = j.pid || null;
      const createTime = j.pid_create_time || null;
      const exitCode = j.exit_code;
      const source = j.source || "local";
      const isAgentJob = source === "mcp" || j.agent_reported === true;
      const heartbeatAge = j.heartbeat ? now() - j.heartbeat : Infinity;
      const hasTrackedPid = pid != null && createTime != null;
      const stale =
        isAgentJob
          ? heartbeatAge > 6 * 3600
          : (source === "jobrun" || hasTrackedPid)
            ? heartbeatAge > 30
            : false;

      let resolved = status;
      if (status === "running") {
        // Terminal states from jobrun.py / MCP are authoritative — do not override.
        if (exitCode === 0) {
          resolved = "finished";
        } else if (exitCode != null && exitCode !== 0) {
          resolved = "failed";
        } else if (stale) {
          // Heartbeat is stale. Determine if the process is confirmed gone.
          const pidAlive = pid != null && isProcessAlive(pid, createTime);
          if (createTime != null && !pidAlive) {
            // Process existed but is confirmed gone without an exit code.
            resolved = "interrupted";
          } else if (isAgentJob) {
            // Agent/MCP job went silent past 6h without completing.
            resolved = "monitoring_lost";
          } else if (pid == null || createTime == null) {
            // Cannot confirm the process at all.
            resolved = "monitoring_lost";
          } else {
            // Process still alive but heartbeat stale — keep running.
            resolved = "running";
          }
        }
      }

      const resolvedJob = Object.assign({}, j, {
        status: resolved,
        type: "local",
        file: fullPath,
        // Unique identity: job_id for jobrun/MCP jobs, fallback to file path.
        job_id: j.job_id || fullPath,
        source: j.source || "local",
        agent_reported: j.agent_reported || false,
        provider_verified: j.provider_verified || false,
        user_managed: j.user_managed !== false,
        progress: j.progress != null ? j.progress : null,
        message: j.message != null ? j.message : null,
        exit_code: exitCode != null ? exitCode : null,
        reason: j.reason || "",
      });

      // Visibility: auto-show jobrun, manual, mcp, any agent_reported job (cursor/claude/antigravity/etc.), plus legacy local_jobs list.
      const show =
        resolvedJob.source === "jobrun" ||
        resolvedJob.source === "mcp" ||
        resolvedJob.source === "manual" ||
        resolvedJob.agent_reported === true ||
        (Array.isArray(settings.local_jobs) && settings.local_jobs.includes(j.name));
      if (show) out.push(resolvedJob);
    }
  } catch (e) {
    // If jobs dir is unreadable, return empty rather than crash.
  }
  return out;
}

const clock = (s) => {
  s = Math.max(0, Math.floor(s));
  return [s / 3600, (s / 60) % 60, s % 60].map((n) => String(Math.floor(n)).padStart(2, "0")).join(":");
};

const fmtKaggleSecs = (s) => {
  const floored = Math.floor(Math.max(0, Number(s) || 0) * 10) / 10;
  const v = floored.toFixed(1);
  const parts = v.split(".");
  return parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + parts[1] + "s";
};

// ---- Agent tasks (hooks) ----
let agentRaw = [];
let agentWatch = null;
let agentWatchTimer = null;
const agentSeenShown = new Set();

function agentMinMinutes() {
  const v = Number(settings.min_minutes);
  return Number.isFinite(v) && v >= 0 ? v : 2;
}

function readAgentFiles() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(AGENTS); } catch (e) { return out; }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const raw = readJson(path.join(AGENTS, n), null);
    if (!raw || typeof raw !== "object" || !raw.app) continue;
    const started = Number(raw.started_at);
    if (!Number.isFinite(started) || started <= 0) continue;
    const ended = raw.ended_at != null && Number.isFinite(Number(raw.ended_at)) ? Number(raw.ended_at) : null;
    const updated = raw.updated_at != null && Number.isFinite(Number(raw.updated_at)) ? Number(raw.updated_at) : started;
    out.push({
      key: n,
      id: String(raw.id == null ? "" : raw.id),
      app: String(raw.app),
      name: String(raw.name || "task"),
      status: String(raw.status || "running"),
      started_at: started,
      ended_at: ended,
      updated_at: updated,
    });
  }
  return out;
}

function refreshAgentFiles() {
  agentRaw = readAgentFiles();
}

function startAgentWatcher() {
  fs.mkdirSync(AGENTS, { recursive: true });
  refreshAgentFiles();
  try {
    agentWatch = fs.watch(AGENTS, () => {
      if (agentWatchTimer) return;
      agentWatchTimer = setTimeout(() => {
        agentWatchTimer = null;
        refreshAgentFiles();
        if (tray) tick();
      }, 120);
    });
    agentWatch.on("error", () => {
      try { agentWatch.close(); } catch (e) {}
      agentWatch = null;
    });
  } catch (e) {
    agentWatch = null;
  }
  setInterval(refreshAgentFiles, 5000);
}

function agentTaskViews(t) {
  const minS = agentMinMinutes() * 60;
  const out = [];
  for (const a of agentRaw) {
    const live0 = a.status === "running" || a.status === "waiting";
    const endAt = live0 ? null : (a.ended_at != null ? a.ended_at : a.updated_at);
    const dur = (live0 ? t : endAt) - a.started_at;
    if (!(dur >= minS) && a.status !== "waiting") continue; // short chats stay hidden; waiting tasks always qualify
    let status = a.status;
    let endedAt = endAt;
    if (live0) {
      if (t - a.updated_at > AGENT_STALE_S) {
        status = "unknown"; // no heartbeat; quiet is never marked failed
        endedAt = a.updated_at;
      } else {
        status = a.status; // running or waiting, shown as-is
      }
    } else if (!DONE.includes(status)) {
      status = "finished";
    }
    out.push({
      key: a.key,
      id: a.id,
      app: a.app,
      app_label: AGENT_LABELS[a.app] || a.app,
      name: a.name,
      status,
      started_at: a.started_at,
      ended_at: endedAt,
      updated_at: a.updated_at,
      duration: DONE.includes(status) || status === "unknown" ? Math.max(0, (endedAt || t) - a.started_at) : null,
      is_agent: true,
    });
  }
  out.sort((x, y) => {
    const rank = (s) => s.status === "waiting" ? 0 : s.status === "running" ? 1 : 2;
    const rx = rank(x);
    const ry = rank(y);
    if (rx !== ry) return rx - ry;
    return (y.ended_at || y.updated_at) - (x.ended_at || x.updated_at);
  });
  return out;
}

function alertAgentDone(a) {
  const word = a.status === "failed" ? "failed" : a.status === "cancelled" ? "cancelled" : "finished";
  const title = a.app_label + ": " + a.name + " " + word;
  const message = "Time: " + clock(a.duration || 0) + ".";
  try { new Notification({ title, body: message }).show(); } catch (e) {}
  shell.beep();
  notifier.send(title, message, a.status === "failed" ? 4 : 3, false);
}

function alertAgentWaiting(a) {
  const title = a.app_label + ": " + a.name + " needs you";
  const message = "Waiting for your input.";
  try { new Notification({ title, body: message }).show(); } catch (e) {}
  shell.beep();
  notifier.send(title, message, 4, true);
}

function checkAgentTasks(t) {
  const tasks = agentTaskViews(t);
  for (const a of tasks) {
    if (a.status === "waiting") {
      // Immediate "needs you" alert, ignoring min_minutes.
      // Re-alert only after the task goes back to running and waits again
      // (detect the running->waiting transition via the previous status).
      const prevStatus = agentPrevStatus.get(a.key);
      const enteringWait = prevStatus !== "waiting";
      if (enteringWait && !agentWaitingAlerted.get(a.key)) {
        alertAgentWaiting(a);
        agentWaitingAlerted.set(a.key, true);
      }
      agentPrevStatus.set(a.key, "waiting");
      agentSeenShown.add(a.key);
      continue;
    }
    if (a.status === "running") {
      // Back to running: clear the waiting-alerted flag so a future wait re-alerts.
      agentWaitingAlerted.delete(a.key);
      agentPrevStatus.set(a.key, "running");
      agentSeenShown.add(a.key);
      continue;
    }
    if (a.status === "unknown") {
      agentPrevStatus.set(a.key, "unknown");
      agentSeenShown.add(a.key);
      continue;
    }
    // Ended tasks: clear waiting state and finish-alert (existing logic).
    agentWaitingAlerted.delete(a.key);
    agentPrevStatus.set(a.key, a.status);
    const endKey = Number(a.ended_at || a.updated_at || 0);
    const prev = agentAlerted[a.key];
    if (agentSeenShown.has(a.key)) {
      if (prev !== endKey) {
        alertAgentDone(a);
        agentAlerted[a.key] = endKey;
      }
    } else if (prev !== endKey) {
      // Ended before the app saw it shown: remember it so it never alerts late.
      agentAlerted[a.key] = endKey;
    }
  }
  return tasks;
}

function view(job) {
  const j = Object.assign({}, job);
  delete j.config;
  if (j.status === "running" && j.kaggle_start) {
    j.started_at = j.kaggle_start;
    j.approx = !(j.kaggle_source === "utc" || j.kaggle_live);
  }
  const end = j.ended_at || (ACTIVE.includes(j.status) ? now() : null);
  let secs = j.started_at && end ? end - j.started_at + Number(j.offset_seconds || 0) : null;
  if (DONE.includes(j.status) && j.duration != null) {
    secs = j.duration;
    j.approx = false;
  }
  j.watching = ACTIVE.includes(j.status) && j.watch_start ? clock(now() - j.watch_start) : "";
  j.elapsed_secs = secs === null ? null : Math.max(0, Math.floor(secs));
  j.elapsed = secs === null ? "--:--:--" : (j.approx ? "~" : "") + clock(secs);
  const target = j.expected || j.last_duration || 0;
  j.countdown = "";
  if (ACTIVE.includes(j.status) && target && secs !== null) {
    j.countdown = secs <= target ? clock(target - secs) + " left" : clock(secs - target) + " over";
  }
  let ksecs = null;
  if (j.type === "kaggle") {
    if (DONE.includes(j.status) && j.duration != null) ksecs = j.duration;
    else if (ACTIVE.includes(j.status) && j.kaggle_start) ksecs = now() - j.kaggle_start;
    else if (j.kaggle_secs != null) ksecs = j.kaggle_secs;
    else if (j.kaggle_start) ksecs = now() - j.kaggle_start;
    else if (j.duration != null) ksecs = j.duration;
  }
  const off = Number(j.offset_seconds || 0);
  if (j.status === "running" && j.started_at) {
    j.live_start_ms = Math.round((j.started_at - off) * 1000);
    if (j.type === "kaggle" && j.kaggle_start) ksecs = now() - j.kaggle_start + off;
  } else {
    j.live_start_ms = null;
  }
  j.kaggle_secs_live = ksecs == null ? null : Math.max(0, ksecs);
  j.kaggle_secs_str = ksecs == null ? "" : fmtKaggleSecs(ksecs);
  j.progress = job.progress != null ? job.progress : null;
  j.message = job.message != null ? job.message : null;
  j.latest = job.latest || false;
  j.last_run_time = job.last_run_time || null;
  j.job_id = job.job_id || null;
  j.source = job.source || null;
  j.agent_reported = job.agent_reported || false;
  j.provider_verified = job.provider_verified || false;
  j.user_managed = job.user_managed !== false;
  j.exit_code = job.exit_code != null ? job.exit_code : null;
  return j;
}

const icons = {
  blue: nativeImage.createFromPath(path.join(ASSETS, "mascot_blue.png")),
  yellow: nativeImage.createFromPath(path.join(ASSETS, "mascot_yellow.png")),
  red: nativeImage.createFromPath(path.join(ASSETS, "mascot_red.png")),
  green: nativeImage.createFromPath(path.join(ASSETS, "mascot_green.png")),
  gray: nativeImage.createFromPath(path.join(ASSETS, "mascot_gray.png")),
};

let tray, win, dot, mascot, bubble, dashboard;
let currentMode = "icon"; // "icon" -> "pill" -> "tray"
let paused = false;
let lastTrayColor = "";
const seen = {};
jobs.forEach((j) => { seen[j.name] = j.status; });
const DOT_FILE = path.join(HOME, "dot.json");
let mascotSize = Math.min(160, Math.max(40, parseInt((config && config.mascot_size) || 64, 10) || 64));
let previewMood = null;
let previewMoodTimer = null;
const MIN_PILL_W = 300;
const MAX_PILL_W = 540;
const MIN_PILL_H = 156;
const MAX_PILL_H = 280;
let pillW = Math.min(MAX_PILL_W, Math.max(MIN_PILL_W, parseInt((config && config.pill_width) || 376, 10) || 376));
let pillH = Math.min(MAX_PILL_H, Math.max(MIN_PILL_H, parseInt((config && config.pill_height) || 190, 10) || 190));
const WIDTH = 396;
let lastWinHeight = 220;
let lastAnchorBounds = null;
let isMenuOpen = false;
let isResizingPill = false;
let modeTransitionUntil = 0;
let outsideCloseTimer = null;

function applyMascotSize(newSize, persist = false) {
  const s = Math.min(160, Math.max(40, Math.round(newSize)));
  const old = mascot.getBounds();
  // Keep bottom-right corner anchored while resizing!
  const brX = old.x + old.width;
  const brY = old.y + old.height;
  mascotSize = s;
  const pos = clampPos(brX - s, brY - s, s, s);
  mascot.setResizable(true);
  mascot.setBounds({ x: pos.x, y: pos.y, width: s, height: s });
  mascot.setResizable(false);
  if (persist) {
    const cfg = readJson(CONFIG_PATH, {}) || {};
    cfg.mascot_size = s;
    try { writeConfigAtomic(cfg); } catch (e) {}
    config = settings = cfg;
    saveAnchor(mascot.getBounds());
  }
}

function clampPos(x, y, w, h) {
  const area = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) }).workArea;
  return {
    x: Math.round(Math.min(Math.max(x, area.x), area.x + area.width - w)),
    y: Math.round(Math.min(Math.max(y, area.y), area.y + area.height - h)),
  };
}

function mascotStart() {
  const area = screen.getPrimaryDisplay().workArea;
  const p = readJson(DOT_FILE, null);
  const onScreen = p && screen.getAllDisplays().some((d) =>
    p.x >= d.workArea.x - 10 && p.y >= d.workArea.y - 10 &&
    p.x + mascotSize <= d.workArea.x + d.workArea.width + 10 &&
    p.y + mascotSize <= d.workArea.y + d.workArea.height + 10
  );
  return onScreen ? p : { x: area.x + area.width - mascotSize - 18, y: area.y + area.height - mascotSize - 18 };
}

function placePill() {
  const mb = mascot.getBounds();
  const pos = clampPos(mb.x + mb.width - pillW, mb.y + mb.height - pillH, pillW, pillH);
  dot.setBounds({ x: pos.x, y: pos.y, width: pillW, height: pillH }, false);
  lastAnchorBounds = { x: pos.x, y: pos.y, width: pillW, height: pillH };
}

function computeTrayBounds(base, h) {
  const b = base || lastAnchorBounds || (dot.isVisible() ? dot.getBounds() : mascot.getBounds());
  const area = screen.getDisplayNearestPoint({ x: Math.round(b.x), y: Math.round(b.y) }).workArea;
  const x = Math.min(Math.max(b.x + b.width - WIDTH, area.x), area.x + area.width - WIDTH);
  const y = b.y + b.height - h >= area.y ? b.y + b.height - h : area.y;
  return { x: Math.round(x), y: Math.round(y), width: WIDTH, height: Math.round(h) };
}

function placeTray(base) {
  const bounds = computeTrayBounds(base, lastWinHeight);
  win.setBounds(bounds, false);
}

function cancelOutsideClose() {
  if (outsideCloseTimer) {
    clearTimeout(outsideCloseTimer);
    outsideCloseTimer = null;
  }
}

function scheduleOutsideClose() {
  cancelOutsideClose();
  outsideCloseTimer = setTimeout(() => {
    outsideCloseTimer = null;
    if (isMenuOpen || isResizingPill || Date.now() < modeTransitionUntil) return;
    if (currentMode === "icon") return;
    const dotFocused = dot && !dot.isDestroyed() && dot.isVisible() && dot.isFocused();
    const winFocused = win && !win.isDestroyed() && win.isVisible() && win.isFocused();
    if (!dotFocused && !winFocused) {
      setMode("icon");
    }
  }, 150);
}

function setMode(mode) {
  cancelOutsideClose();
  modeTransitionUntil = Date.now() + 260;
  currentMode = mode;
  if (mode === "icon") {
    win.hide();
    dot.hide();
    mascot.showInactive();
  } else if (mode === "pill") {
    if (win.isVisible()) lastAnchorBounds = win.getBounds();
    win.hide();
    mascot.hide();
    placePill();
    dot.show();
    dot.focus();
  } else if (mode === "tray") {
    const anchor = dot.isVisible() ? dot.getBounds() : mascot.getBounds();
    lastAnchorBounds = anchor;
    mascot.hide();
    placeTray(anchor);
    dot.hide();
    win.show();
    win.focus();
  }
}

function cycleMode() {
  if (currentMode === "icon") setMode("pill");
  else if (currentMode === "pill") setMode("tray");
  else setMode("icon");
}

function saveAnchor(b) {
  try {
    fs.writeFileSync(DOT_FILE, JSON.stringify({ x: b.x, y: b.y }));
  } catch (e) {}
}

function setPreviewMood(m) {
  if (previewMoodTimer) { clearTimeout(previewMoodTimer); previewMoodTimer = null; }
  previewMood = m || null;
  if (previewMood) setMode("icon");
  tick();
  if (previewMood === "excited") {
    showBubble();
    previewMoodTimer = setTimeout(() => {
      previewMoodTimer = null;
      if (previewMood === "excited") { previewMood = null; tick(); }
    }, 6000);
  }
}

let discoverTimer = null;
let discoverKey = "";
function scheduleAutoDiscover() {
  const enabled = autoDiscoverEnabled();
  const key = enabled ? String(autoDiscoverSeconds()) : "off";
  if (discoverTimer && key === discoverKey) return;
  if (discoverTimer) { clearInterval(discoverTimer); discoverTimer = null; }
  discoverKey = key;
  if (!enabled) return;
  discoverTimer = setInterval(() => { discoverKaggleJobs().catch(() => {}); }, autoDiscoverSeconds() * 1000);
}

let lastCelebrate = { key: "", at: 0 };
function celebrateNewTask(job, idHint) {
  const key = job.name + "|" + ((job.config && (job.config.kernel || job.config.repo || job.config.url)) || "");
  const t = Date.now();
  if (lastCelebrate.key === key && t - lastCelebrate.at < 2000) return;
  lastCelebrate = { key, at: t };
  const id = idHint || (job.config && (job.config.kernel || job.config.repo || job.config.url)) || job.name;
  const ev = { new_task_event: { id, name: job.name, ts: t } };
  if (mascot && !mascot.isDestroyed()) mascot.webContents.send("new-task-event", ev);
  showBubble();
}

const BUBBLE_W = 300;
const BUBBLE_H = 64;
let bubbleTimer = null;
function showBubble() {
  if (!bubble || bubble.isDestroyed()) return;
  const base = mascot && mascot.isVisible() ? mascot.getBounds()
    : dot && dot.isVisible() ? dot.getBounds()
    : win && win.isVisible() ? win.getBounds()
    : mascot.getBounds();
  const area = screen.getDisplayNearestPoint({
    x: Math.round(base.x + base.width / 2),
    y: Math.round(base.y + base.height / 2),
  }).workArea;
  let y = base.y - BUBBLE_H - 8;
  let below = false;
  if (y < area.y) {
    y = base.y + base.height + 8;
    below = true;
  }
  let x = Math.round(base.x + base.width / 2 - BUBBLE_W / 2);
  x = Math.min(Math.max(x, area.x + 4), area.x + area.width - BUBBLE_W - 4);
  y = Math.min(Math.max(y, area.y + 4), area.y + area.height - BUBBLE_H - 4);
  bubble.setBounds({ x, y, width: BUBBLE_W, height: BUBBLE_H });
  bubble.webContents.send("bubble", { text: "New task found! Working on it...", below });
  bubble.showInactive();
  if (bubbleTimer) clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => {
    bubbleTimer = null;
    if (bubble && !bubble.isDestroyed()) bubble.hide();
  }, 6000);
}

function safeJobConfigs() {
  const out = [];
  for (const c of (config && config.jobs) || []) {
    const item = { name: c.name, type: c.type };
    for (const k of ["kind", "kernel", "repo", "workflow", "url", "field", "map", "token_env", "command", "expected_minutes"]) {
      if (c[k] !== undefined) item[k] = c[k];
    }
    out.push(item);
  }
  return out;
}

function sanitizeMcp(list) {
  return (Array.isArray(list) ? list : []).map((s) => {
    const env = {};
    for (const k of Object.keys(s.env || {})) env[k] = MASK;
    return {
      name: s.name || "",
      type: s.type === "remote" ? "remote" : "local",
      command: s.command || "",
      args: Array.isArray(s.args) ? s.args : [],
      url: s.url || "",
      enabled: s.enabled !== false,
      env,
    };
  });
}

let dashboardInitialTab = "jobs";
let pendingSwitchTab = null;
let pendingQuickAdd = false;

let isQuitting = false;
app.on("before-quit", () => { isQuitting = true; });

function bringDashboardFront(w) {
  if (!w || w.isDestroyed()) return;
  if (w.isMinimized()) w.restore();
  w.setAlwaysOnTop(true, "screen-saver");
  w.show();
  w.moveTop();
  w.focus();
  setTimeout(() => {
    if (w && !w.isDestroyed()) w.setAlwaysOnTop(false);
  }, 180);
}

function applyWindowAppIcon(w) {
  if (!w || w.isDestroyed() || !fs.existsSync(ICON_ICO)) return;
  try { w.setIcon(ICON_ICO); } catch (e) {}
  if (process.platform === "win32" && typeof w.setAppDetails === "function") {
    try {
      const wscriptExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
      w.setAppDetails({
        appId: "com.timertray.desktop",
        appIconPath: ICON_ICO,
        appIconIndex: 0,
        relaunchCommand: `"${wscriptExe}" "${LAUNCH_VBS}"`,
        relaunchDisplayName: "Timer Tray",
      });
    } catch (e) {}
  }
}

function openDashboard(initialTab = "jobs") {
  const tab = ["jobs", "local", "ntfy", "mcp", "integrations", "settings"].includes(initialTab) ? initialTab : "jobs";
  dashboardInitialTab = tab;
  if (dashboard && !dashboard.isDestroyed()) {
    pendingSwitchTab = tab;
    bringDashboardFront(dashboard);
    tick();
    return;
  }
  dashboard = new BrowserWindow({
    width: 920,
    height: 640,
    minWidth: 760,
    minHeight: 520,
    resizable: true,
    show: false,
    icon: ICON_ICO,
    backgroundColor: "#000000",
    title: "Timer Tray Dashboard",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  applyWindowAppIcon(dashboard);
  dashboard.loadFile(path.join(__dirname, "dashboard.html"));
  dashboard.once("ready-to-show", () => {
    bringDashboardFront(dashboard);
    tick();
  });
  dashboard.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      dashboard.hide();
    }
  });
  dashboard.on("closed", () => { dashboard = null; });
}

function menu() {
  isMenuOpen = true;
  cancelOutsideClose();
  Menu.buildFromTemplate([
    { label: "Open Settings & Dashboard", click: () => openDashboard("settings") },
    { label: "Phone Alerts", click: () => openDashboard("ntfy") },
    { type: "separator" },
    { label: "Mascot Icon", click: () => setMode("icon") },
    { label: "Small Timer Pill", click: () => setMode("pill") },
    { label: "Full Timer Tray", click: () => setMode("tray") },
    { type: "separator" },
    {
      label: "Icon Size",
      submenu: [
        ...[48, 64, 88, 112, 140].map((sz) => ({
          label: `${sz}px`,
          type: "radio",
          checked: Math.abs(mascotSize - sz) <= 4,
          click: () => { applyMascotSize(sz, true); tick(); },
        })),
      ],
    },
    {
      label: "Preview Mood",
      submenu: [
        { label: "Auto (Hover / Sleep)", click: () => setPreviewMood(null) },
        { type: "separator" },
        ...[
          ["working", "Working (Laptop)"],
          ["tinkering", "Tinkering (✳)"],
          ["reading", "Reading Logs"],
          ["coffee", "Drinking Coffee"],
          ["running", "Running"],
          ["cycling", "Cycling"],
          ["jogging", "Jogging"],
          ["searching", "Searching (Lens)"],
          ["digging", "Digging"],
          ["waiting", "Waiting (Queued)"],
          ["celebrating", "Celebrating"],
          ["failed", "Failed (Alert)"],
          ["smiling", "Smiling"],
          ["thinking", "Thinking"],
          ["blushing", "Blushing"],
          ["waking", "Waking"],
          ["sleeping", "Sleeping"],
          ["normal", "Normal"],
          ["excited", "Excited (Running)"],
        ].map(([m, label]) => ({
          label,
          click: () => setPreviewMood(m),
        })),
      ],
    },
    { type: "separator" },
    { label: "Refresh now (sync all tasks & services)", click: () => refreshAll() },
    { label: paused ? "Resume timer display" : "Pause timer display", click: () => { paused = !paused; tick(); } },
    { label: "Open config.json", click: () => shell.openPath(CONFIG_PATH) },
    { label: "Quick Add Job", click: () => { pendingQuickAdd = true; openDashboard("jobs"); } },
    { label: "Send test alert", click: () => { notifier.sendAsync("Test alert", "Your phone is connected.", 4, true).then((r) => { new Notification({ title: r.ok ? "Test alert delivered" : "Test alert FAILED", body: r.ok ? "Sent to " + (settings.ntfy_server || "https://ntfy.sh") : (r.error || "Unknown error") }).show(); tick(); }); } },
    { label: "Clear finished local jobs", click: () => localJobs().filter((j) => ["finished", "cancelled", "interrupted"].includes(j.status)).forEach((j) => fs.rmSync(j.file, { force: true })) },
    { type: "separator" },
    { label: "Quit Timer Tray", click: () => app.quit() },
  ]).popup({
    callback: () => {
      isMenuOpen = false;
      if (currentMode === "pill" && dot.isVisible()) dot.focus();
      else if (currentMode === "tray" && win.isVisible()) win.focus();
    },
  });
}

function alertDone(j) {
  const manualExit = j.status === "interrupted" && j.source === "manual";
  const title = manualExit
    ? j.name + ": ended (result unknown)"
    : j.name + ": " + j.status.toUpperCase();
  let message = "Time: " + j.elapsed + ".";
  if (manualExit) {
    message += " Start with jobrun.py to capture exact exit status.";
  } else if (j.status === "failed" && settings.send_reason) {
    const why = j.reason || j.problem;
    if (why) message += " Reason: " + why.slice(0, 200);
  }
  try { new Notification({ title, body: message }).show(); } catch (e) {}
  shell.beep();
  notifier.send(title, message, j.status === "failed" ? 4 : 3, important.has(j.name) || j.important === true);
}

function checkSlow(j) {
  const target = j.expected || j.last_duration || 0;
  const key = (j.job_id || j.name) + j.watch_start;
  if (j.status !== "running" || !target || slow.has(key) || now() - j.started_at < target * 1.5) return;
  slow.add(key);
  notifier.send(j.name + ": taking longer than usual", "Running for " + j.elapsed + ".", 4);
}

let intStatusCache = { key: "", at: 0, data: null };

function integrationCtx(list, jobCfgs) {
  const active = list.filter((j) => ACTIVE.includes(j.status));
  const customCfg = (jobCfgs || []).some((j) => j.type !== "kaggle" && j.type !== "github");
  return {
    activeTypes: {
      kaggle: active.some((j) => j.type === "kaggle"),
      github: active.some((j) => j.type === "github"),
      custom: active.some((j) => j.type !== "kaggle" && j.type !== "github"),
    },
    claude_desktop_active: active.some((j) => /claude/i.test(String(j.source || ""))),
    has_custom_setup: (Array.isArray(settings.mcp_servers) && settings.mcp_servers.length > 0) || customCfg,
  };
}

function integrationStatus(jobCfgs, list, fresh) {
  const ctx = integrationCtx(list, jobCfgs);
  const key = JSON.stringify(ctx);
  const t = Date.now();
  if (!fresh && intStatusCache.data && intStatusCache.key === key && t - intStatusCache.at < 1500) {
    return intStatusCache.data;
  }
  const data = integrations.statusAll({ ctx });
  intStatusCache = { key, at: t, data };
  return data;
}

function parseIsoTs(v) {
  if (!v) return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const s = String(v).trim();
  if (!s) return 0;
  const norm = s.includes("T") ? s : s.replace(" ", "T");
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(norm);
  const ms = Date.parse(hasTz ? norm : norm + "Z");
  return Number.isFinite(ms) ? ms / 1000 : 0;
}

function jobStatusRank(status) {
  if (status === "needs_input" || status === "waiting") return 0;
  if (status === "running") return 1;
  if (status === "queued") return 2;
  if (status === "failed") return 3;
  if (status === "finished" || status === "cancelled") return 4;
  return 5;
}

function jobRecencyTs(j) {
  const rank = jobStatusRank(j.status);
  if (rank <= 2) {
    return Number(j.started_at || 0) || parseIsoTs(j.last_run_time) || Number(j.watch_start || 0) || Number(j.checked_at || 0);
  }
  return Number(j.ended_at || 0) || parseIsoTs(j.last_run_time) || Number(j.started_at || 0) || Number(j.checked_at || 0);
}

function sortJobsByPriority(list) {
  return list.sort((a, b) => {
    const ra = jobStatusRank(a.status);
    const rb = jobStatusRank(b.status);
    if (ra !== rb) return ra - rb;
    return jobRecencyTs(b) - jobRecencyTs(a);
  });
}

function currentDashboardList() {
  const list = [...jobs, ...localJobs()].map(view);
  return sortJobsByPriority(list);
}

function tick() {
  const list = sortJobsByPriority([...jobs, ...localJobs()].map(view));
  const agentTasks = checkAgentTasks(now());
  const ALERTABLE_PREV = [...ACTIVE, "needs_input", "monitoring_lost"];
  const NOTIFY_END = [...DONE, "interrupted"];
  list.forEach((j) => {
    const key = j.job_id || j.name;
    const original = jobs.find((x) => (x.job_id || x.name) === key);
    if (NOTIFY_END.includes(j.status) && ALERTABLE_PREV.includes(seen[key]) && (!original || original.last_alerted !== j.status)) {
      alertDone(j);
      if (original) original.last_alerted = j.status;
    }
    // Attention alert for needs_input (one per transition, deduplicated via seen[key] for local/MCP jobs AND last_alerted for tracked jobs).
    const wasNeedsInput = seen[key] === "needs_input";
    if (j.status === "needs_input" && !wasNeedsInput && (!original || original.last_alerted !== "needs_input")) {
      const title = j.name + ": NEEDS INPUT";
      const message = (j.message || "A job is waiting for your attention.") + ".";
      try { new Notification({ title, body: message }).show(); } catch (e) {}
      shell.beep();
      notifier.send(title, message, 4, true);
      if (original) original.last_alerted = "needs_input";
    } else if (original && original.last_alerted === "needs_input" && j.status !== "needs_input") {
      // Reset so a future needs_input transition re-alerts.
      original.last_alerted = null;
    }
    seen[key] = j.status;
    checkSlow(j);
  });
  notifier.tick();
  const first = list.find((j) => ACTIVE.includes(j.status));
  const fallback = !first && list.length ? list[0] : null;
  const short = first ? first.countdown || first.elapsed : (fallback ? fallback.elapsed : "");
  if (MAC) tray.setTitle(first ? short : "", { fontType: "monospacedDigit" });
  tray.setToolTip(
    first
      ? first.name + "  " + short
      : fallback
        ? fallback.name + " (" + fallback.status + ")  " + short
        : "Timer Tray",
  );

  // Dynamic taskbar tray icon (blue=running, yellow=queued, red=failed, green=complete, gray=idle)
  const running = list.some((j) => j.status === "running");
  const queued = list.some((j) => j.status === "queued");
  const active = running || queued;
  const failed = list.some((j) => j.status === "failed" || j.problem) || !config;
  const done = list.some((j) => j.status === "finished");
  const color = failed && !active ? "red" : running ? "blue" : queued ? "yellow" : failed ? "red" : done ? "green" : "gray";
  if (color !== lastTrayColor) {
    lastTrayColor = color;
    tray.setImage(icons[color].resize({ width: 24, height: 24 }));
  }

  try {
    fs.writeFileSync(STATUS + ".tmp", JSON.stringify({ updated: now(), jobs: list, agent_alerts: agentAlerted }));
    fs.renameSync(STATUS + ".tmp", STATUS);
  } catch (e) {}

  const data = {
    jobs: list,
    agent_tasks: agentTasks,
    alerts: notifier.pendingList(),
    paused,
    refreshing,
    refresh_note: refreshNote,
    preview_mood: previewMood,
    error: config ? "" : "config.json is missing or not valid JSON",
    settings: {
      autostart: isAutostartEnabled(),
      mascot_size: mascotSize,
      poll_seconds: poll,
      ntfy_topic: settings.ntfy_topic || "",
      send_reason: !!settings.send_reason,
      auto_discover: autoDiscoverEnabled(),
      auto_discover_seconds: autoDiscoverSeconds(),
      ntfy_server: settings.ntfy_server || "https://ntfy.sh",
      ntfy_enabled: typeof settings.ntfy_enabled === "boolean" ? settings.ntfy_enabled : !(settings.telegram_enabled !== false && settings.telegram_bot_token && settings.telegram_chat_id),
      telegram_enabled: settings.telegram_enabled !== false && !!(settings.telegram_bot_token && settings.telegram_chat_id),
      telegram_bot_token_set: !!(settings.telegram_bot_token && String(settings.telegram_bot_token).trim()),
      telegram_chat_id: settings.telegram_chat_id ? String(settings.telegram_chat_id) : "",
      discord_enabled: !!settings.discord_enabled,
      discord_webhook_set: !!(settings.discord_webhook_url && String(settings.discord_webhook_url).trim()),
      webhook_enabled: !!settings.webhook_enabled,
      webhook_url_set: !!(settings.webhook_url && String(settings.webhook_url).trim()),
      local_detect_enabled: !!settings.local_detect_enabled,
      local_detect_grace_seconds: Number(settings.local_detect_grace_seconds || 90),
      repeat_seconds: Number(settings.repeat_seconds || 120),
      repeat_times: Number(settings.repeat_times || 5),
      sync_offset_s: Number(settings.sync_offset_s || 0),
      min_minutes: agentMinMinutes(),
    },
  };
  win.webContents.send("data", data);
  dot.webContents.send("data", data);
  mascot.webContents.send("data", data);
  if (dashboard && !dashboard.isDestroyed() && !dashboard.webContents.isDestroyed()) {
    const jobCfgs = safeJobConfigs();
    const extraDash = {
      jobs_config: jobCfgs,
      mcp_servers: sanitizeMcp(settings.mcp_servers),
      notifier_state: notifier.getState(),
      agent_tasks: agentTasks,
    };
    if (dashboard.isVisible()) extraDash.integrations_status = integrationStatus(jobCfgs, list);
    if (pendingSwitchTab) {
      extraDash.switch_tab = pendingSwitchTab;
      pendingSwitchTab = null;
    }
    if (pendingQuickAdd) {
      extraDash.quick_add = true;
      pendingQuickAdd = false;
    }
    dashboard.webContents.send("dashboard-data", Object.assign({}, data, extraDash));
  }
}

function parseJsonObject(text, label) {
  if (text === undefined || text === null || String(text).trim() === "") return undefined;
  let obj = text;
  if (typeof text === "string") {
    try { obj = JSON.parse(text); } catch (e) { throw new Error(label + " must be valid JSON"); }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error(label + " must be a JSON object");
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[String(k)] = String(v);
  return out;
}

function buildJobEntry(j) {
  const name = String(j.name || "").trim();
  if (!name) throw new Error("Job name is required");
  if (name.length > 80) throw new Error("Job name is too long (max 80)");
  const type = String(j.type || "").trim();
  if (!["kaggle", "github", "http", "command"].includes(type)) throw new Error("Unsupported job type");
  const entry = { name, type };
  const kind = String(j.kind || "").trim();
  if (kind) entry.kind = kind;
  const exp = Number(j.expected_minutes);
  if (Number.isFinite(exp) && exp > 0) entry.expected_minutes = exp;
  if (type === "kaggle") {
    const kernel = String(j.kernel || "").trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(kernel)) throw new Error("Kernel must look like owner/notebook");
    entry.kernel = kernel;
    if (!entry.kind) entry.kind = "Notebook";
  } else if (type === "github") {
    const repo = String(j.repo || "").trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("Repo must look like owner/repo");
    entry.repo = repo;
    const workflow = String(j.workflow || "").trim();
    if (workflow) entry.workflow = workflow;
    const runId = Number(j.run_id);
    if (Number.isFinite(runId) && runId > 0) entry.run_id = runId;
  } else if (type === "http") {
    const url = String(j.url || "").trim();
    if (!/^https?:\/\/\S+$/i.test(url)) throw new Error("HTTP URL must start with http:// or https://");
    entry.url = url;
    const field = String(j.field || "").trim();
    if (field) entry.field = field;
    const progressField = String(j.progress_field || "").trim();
    if (progressField) entry.progress_field = progressField;
    const messageField = String(j.message_field || "").trim();
    if (messageField) entry.message_field = messageField;
    const tokenEnv = String(j.token_env || "").trim();
    if (tokenEnv) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) throw new Error("Token variable name is invalid");
      entry.token_env = tokenEnv;
    }
    const map = parseJsonObject(j.map, "Status map");
    if (map) entry.map = map;
  } else if (type === "command") {
    let cmd = j.command;
    if (typeof cmd === "string") {
      const text = cmd.trim();
      if (!text) throw new Error("Command is required");
      if (text.startsWith("[")) {
        try { cmd = JSON.parse(text); } catch (e) { throw new Error("Command JSON array is invalid"); }
      } else {
        cmd = text.split(/\s+/);
      }
    }
    if (!Array.isArray(cmd) || !cmd.length || !cmd.every((x) => typeof x === "string" && x.length)) {
      throw new Error("Command must be a non-empty command line or JSON array of strings");
    }
    entry.command = cmd;
    const map = parseJsonObject(j.map, "Status map");
    if (map) entry.map = map;
  }
  return entry;
}

function dashJobSave(payload) {
  const j = payload && payload.job;
  if (!j) throw new Error("Missing job");
  const originalName = payload.originalName ? String(payload.originalName) : "";
  const entry = buildJobEntry(j);
  const cfg = readJson(CONFIG_PATH, {}) || {};
  cfg.jobs = Array.isArray(cfg.jobs) ? cfg.jobs : [];
  const idx = originalName ? cfg.jobs.findIndex((c) => c.name === originalName) : -1;
  if (originalName && idx < 0) throw new Error("Original job not found (it may have been removed)");
  if (cfg.jobs.some((c, i) => i !== idx && c.name === entry.name)) {
    throw new Error('A job named "' + entry.name + '" already exists');
  }
  if (idx >= 0) {
    cfg.jobs[idx] = entry;
    if (originalName !== entry.name && Array.isArray(cfg.important)) {
      cfg.important = cfg.important.map((n) => (n === originalName ? entry.name : n));
    }
  } else {
    cfg.jobs.push(entry);
  }
  writeConfigAtomic(cfg);
  reloadConfigJobs();
  for (const jn of jobs) {
    if (!scheduledChecks.has(jn)) {
      scheduledChecks.add(jn);
      setTimeout(() => check(jn), 0);
    }
  }
  refreshAll().catch(() => {});
  tick();
  return { ok: true };
}

function dashJobRemove(payload) {
  const name = String((payload && payload.name) || "");
  const cfg = readJson(CONFIG_PATH, {}) || {};
  cfg.jobs = Array.isArray(cfg.jobs) ? cfg.jobs : [];
  const idx = cfg.jobs.findIndex((c) => c.name === name);
  if (idx < 0) throw new Error("Job not found");
  cfg.jobs.splice(idx, 1);
  writeConfigAtomic(cfg);
  reloadConfigJobs();
  tick();
  return { ok: true };
}

function dashSetAutoDiscover(v) {
  const cfg = readJson(CONFIG_PATH, {}) || {};
  cfg.auto_discover = !(v && v.enabled === false);
  if (v && v.seconds !== undefined) cfg.auto_discover_seconds = Math.max(20, parseInt(v.seconds, 10) || 30);
  writeConfigAtomic(cfg);
  config = settings = cfg;
  scheduleAutoDiscover();
  if (cfg.auto_discover) setTimeout(() => { discoverKaggleJobs().catch(() => {}); }, 500);
  tick();
  return { ok: true };
}

function dashSaveSettings(v) {
  if (!v) throw new Error("Missing settings");
  const cfg = readJson(CONFIG_PATH, {}) || {};
  if (typeof v.autostart === "boolean") setAutostart(v.autostart);
  if (v.mascot_size !== undefined) {
    applyMascotSize(Number(v.mascot_size) || 64, false);
    cfg.mascot_size = mascotSize;
  }
  if (v.poll_seconds !== undefined) {
    poll = Math.max(30, parseInt(v.poll_seconds, 10) || 60);
    cfg.poll_seconds = poll;
  }
  if (typeof v.ntfy_topic === "string") cfg.ntfy_topic = v.ntfy_topic.trim();
  if (typeof v.ntfy_enabled === "boolean") cfg.ntfy_enabled = v.ntfy_enabled;
  if (typeof v.telegram_enabled === "boolean") cfg.telegram_enabled = v.telegram_enabled;
  if (typeof v.telegram_chat_id === "string") cfg.telegram_chat_id = v.telegram_chat_id.trim();
  if (v.clear_telegram_token === true) {
    delete cfg.telegram_bot_token;
  } else if (typeof v.telegram_bot_token === "string") {
    const tok = v.telegram_bot_token.trim();
    if (tok && tok !== MASK) cfg.telegram_bot_token = tok;
  }
  if (typeof v.discord_enabled === "boolean") cfg.discord_enabled = v.discord_enabled;
  if (v.clear_discord_webhook === true) {
    delete cfg.discord_webhook_url;
  } else if (typeof v.discord_webhook_url === "string") {
    const u = v.discord_webhook_url.trim();
    if (u && u !== MASK) {
      if (!/^https:\/\/(ptb\.|canary\.)?discord(app)?\.com\/api\/webhooks\//i.test(u)) {
        throw new Error("Discord webhook must start with https://discord.com/api/webhooks/");
      }
      cfg.discord_webhook_url = u;
    }
  }
  if (typeof v.webhook_enabled === "boolean") cfg.webhook_enabled = v.webhook_enabled;
  if (v.clear_webhook_url === true) {
    delete cfg.webhook_url;
  } else if (typeof v.webhook_url === "string") {
    const u = v.webhook_url.trim();
    if (u && u !== MASK) {
      if (!/^https?:\/\/\S+$/i.test(u)) throw new Error("Webhook URL must start with http:// or https://");
      cfg.webhook_url = u;
    }
  }
  if (typeof v.local_detect_enabled === "boolean") cfg.local_detect_enabled = v.local_detect_enabled;
  if (v.local_detect_grace_seconds !== undefined) {
    cfg.local_detect_grace_seconds = Math.max(10, parseInt(v.local_detect_grace_seconds, 10) || 90);
  }
  if (typeof v.ntfy_server === "string") {
    const srv = v.ntfy_server.trim().replace(/\/+$/, "") || "https://ntfy.sh";
    if (!/^https?:\/\/\S+$/i.test(srv)) throw new Error("ntfy server must start with http:// or https://");
    cfg.ntfy_server = srv;
  }
  if (v.repeat_seconds !== undefined) {
    cfg.repeat_seconds = Math.max(10, parseInt(v.repeat_seconds, 10) || 120);
  }
  if (v.repeat_times !== undefined) {
    cfg.repeat_times = Math.max(1, parseInt(v.repeat_times, 10) || 5);
  }
  if (v.sync_offset_s !== undefined) {
    const off = Number(v.sync_offset_s);
    if (Number.isFinite(off)) cfg.sync_offset_s = off;
  }
  if (v.min_minutes !== undefined) {
    const mm = Number(v.min_minutes);
    if (Number.isFinite(mm)) cfg.min_minutes = Math.max(0, mm);
  }
  if (typeof v.send_reason === "boolean") cfg.send_reason = v.send_reason;
  if (typeof v.auto_discover === "boolean") cfg.auto_discover = v.auto_discover;
  if (v.auto_discover_seconds !== undefined) {
    cfg.auto_discover_seconds = Math.max(20, parseInt(v.auto_discover_seconds, 10) || 30);
  }
  writeConfigAtomic(cfg);
  config = settings = cfg;
  notifier = makeNotifier(settings);
  scheduleAutoDiscover();
  tick();
  return { ok: true };
}

function dashSaveMcp(payload) {
  const list = payload && Array.isArray(payload.servers) ? payload.servers : [];
  const cfg = readJson(CONFIG_PATH, {}) || {};
  const existing = Array.isArray(cfg.mcp_servers) ? cfg.mcp_servers : [];
  const priorByName = new Map(existing.map((s) => [s.name, s]));
  const names = new Set();
  const out = [];
  for (const s of list) {
    const name = String((s && s.name) || "").trim();
    if (!name) throw new Error("MCP server name is required");
    if (name.length > 80) throw new Error("MCP server name is too long");
    if (names.has(name)) throw new Error("Duplicate MCP server name: " + name);
    names.add(name);
    const type = s.type === "remote" ? "remote" : "local";
    const server = { name, type, enabled: s.enabled !== false };
    if (type === "local") {
      const command = String(s.command || "").trim();
      if (!command) throw new Error('Local MCP server "' + name + '" needs a command');
      server.command = command;
      server.args = Array.isArray(s.args) ? s.args.map((a) => String(a)) : [];
    } else {
      const url = String(s.url || "").trim();
      if (!/^https?:\/\/\S+$/i.test(url)) throw new Error('Remote MCP server "' + name + '" needs an http(s) URL');
      server.url = url;
    }
    const prior = priorByName.get(String(s.origName || name)) || priorByName.get(name) || {};
    const priorEnv = prior && prior.env && typeof prior.env === "object" ? prior.env : {};
    const srcEnv = s.env && typeof s.env === "object" ? s.env : {};
    const env = {};
    for (const [k0, v0] of Object.entries(srcEnv)) {
      const key = String(k0).trim();
      if (!key) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("Invalid env variable name: " + key);
      if (v0 === MASK) {
        if (Object.prototype.hasOwnProperty.call(priorEnv, key)) env[key] = priorEnv[key];
      } else if (v0 !== undefined && v0 !== null && String(v0) !== "") {
        env[key] = String(v0);
      }
    }
    if (Object.keys(env).length) server.env = env;
    out.push(server);
  }
  cfg.mcp_servers = out;
  writeConfigAtomic(cfg);
  config = settings = cfg;
  tick();
  return { ok: true, mcp_servers: sanitizeMcp(out) };
}

async function testConnection(service, override = {}) {
  if (service === "kaggle") {
    try {
      const verOut = await cli("kaggle", ["--version"]);
      const ver = verOut.trim().split(/\r?\n/)[0] || "kaggle CLI";
      await cli("kaggle", ["kernels", "list", "--mine", "--page-size", "1", "--csv"]);
      return { ok: true, detail: ver + " \u2014 authenticated" };
    } catch (e) {
      return { ok: false, detail: String((e && e.message) || e).slice(0, 160) };
    }
  }
  if (service === "github") {
    try {
      const out = (await cli("gh", ["auth", "status"])).trim();
      const line = out.split(/\r?\n/).find((l) => l.trim()) || "GitHub CLI authenticated";
      return { ok: true, detail: line.slice(0, 160) };
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/ENOENT|not recognized|not found/i.test(msg)) return { ok: false, detail: "GitHub CLI (gh) is not installed or not in PATH" };
      return { ok: false, detail: msg.slice(0, 160) };
    }
  }
  if (service === "ntfy") {
    const topic = String((override && override.topic !== undefined ? override.topic : settings.ntfy_topic) || "").trim();
    const server = String((override && override.server !== undefined ? override.server : settings.ntfy_server) || "https://ntfy.sh").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/\S+$/i.test(server)) return { ok: false, detail: "Server URL must start with http:// or https://" };
    try {
      const res = await fetch(server + "/v1/health", { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return { ok: false, detail: server + " returned HTTP " + res.status };
      return { ok: true, detail: topic ? server + " healthy \u2014 topic configured" : server + " healthy (add a topic & save)" };
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 100);
      const hint = /ntfy\.sh/i.test(server) ? " \u2014 ntfy.sh appears blocked/timed out on this network; try https://ntfy.adminforge.de." : "";
      return { ok: false, detail: server + " unreachable (" + msg + ")" + hint };
    }
  }
  throw new Error("Unknown service");
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(() => {
    app.setAppUserModelId("com.timertray.desktop");
    if (app.dock) app.dock.hide();
    startAgentWatcher();
    const common = {
      show: false,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      icon: ICON_ICO,
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    };
    const startPos = mascotStart();
    mascot = new BrowserWindow({
      ...common,
      ...startPos,
      width: mascotSize,
      height: mascotSize,
      transparent: true,
      hasShadow: false,
      backgroundColor: "#00000000",
      focusable: false,
      thickFrame: false,
    });
    dot = new BrowserWindow({
      ...common,
      ...startPos,
      width: pillW,
      height: pillH,
      transparent: true,
      hasShadow: false,
      backgroundColor: "#00000000",
      focusable: true,
      thickFrame: false,
    });
    win = new BrowserWindow({
      ...common,
      width: WIDTH,
      height: lastWinHeight,
      minWidth: WIDTH,
      maxWidth: WIDTH,
      minHeight: 140,
      maxHeight: 520,
      resizable: true,
      transparent: true,
      hasShadow: false,
      thickFrame: false,
      backgroundColor: "#00000000",
    });
    dot.on("blur", scheduleOutsideClose);
    win.on("blur", scheduleOutsideClose);
    dot.on("focus", cancelOutsideClose);
    win.on("focus", cancelOutsideClose);
    bubble = new BrowserWindow({
      show: false,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      transparent: true,
      hasShadow: false,
      thickFrame: false,
      width: BUBBLE_W,
      height: BUBBLE_H,
      icon: ICON_ICO,
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    bubble.setIgnoreMouseEvents(true);
    for (const w of [mascot, dot, win, bubble]) {
      w.setAlwaysOnTop(true, "floating");
      w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    mascot.loadFile(path.join(__dirname, "mascot.html"));
    dot.loadFile(path.join(__dirname, "dot.html"));
    win.loadFile(path.join(__dirname, "index.html"));
    bubble.loadFile(path.join(__dirname, "bubble.html"));

    tray = new Tray(icons.blue.resize({ width: 24, height: 24 }));
    tray.on("click", cycleMode);
    tray.on("right-click", menu);

    ipcMain.on("action", (e, action, value) => {
      if (action === "open" && String(value).startsWith("https://")) {
        shell.openExternal(value);
      }
      if (action === "mode") setMode(value);
      if (action === "toggle") cycleMode();
      if (action === "hide") setMode("pill");
      if (action === "quit") app.quit();
      if (action === "quit-confirm") {
        dialog
          .showMessageBox({
            type: "question",
            title: "Quit Timer Tray",
            message: "Quit Timer Tray?",
            detail: "Desktop monitoring and local alerts will stop until you reopen Timer Tray.",
            buttons: ["Cancel", "Quit"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          })
          .then((r) => {
            if (r && r.response === 1) app.quit();
          })
          .catch(() => {});
      }
      if (action === "refresh") refreshAll();
      if (action === "pause-toggle") { paused = !paused; tick(); }
      if (action === "open-config") shell.openPath(CONFIG_PATH);
      if (action === "dashboard") openDashboard(typeof value === "string" ? value : "jobs");
      if (action === "test-alert") notifier.sendAsync("Test alert", "Your phone is connected.", 4, true).then((r) => { new Notification({ title: r.ok ? "Test alert delivered" : "Test alert FAILED", body: r.ok ? "Sent to " + (settings.ntfy_server || "https://ntfy.sh") : (r.error || "Unknown error") }).show(); tick(); });
      if (action === "set-mascot-size") {
        applyMascotSize(Number(value) || 64, false);
      }
      if (action === "nudge-mascot-size") {
        applyMascotSize(mascotSize + (Number(value) || 0), true);
        tick();
      }
      if (action === "save-settings" && value) {
        setAutostart(!!value.autostart);
        if (value.mascot_size) applyMascotSize(Number(value.mascot_size), false);
        poll = Math.max(30, parseInt(value.poll_seconds, 10) || 60);
        const cfg = readJson(CONFIG_PATH, {}) || {};
        cfg.poll_seconds = poll;
        cfg.mascot_size = mascotSize;
        cfg.ntfy_topic = String(value.ntfy_topic || "");
        cfg.send_reason = !!value.send_reason;
        writeConfigAtomic(cfg);
        config = settings = cfg;
        notifier = makeNotifier(settings);
        scheduleAutoDiscover();
        tick();
      }
      if (action === "menu") menu();
      if (action === "seen") {
        if (value && value.id) notifier.seen(value.id);
        else notifier.seenAll();
      }
      if (action === "drag-mascot") {
        const pos = clampPos(value.x, value.y, mascotSize, mascotSize);
        mascot.setBounds({ x: pos.x, y: pos.y, width: mascotSize, height: mascotSize });
      }
      if (action === "dropped-mascot") saveAnchor(mascot.getBounds());
      if (action === "drag-pill") {
        const pos = clampPos(value.x, value.y, pillW, pillH);
        dot.setBounds({ x: pos.x, y: pos.y, width: pillW, height: pillH }, false);
        lastAnchorBounds = { x: pos.x, y: pos.y, width: pillW, height: pillH };
        mascot.setBounds({ x: pos.x + pillW - mascotSize, y: pos.y + pillH - mascotSize, width: mascotSize, height: mascotSize });
      }
      if (action === "dropped-pill") saveAnchor(mascot.getBounds());
      if (action === "resize-pill-start") {
        isResizingPill = true;
        cancelOutsideClose();
      }
      if (action === "resize-pill" && value) {
        const cur = dot.getBounds();
        const nw = Math.min(MAX_PILL_W, Math.max(MIN_PILL_W, Math.round(Number(value.w) || pillW)));
        const nh = Math.min(MAX_PILL_H, Math.max(MIN_PILL_H, Math.round(Number(value.h) || pillH)));
        const pos = clampPos(cur.x, cur.y, nw, nh);
        pillW = nw;
        pillH = nh;
        dot.setBounds({ x: pos.x, y: pos.y, width: pillW, height: pillH }, false);
        lastAnchorBounds = { x: pos.x, y: pos.y, width: pillW, height: pillH };
        mascot.setBounds({ x: pos.x + pillW - mascotSize, y: pos.y + pillH - mascotSize, width: mascotSize, height: mascotSize });
      }
      if (action === "resize-pill-end") {
        isResizingPill = false;
        const cfg = readJson(CONFIG_PATH, {}) || {};
        cfg.pill_width = pillW;
        cfg.pill_height = pillH;
        try { writeConfigAtomic(cfg); } catch (e) {}
        config = settings = cfg;
        saveAnchor(mascot.getBounds());
      }
      if (action === "height") {
        const h = Math.min(Math.max(Math.ceil(value), 140), 500);
        if (Math.abs(h - lastWinHeight) > 1) {
          lastWinHeight = h;
          const anchor = lastAnchorBounds || (dot.isVisible() ? dot.getBounds() : mascot.getBounds());
          const bounds = computeTrayBounds(anchor, h);
          win.setBounds(bounds, false);
        }
      }
    });

    ipcMain.handle("dash", async (e, method, payload) => {
      if (!dashboard || dashboard.isDestroyed() || e.sender !== dashboard.webContents) {
        return { ok: false, error: "Dashboard IPC unavailable" };
      }
      try {
        switch (method) {
          case "hello":
            tick();
            return { ok: true, initial_tab: dashboardInitialTab };
          case "refresh":
            refreshAll().catch(() => {});
            return { ok: true };
          case "open":
            if (payload && typeof payload.url === "string" && payload.url.startsWith("https://")) {
              shell.openExternal(payload.url);
            }
            return { ok: true };
          case "job-save":
            return dashJobSave(payload);
          case "job-remove":
            return dashJobRemove(payload);
          case "set-auto-discover":
            return dashSetAutoDiscover(payload);
          case "save-settings":
            return dashSaveSettings(payload);
          case "mcp-save":
            return dashSaveMcp(payload);
          case "integrations-status":
            return integrationStatus(safeJobConfigs(), currentDashboardList(), true);
          case "integration-plan":
            return integrations.plan(payload && payload.id, { action: payload && payload.action, env: process.env });
          case "integration-connect": {
            if (!payload || payload.confirm !== true) return { ok: false, error: "Confirmation required" };
            const r = integrations.connect(payload.id, { confirm: true, env: process.env });
            intStatusCache = { key: "", at: 0, data: null };
            tick();
            return r;
          }
          case "integration-disconnect": {
            if (!payload || payload.confirm !== true) return { ok: false, error: "Confirmation required" };
            const r = integrations.disconnect(payload.id, { confirm: true, env: process.env });
            intStatusCache = { key: "", at: 0, data: null };
            tick();
            return r;
          }
          case "test":
            return await testConnection(payload && payload.service, payload || {});
          case "open-config":
            shell.openPath(CONFIG_PATH);
            return { ok: true };
          case "seen":
            if (payload && payload.id) notifier.seen(payload.id);
            tick();
            return { ok: true };
          case "seen-all":
            notifier.seenAll();
            tick();
            return { ok: true };
          case "copy":
            clipboard.writeText(String((payload && payload.text) || ""));
            return { ok: true };
          case "gen-topic":
            return { ok: true, topic: "jobs-" + crypto.randomBytes(12).toString("hex") };
          case "qr": {
            const qrText = String((payload && payload.text) || "").trim();
            if (!qrText) return { ok: false, error: "Empty QR payload" };
            const dataUrl = await QRCode.toDataURL(qrText, {
              width: 220,
              margin: 2,
              errorCorrectionLevel: "M",
              color: { dark: "#0f172a", light: "#ffffff" },
            });
            return { ok: true, dataUrl };
          }
          case "telegram-bot-info": {
            const rawTok = payload && typeof payload.token === "string" ? payload.token.trim() : "";
            const useTok = rawTok && rawTok !== MASK ? rawTok : String(settings.telegram_bot_token || "").trim();
            const info = await notifier.getTelegramBotInfo(useTok);
            if (!info.ok || !info.url) return info;
            const dataUrl = await QRCode.toDataURL(info.url, {
              width: 220,
              margin: 2,
              errorCorrectionLevel: "M",
              color: { dark: "#0f172a", light: "#ffffff" },
            });
            return { ...info, dataUrl };
          }
          case "telegram-detect-chat": {
            const rawTok = payload && typeof payload.token === "string" ? payload.token.trim() : "";
            const useTok = rawTok && rawTok !== MASK ? rawTok : String(settings.telegram_bot_token || "").trim();
            return await notifier.detectTelegramChat(useTok);
          }
          case "test-telegram": {
            const rawTok = payload && typeof payload.token === "string" ? payload.token.trim() : "";
            const useTok = rawTok && rawTok !== MASK ? rawTok : String(settings.telegram_bot_token || "").trim();
            const useCid = payload && typeof payload.chat_id === "string" && payload.chat_id.trim()
              ? payload.chat_id.trim()
              : String(settings.telegram_chat_id || "").trim();
            if (!useTok || !useCid) {
              return { ok: false, error: "Enter your Telegram Bot Token and Chat ID first." };
            }
            const tr = await notifier.sendTelegramAsync(
              "Timer Tray Telegram Test",
              "Your phone is connected! Desktop Timer Tray alerts will arrive right here.",
              useTok,
              useCid,
            );
            return tr;
          }
          case "test-discord": {
            const rawUrl = payload && typeof payload.url === "string" ? payload.url.trim() : "";
            const useUrl = rawUrl && rawUrl !== MASK ? rawUrl : String(settings.discord_webhook_url || "").trim();
            if (!useUrl) return { ok: false, error: "Enter and save your Discord webhook URL first." };
            return await notifier.sendDiscordAsync(
              "Timer Tray Discord Test",
              "Your phone/desktop Discord alert channel is connected!",
              useUrl,
            );
          }
          case "test-webhook": {
            const rawUrl = payload && typeof payload.url === "string" ? payload.url.trim() : "";
            const useUrl = rawUrl && rawUrl !== MASK ? rawUrl : String(settings.webhook_url || "").trim();
            if (!useUrl) return { ok: false, error: "Enter and save your Webhook URL first." };
            return await notifier.sendWebhookAsync(
              "Timer Tray Webhook Test",
              "Your custom webhook alert channel is connected!",
              useUrl,
            );
          }
          case "scan-local": {
            try {
              const out = await new Promise((resolve, reject) => {
                execFile(
                  PYTHON,
                  [path.join(HOME, "local_detect.py")],
                  { timeout: 30000, windowsHide: true, env: { ...process.env, PYTHONWARNINGS: "ignore" } },
                  (err, stdout) => {
                    if (err && !stdout) reject(new Error(err.message));
                    else resolve(String(stdout || ""));
                  },
                );
              });
              const s = out.indexOf("{");
              const e = out.lastIndexOf("}");
              if (s < 0 || e <= s) throw new Error("Scanner returned no JSON output");
              const parsed = JSON.parse(out.slice(s, e + 1));
              return { ok: true, ...parsed };
            } catch (err) {
              return { ok: false, error: String((err && err.message) || err).slice(0, 200) };
            }
          }
          case "local-track": {
            const pid = Number(payload && payload.pid);
            if (!Number.isInteger(pid) || pid <= 0) throw new Error("Valid PID is required");
            const name = String((payload && payload.name) || `PID ${pid}`).trim().slice(0, 80);
            const createTime = Number(payload && payload.create_time) || now();
            const jobId = `pid-${pid}-${Math.floor(createTime)}`;
            const file = path.join(JOBS, `${jobId}.json`);
            const rec = {
              job_id: jobId,
              name,
              type: "local",
              source: "manual",
              user_managed: true,
              agent_reported: false,
              provider_verified: false,
              pid,
              pid_create_time: createTime,
              status: "running",
              started_at: createTime,
              heartbeat: now(),
              ended_at: null,
              command: String((payload && payload.cmdline_masked) || "").slice(0, 300),
            };
            fs.mkdirSync(JOBS, { recursive: true });
            const tmp = file + ".tmp";
            fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n", "utf8");
            fs.renameSync(tmp, file);
            tick();
            return { ok: true, job_id: jobId };
          }
          case "local-remove": {
            const jobId = String((payload && payload.job_id) || "").trim();
            if (!/^[A-Za-z0-9_-]+$/.test(jobId)) throw new Error("Invalid local job ID");
            const target = path.join(JOBS, `${jobId}.json`);
            fs.rmSync(target, { force: true });
            tick();
            return { ok: true };
          }
          case "local-clear": {
            let removed = 0;
            for (const lj of localJobs()) {
              if (["finished", "cancelled", "failed", "interrupted", "monitoring_lost"].includes(lj.status)) {
                try { fs.rmSync(lj.file, { force: true }); removed++; } catch (e) {}
              }
            }
            tick();
            return { ok: true, removed };
          }
          case "test-alert": {
            if (notifier.hasTelegram && notifier.hasTelegram()) {
              const tr = await notifier.sendTelegramAsync(
                "Test alert",
                "Your phone is connected via Telegram.",
              );
              tick();
              return tr.ok
                ? { ok: true, channel: "telegram", alertId: tr.messageId != null ? String(tr.messageId) : null }
                : { ok: false, channel: "telegram", error: tr.error || "Telegram send failed" };
            }
            if (notifier.hasDiscord && notifier.hasDiscord()) {
              const dr = await notifier.sendDiscordAsync("Test alert", "Your Discord alert channel is connected.");
              tick();
              return dr.ok ? { ok: true, channel: "discord" } : { ok: false, channel: "discord", error: dr.error };
            }
            if (notifier.hasWebhook && notifier.hasWebhook()) {
              const wr = await notifier.sendWebhookAsync("Test alert", "Your custom webhook alert channel is connected.");
              tick();
              return wr.ok ? { ok: true, channel: "webhook" } : { ok: false, channel: "webhook", error: wr.error };
            }
            if (!String(settings.ntfy_topic || "").trim() || settings.ntfy_enabled === false) {
              return { ok: false, error: "No phone channel enabled. Configure Telegram, Discord, Webhook, or ntfy." };
            }
            const res = await notifier.sendAsync("Test alert", "Your phone is connected.", 4, true);
            tick();
            if (!res.ok) {
              const srv = String(settings.ntfy_server || "https://ntfy.sh");
              const hint = /ntfy\.sh/i.test(srv) ? " — ntfy.sh timed out on this network; try https://ntfy.adminforge.de." : "";
              return { ok: false, error: (res.error || "Failed to reach server") + hint };
            }
            return { ok: true, channel: "ntfy", alertId: res.alertId };
          }
          case "preview-mood":
            setPreviewMood(payload && payload.mood ? String(payload.mood) : null);
            return { ok: true };
          default:
            return { ok: false, error: "Unknown dashboard action" };
        }
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
      }
    });

    jobs.forEach(check);
    const loaded = (w) => new Promise((done) => w.webContents.once("did-finish-load", done));
    Promise.all([loaded(mascot), loaded(dot), loaded(win), loaded(bubble)]).then(() => {
      setMode("icon");
      // Pre-create hidden dashboard so the very first gear click opens instantaneously
      if (!dashboard || dashboard.isDestroyed()) {
        dashboard = new BrowserWindow({
          width: 920, height: 640, minWidth: 760, minHeight: 520, resizable: true, show: false,
          icon: ICON_ICO,
          backgroundColor: "#000000", title: "Timer Tray Dashboard", autoHideMenuBar: true,
          webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: false },
        });
        applyWindowAppIcon(dashboard);
        dashboard.loadFile(path.join(__dirname, "dashboard.html"));
        dashboard.on("close", (e) => { if (!isQuitting) { e.preventDefault(); dashboard.hide(); } });
        dashboard.on("closed", () => { dashboard = null; });
      }
      tick();
      let lastSecKey = "";
      let lastTickMs = Date.now();
      setInterval(() => {
        const ms = Date.now();
        const key = jobs.map((j) => {
          const s = (j.status === "running" && j.kaggle_start) ? Math.floor(now() - j.kaggle_start) : (j.started_at ? Math.floor(now() - j.started_at) : -1);
          return j.name + ":" + j.status + ":" + s;
        }).join("|");
        if (key !== lastSecKey || ms - lastTickMs >= 1000) {
          lastSecKey = key;
          lastTickMs = ms;
          tick();
        }
      }, 200);
      scheduleAutoDiscover();
      if (autoDiscoverEnabled()) setTimeout(() => { discoverKaggleJobs().catch(() => {}); }, 3000);
    });
  });
  app.on("will-quit", () => clocks.forEach((c) => c.kill()));
}
