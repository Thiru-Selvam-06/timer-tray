// Timer Tray Cloud — 24/7 Serverless Kaggle Monitor + ntfy.sh Push (Native Google FCM)
// Runs on Cloudflare Workers (free tier) every 1 minute even when your PC is completely OFF!

export interface Env {
  MONITOR_KV: KVNamespace;
  KAGGLE_USERNAME: string;
  KAGGLE_KEY: string;
  NTFY_TOPIC: string;
  API_TOKEN: string;
  ACK_TOKEN: string;
  NTFY_SERVER?: string;      // Defaults to https://ntfy.sh (reachable from Cloudflare edge -> native FCM!)
  REPEAT_SECONDS?: string;   // Defaults to "120"
  REPEAT_TIMES?: string;     // Defaults to "5"
  GITHUB_TOKEN?: string;     // Optional for private GitHub Actions tracking
}

interface TrackedJob {
  id: string;
  name: string;
  kernel: string;
  status: "queued" | "running" | "finished" | "failed" | "cancelled" | "unknown";
  raw_status: string;
  started_at: number | null;
  ended_at: number | null;
  elapsed_secs: number | null;
  elapsed: string;
  url: string;
  last_run_time: string | null;
  last_alerted: string | null;
  reason: string;
  updated_at: number;
}

interface PendingAlert {
  id: string;
  job_id: string;
  title: string;
  message: string;
  priority: number;
  sent: number;
  next_ms: number;
  created_ms: number;
}

interface StoredState {
  jobs: Record<string, TrackedJob>;
  pending: PendingAlert[];
  last_poll_ms: number;
  last_error: string;
  manual_jobs?: Array<{ name: string; type: "github"; repo: string; run_id?: number; workflow?: string }>;
}

const ACTIVE = new Set(["queued", "running"]);
const DONE = new Set(["finished", "failed", "cancelled"]);
const STATE_KEY = "timer_tray_state_v1";

function mapKaggleStatus(raw: string): TrackedJob["status"] {
  const s = String(raw || "").toLowerCase();
  if (s.includes("running")) return "running";
  if (s.includes("queued") || s.includes("pending")) return "queued";
  if (s.includes("complete")) return "finished";
  if (s.includes("error") || s.includes("fail")) return "failed";
  if (s.includes("cancel")) return "cancelled";
  return "unknown";
}

function fmtClock(secs: number | null): string {
  if (secs === null || !Number.isFinite(secs) || secs < 0) return "--:--:--";
  const t = Math.floor(secs);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}

function kaggleAuthHeader(env: Env): string {
  const key = String(env.KAGGLE_KEY || "").trim();
  if (key.startsWith("KGAT_")) return "Bearer " + key;
  return "Basic " + btoa(`${env.KAGGLE_USERNAME}:${key}`);
}

async function kaggleListMine(env: Env): Promise<Array<{ ref: string; title: string; lastRunTime: string | null }>> {
  const res = await fetch("https://api.kaggle.com/v1/kernels.KernelsApiService/ListKernels", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: kaggleAuthHeader(env),
    },
    body: JSON.stringify({ group: "PROFILE", pageSize: 20 }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    throw new Error(`Kaggle ListKernels HTTP ${res.status}`);
  }
  const data = (await res.json()) as { kernels?: Array<Record<string, unknown>> };
  const list = Array.isArray(data.kernels) ? data.kernels : [];
  return list
    .map((k) => ({
      ref: String(k.ref || ""),
      title: String(k.title || k.ref || ""),
      lastRunTime: k.lastRunTime ? String(k.lastRunTime) : null,
    }))
    .filter((k) => k.ref.includes("/"));
}

async function kaggleKernelStatus(env: Env, kernelRef: string): Promise<{ raw: string; failureMessage: string }> {
  const [userName, kernelSlug] = kernelRef.split("/", 2);
  const res = await fetch("https://api.kaggle.com/v1/kernels.KernelsApiService/GetKernelSessionStatus", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: kaggleAuthHeader(env),
    },
    body: JSON.stringify({ userName, kernelSlug }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    throw new Error(`Kaggle Status HTTP ${res.status} for ${kernelRef}`);
  }
  const data = (await res.json()) as { status?: string; failureMessage?: string };
  return {
    raw: String(data.status || "UNKNOWN"),
    failureMessage: String(data.failureMessage || "").slice(0, 200),
  };
}

async function sendNtfy(
  env: Env,
  origin: string | null,
  alert: { id?: string; title: string; message: string; priority: number; important: boolean },
): Promise<{ ok: boolean; error: string }> {
  const server = String(env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
  const topic = String(env.NTFY_TOPIC || "").trim();
  if (!topic) return { ok: false, error: "NTFY_TOPIC not configured" };

  const body: Record<string, unknown> = {
    topic,
    title: alert.title,
    message: alert.message,
    priority: alert.important ? 5 : alert.priority,
  };
  if (alert.important && alert.id && origin) {
    body.actions = [
      {
        action: "http",
        label: "Seen",
        url: `${origin}/ack/${alert.id}?token=${encodeURIComponent(env.ACK_TOKEN)}`,
        method: "POST",
        clear: true,
      },
    ];
  }
  try {
    const res = await fetch(server, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      return { ok: false, error: `ntfy HTTP ${res.status}: ${txt.slice(0, 120)}` };
    }
    return { ok: true, error: "" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function loadState(env: Env): Promise<StoredState> {
  const raw = await env.MONITOR_KV.get(STATE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as StoredState;
      return {
        jobs: parsed.jobs || {},
        pending: Array.isArray(parsed.pending) ? parsed.pending : [],
        last_poll_ms: parsed.last_poll_ms || 0,
        last_error: parsed.last_error || "",
        manual_jobs: parsed.manual_jobs || [],
      };
    } catch {
      // fall through
    }
  }
  return { jobs: {}, pending: [], last_poll_ms: 0, last_error: "", manual_jobs: [] };
}

async function saveState(env: Env, st: StoredState): Promise<void> {
  await env.MONITOR_KV.put(STATE_KEY, JSON.stringify(st));
}

async function runPoll(env: Env, origin: string | null): Promise<StoredState> {
  const st = await loadState(env);
  const nowMs = Date.now();
  const nowSec = nowMs / 1000;
  const repeatMs = Math.max(30, Number(env.REPEAT_SECONDS || 120)) * 1000;
  const repeatMax = Math.max(1, Number(env.REPEAT_TIMES || 5));
  const errors: string[] = [];
  let dirty = false;

  try {
    const mine = await kaggleListMine(env);
    // Keep checking the top 8 most recent kernels + any previously active kernel
    const toCheck = new Set<string>(mine.slice(0, 8).map((k) => k.ref));
    for (const j of Object.values(st.jobs)) {
      if (ACTIVE.has(j.status)) toCheck.add(j.kernel);
    }
    const titleByRef = new Map(mine.map((k) => [k.ref, k.title]));
    const timeByRef = new Map(mine.map((k) => [k.ref, k.lastRunTime]));

    for (const ref of toCheck) {
      try {
        const prev = st.jobs[ref];
        const { raw, failureMessage } = await kaggleKernelStatus(env, ref);
        const mapped = mapKaggleStatus(raw);
        let startedAt = prev?.started_at ?? null;
        let endedAt = prev?.ended_at ?? null;
        let lastAlerted = prev?.last_alerted ?? null;

        if (ACTIVE.has(mapped) && (!prev || !ACTIVE.has(prev.status))) {
          startedAt = nowSec;
          endedAt = null;
          lastAlerted = null;
        }
        if (DONE.has(mapped) && prev && ACTIVE.has(prev.status)) {
          endedAt = nowSec;
        }
        const elapsedSecs =
          startedAt !== null
            ? Math.max(0, (endedAt ?? nowSec) - startedAt)
            : null;

        const nextJob: TrackedJob = {
          id: ref,
          name: titleByRef.get(ref) || prev?.name || ref.split("/")[1] || ref,
          kernel: ref,
          status: mapped,
          raw_status: raw,
          started_at: startedAt,
          ended_at: endedAt,
          elapsed_secs: elapsedSecs,
          elapsed: fmtClock(elapsedSecs),
          url: `https://www.kaggle.com/code/${ref}`,
          last_run_time: timeByRef.get(ref) ?? prev?.last_run_time ?? null,
          last_alerted: lastAlerted,
          reason: mapped === "failed" ? failureMessage : "",
          updated_at: nowSec,
        };

        // Fire alert exactly once on active -> done transition.
        // Enqueue into st.pending BEFORE sending so transient ntfy failures always retry on the next cron.
        if (prev && ACTIVE.has(prev.status) && DONE.has(mapped) && lastAlerted !== mapped) {
          const alertId = crypto.randomUUID();
          const title = `${nextJob.name}: ${mapped.toUpperCase()}`;
          const message = `Time: ${nextJob.elapsed}.` + (nextJob.reason ? ` Reason: ${nextJob.reason}` : "");
          const important = true;
          const pendingEntry: PendingAlert = {
            id: alertId,
            job_id: ref,
            title,
            message,
            priority: mapped === "failed" ? 5 : 4,
            sent: 0,
            next_ms: nowMs,
            created_ms: nowMs,
          };
          st.pending.push(pendingEntry);
          nextJob.last_alerted = mapped;
          dirty = true;
          const sendRes = await sendNtfy(env, origin, {
            id: alertId,
            title,
            message,
            priority: pendingEntry.priority,
            important,
          });
          if (sendRes.ok) {
            pendingEntry.sent = 1;
            pendingEntry.next_ms = nowMs + repeatMs;
          } else {
            errors.push(sendRes.error);
          }
        }
        const jobChanged =
          !prev ||
          prev.status !== nextJob.status ||
          prev.raw_status !== nextJob.raw_status ||
          prev.started_at !== nextJob.started_at ||
          prev.ended_at !== nextJob.ended_at ||
          prev.last_alerted !== nextJob.last_alerted ||
          prev.reason !== nextJob.reason ||
          prev.name !== nextJob.name ||
          prev.last_run_time !== nextJob.last_run_time;
        if (jobChanged) dirty = true;
        st.jobs[ref] = nextJob;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }

  // Repeat any unacknowledged important alerts (or retry failed initial sends where sent === 0)
  const remaining: PendingAlert[] = [];
  for (const p of st.pending) {
    if (nowMs >= p.next_ms) {
      const label = p.sent > 0 ? `${p.title} (reminder ${p.sent + 1}/${repeatMax})` : p.title;
      const r = await sendNtfy(env, origin, {
        id: p.id,
        title: label,
        message: p.message,
        priority: p.priority,
        important: true,
      });
      if (r.ok) {
        p.sent += 1;
        p.next_ms = nowMs + repeatMs;
        dirty = true;
      } else {
        errors.push(r.error);
      }
    }
    if (p.sent < repeatMax) remaining.push(p);
    else dirty = true;
  }
  const nextErr = errors.slice(0, 3).join(" | ");
  if (nextErr !== st.last_error) dirty = true;
  // Write a heartbeat at most once every 10 minutes (~144/day) so the mobile UI stays trustworthy
  // while leaving >850 KV writes/day headroom on Cloudflare's 1,000/day free tier.
  const HEARTBEAT_MS = 10 * 60 * 1000;
  const heartbeatDue = nowMs - (st.last_poll_ms || 0) >= HEARTBEAT_MS;
  st.pending = remaining;
  if (dirty || heartbeatDue) {
    st.last_poll_ms = nowMs;
    st.last_error = nextErr;
    await saveState(env, st);
  }
  return st;
}

function bearerOk(req: Request, token: string): boolean {
  if (!token) return false;
  const auth = req.headers.get("Authorization") || "";
  return auth === `Bearer ${token}`;
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

const MOBILE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Timer Tray Cloud</title>
<style>
  body { margin:0; font-family: system-ui, -apple-system, Segoe UI, sans-serif; background:#0b0e16; color:#e5e7eb; padding:16px; }
  .wrap { max-width:560px; margin:0 auto; }
  h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:#94a3b8; font-size:12px; margin-bottom:16px; }
  .card { background:#151b2b; border:1px solid #243047; border-radius:12px; padding:14px; margin-bottom:12px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:10px; }
  .pill { font-size:11px; font-weight:700; text-transform:uppercase; padding:3px 8px; border-radius:99px; }
  .running { background:#1d4ed8; color:#dbeafe; }
  .queued { background:#4338ca; color:#e0e7ff; }
  .finished { background:#15803d; color:#dcfce7; }
  .failed { background:#b91c1c; color:#fee2e2; }
  .cancelled,.unknown { background:#334155; color:#cbd5e1; }
  .btn { background:#2563eb; color:#fff; border:0; border-radius:8px; padding:8px 12px; font-weight:600; cursor:pointer; }
  .btn.alt { background:#334155; }
  input { background:#0e1320; color:#e5e7eb; border:1px solid #334155; border-radius:8px; padding:8px 10px; width:100%; box-sizing:border-box; }
  .clk { font-variant-numeric: tabular-nums; font-weight:700; font-size:15px; }
  .muted { color:#94a3b8; font-size:12px; }
  a { color:#7dd3fc; text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Timer Tray Cloud</h1>
  <div class="sub">24/7 Kaggle Monitor &middot; Works even when your PC is off</div>
  <div id="authBox" class="card" style="display:none;">
    <div style="margin-bottom:8px;font-weight:600;">Enter API Token</div>
    <div class="row"><input id="tok" type="password" placeholder="API_TOKEN" /><button class="btn" id="saveTok">Save</button></div>
  </div>
  <div class="row" style="margin-bottom:12px;">
    <button class="btn alt" id="btnRefresh">Refresh</button>
    <button class="btn" id="btnTest">Send Test Push</button>
    <span class="muted" id="msg"></span>
  </div>
  <div id="alerts"></div>
  <div id="jobs"></div>
</div>
<script>
let token = localStorage.getItem("tt_api_token") || "";
const $ = (id) => document.getElementById(id);
async function load() {
  if (!token) { $("authBox").style.display = "block"; return; }
  const r = await fetch("/status", { headers: { Authorization: "Bearer " + token } });
  if (r.status === 401) { $("authBox").style.display = "block"; $("msg").textContent = "Invalid token"; return; }
  $("authBox").style.display = "none";
  const d = await r.json();
  $("msg").textContent = d.last_error ? "Err: " + d.last_error : "Updated " + new Date(d.updated * 1000).toLocaleTimeString();
  $("alerts").replaceChildren(...(d.pending_alerts || []).map(a => {
    const card = document.createElement("div"); card.className = "card row";
    const info = document.createElement("div");
    const t = document.createElement("strong"); t.textContent = a.title;
    const m = document.createElement("div"); m.className = "muted"; m.textContent = a.message;
    info.append(t, m);
    const btn = document.createElement("button"); btn.className = "btn"; btn.textContent = "Seen";
    btn.onclick = () => ack(a.id);
    card.append(info, btn);
    return card;
  }));
  const jobs = Object.values(d.jobs || {}).sort((a,b) => (a.status==="running"?-1:1) - (b.status==="running"?-1:1));
  if (!jobs.length) {
    $("jobs").innerHTML = '<div class="card muted">No jobs polled yet.</div>';
  } else {
    $("jobs").replaceChildren(...jobs.map(j => {
      const card = document.createElement("div"); card.className = "card";
      const r1 = document.createElement("div"); r1.className = "row";
      const a = document.createElement("a"); a.href = j.url; a.target = "_blank";
      const st = document.createElement("strong"); st.textContent = j.name; a.append(st);
      const pill = document.createElement("span"); pill.className = "pill " + j.status; pill.textContent = j.status;
      r1.append(a, pill);
      const r2 = document.createElement("div"); r2.className = "row"; r2.style.marginTop = "6px";
      const k = document.createElement("span"); k.className = "muted"; k.textContent = j.kernel;
      const clk = document.createElement("span"); clk.className = "clk"; clk.textContent = j.elapsed;
      r2.append(k, clk);
      card.append(r1, r2);
      return card;
    }));
  }
}
async function ack(id) {
  await fetch("/ack/" + id, { method: "POST", headers: { Authorization: "Bearer " + token } });
  load();
}
$("saveTok").onclick = () => { token = $("tok").value.trim(); localStorage.setItem("tt_api_token", token); load(); };
$("btnRefresh").onclick = load;
$("btnTest").onclick = async () => {
  $("msg").textContent = "Sending...";
  const r = await fetch("/test", { method: "POST", headers: { Authorization: "Bearer " + token } });
  const d = await r.json();
  $("msg").textContent = d.ok ? "Test sent!" : "Failed: " + (d.error || r.status);
};
load();
setInterval(load, 15000);
</script>
</body>
</html>`;

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const origin = (await env.MONITOR_KV.get("worker_origin")) || null;
    ctx.waitUntil(runPoll(env, origin));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    // Remember our public workers.dev origin so Cron triggers can embed working Seen button URLs!
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/status")) {
      const saved = await env.MONITOR_KV.get("worker_origin");
      if (saved !== origin) {
        await env.MONITOR_KV.put("worker_origin", origin);
      }
    }

    if (url.pathname === "/health") {
      return jsonResp({ ok: true, service: "timer-tray-cloud" });
    }

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(MOBILE_HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Inline Seen button endpoint from Android ntfy notification
    if (url.pathname.startsWith("/ack/") && request.method === "POST") {
      const alertId = url.pathname.slice(5).trim();
      const qTok = url.searchParams.get("token") || "";
      if (qTok !== env.ACK_TOKEN && !bearerOk(request, env.API_TOKEN)) {
        return jsonResp({ ok: false, error: "Unauthorized" }, 401);
      }
      const st = await loadState(env);
      const before = st.pending.length;
      st.pending = st.pending.filter((p) => p.id !== alertId);
      await saveState(env, st);
      return jsonResp({ ok: true, cleared: before - st.pending.length });
    }

    if (url.pathname === "/status" && request.method === "GET") {
      if (!bearerOk(request, env.API_TOKEN)) {
        return jsonResp({ ok: false, error: "Unauthorized" }, 401);
      }
      const st = await loadState(env);
      const nowSec = Date.now() / 1000;
      const jobs = Object.values(st.jobs).map((j) => {
        const liveSecs =
          ACTIVE.has(j.status) && j.started_at !== null
            ? Math.max(0, nowSec - j.started_at)
            : j.elapsed_secs;
        return { ...j, elapsed_secs: liveSecs, elapsed: fmtClock(liveSecs) };
      });
      return jsonResp({
        updated: Math.floor(st.last_poll_ms / 1000),
        jobs,
        pending_alerts: st.pending,
        last_error: st.last_error,
      });
    }

    if (url.pathname === "/poll" && request.method === "POST") {
      if (!bearerOk(request, env.API_TOKEN)) {
        return jsonResp({ ok: false, error: "Unauthorized" }, 401);
      }
      const st = await runPoll(env, origin);
      return jsonResp({ ok: true, jobs: Object.keys(st.jobs).length, pending: st.pending.length, last_error: st.last_error });
    }

    if (url.pathname === "/test" && request.method === "POST") {
      if (!bearerOk(request, env.API_TOKEN)) {
        return jsonResp({ ok: false, error: "Unauthorized" }, 401);
      }
      const id = crypto.randomUUID();
      const res = await sendNtfy(env, origin, {
        id,
        title: "Timer Tray Cloud Test",
        message: "Cloudflare Worker -> ntfy.sh FCM push is working (even with PC OFF)!",
        priority: 4,
        important: true,
      });
      if (res.ok) {
        const st = await loadState(env);
        const nowMs = Date.now();
        st.pending.push({
          id,
          job_id: "cloud-test",
          title: "Timer Tray Cloud Test",
          message: "Tap Seen to stop repeats.",
          priority: 4,
          sent: 1,
          next_ms: nowMs + Math.max(30, Number(env.REPEAT_SECONDS || 120)) * 1000,
          created_ms: nowMs,
        });
        await saveState(env, st);
      }
      return jsonResp(res, res.ok ? 200 : 502);
    }

    return jsonResp({ ok: false, error: "Not found" }, 404);
  },
};
