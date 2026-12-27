// Timer Tray Cloud — 24/7 Serverless Cloud Monitor with Telegram Bot Alerts
// Runs on Cloudflare Workers (free tier) every 1 minute even when your PC is OFF.
// Matches the live deployed worker logic (Telegram Bot API webhook + Seen button,
// empty-response -> QUEUED handling, Kaggle UTC re-anchoring, dirty-gated KV writes,
// 10-minute heartbeat, and enqueue-before-send retry queue).

export interface Env {
  MONITOR_KV: KVNamespace;
  KAGGLE_USERNAME: string;
  KAGGLE_KEY: string;
  TELEGRAM_BOT_TOKEN: string;
  API_TOKEN: string;
  ACK_TOKEN: string;
  WORKER_ORIGIN?: string;    // Optional public workers.dev origin for cron webhook registration
  REPEAT_SECONDS?: string;   // Defaults to "120"
  REPEAT_TIMES?: string;     // Defaults to "5"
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
  last_test: Record<string, unknown> | null;
}

const ACTIVE = new Set(["queued", "running"]);
const DONE = new Set(["finished", "failed", "cancelled"]);
const STATE_KEY = "timer_tray_state_v1";
const TG_CHAT_KEY = "tg_chat_id";
const TG_HOOK_KEY = "tg_webhook_set";
const ORIGIN_KEY = "worker_origin";
const HEARTBEAT_MS = 10 * 60 * 1000;

function parseKaggleUtcSec(s: string | null | undefined): number | null {
  if (!s) return null;
  let iso = String(s).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(iso)) iso = iso.replace(" ", "T");
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso)) iso += "Z";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function mapKaggleStatus(raw: string): TrackedJob["status"] {
  const s = String(raw || "").toLowerCase();
  if (s.includes("running")) return "running";
  if (s.includes("queued") || s.includes("pending")) return "queued";
  if (s.includes("complete")) return "finished";
  if (s.includes("error") || s.includes("fail")) return "failed";
  if (s.includes("cancel")) return "cancelled";
  return "unknown";
}

function statusEmoji(st: TrackedJob["status"]): string {
  if (st === "running") return "\u{1F535}";
  if (st === "queued") return "\u{1F7E3}";
  if (st === "finished") return "\u{1F7E2}";
  if (st === "failed") return "\u{1F534}";
  return "\u26AA";
}

function fmtClock(secs: number | null): string {
  if (secs === null || !Number.isFinite(secs) || secs < 0) return "--:--:--";
  const t = Math.floor(secs);
  return [Math.floor(t / 3600), Math.floor((t % 3600) / 60), t % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

function kaggleAuthHeader(env: Env): string {
  const key = String(env.KAGGLE_KEY || "").trim();
  if (key.startsWith("KGAT_")) return "Bearer " + key;
  return "Basic " + btoa(`${env.KAGGLE_USERNAME}:${key}`);
}

async function kaggleListMine(env: Env): Promise<Array<{ ref: string; title: string; lastRunTime: string | null }>> {
  const res = await fetch("https://api.kaggle.com/v1/kernels.KernelsApiService/ListKernels", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: kaggleAuthHeader(env) },
    body: JSON.stringify({ group: "PROFILE", pageSize: 20 }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`Kaggle ListKernels HTTP ${res.status}`);
  const data = (await res.json()) as { kernels?: Array<Record<string, unknown>> };
  return (Array.isArray(data.kernels) ? data.kernels : [])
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
    headers: { "Content-Type": "application/json", Authorization: kaggleAuthHeader(env) },
    body: JSON.stringify({ userName, kernelSlug }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`Kaggle Status HTTP ${res.status} for ${kernelRef}`);
  const data = (await res.json()) as { status?: string; failureMessage?: string };
  // Kaggle returns an empty JSON object `{}` when a submission is still QUEUED.
  return {
    raw: data.status ? String(data.status) : "QUEUED",
    failureMessage: String(data.failureMessage || "").slice(0, 200),
  };
}

async function tgCall(
  env: Env,
  method: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; result?: unknown; error: string }> {
  const tok = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!tok) return { ok: false, status: 0, error: "TELEGRAM_BOT_TOKEN missing" };
  try {
    const res = await fetch(`https://api.telegram.org/bot${tok}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
    if (!res.ok || !data.ok) {
      return { ok: false, status: res.status, error: data.description || `Telegram HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, result: data.result, error: "" };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

async function ensureTgWebhook(env: Env, origin: string | null): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.ACK_TOKEN) return;
  const base = origin || env.WORKER_ORIGIN || (await env.MONITOR_KV.get(ORIGIN_KEY));
  if (!base) return;
  const hookUrl = `${base}/tg-webhook/${encodeURIComponent(env.ACK_TOKEN)}`;
  const already = await env.MONITOR_KV.get(TG_HOOK_KEY);
  if (already === hookUrl) return;
  const r = await tgCall(env, "setWebhook", { url: hookUrl, allowed_updates: ["message", "callback_query"] });
  if (r.ok) await env.MONITOR_KV.put(TG_HOOK_KEY, hookUrl);
}

async function sendTelegramAlert(
  env: Env,
  alert: { id?: string; title: string; message: string; important: boolean },
): Promise<{ ok: boolean; status: number; error: string }> {
  const chatId = await env.MONITOR_KV.get(TG_CHAT_KEY);
  if (!chatId) {
    return { ok: false, status: 0, error: "Send /start to your Telegram bot first to link your phone!" };
  }
  const text = `${alert.title}\n${alert.message}`;
  const payload: Record<string, unknown> = { chat_id: chatId, text, disable_web_page_preview: true };
  if (alert.important && alert.id) {
    payload.reply_markup = { inline_keyboard: [[{ text: "\u2705 Seen", callback_data: `seen:${alert.id}` }]] };
  }
  return await tgCall(env, "sendMessage", payload);
}

async function loadState(env: Env): Promise<StoredState> {
  const raw = await env.MONITOR_KV.get(STATE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<StoredState>;
      return {
        jobs: parsed.jobs || {},
        pending: Array.isArray(parsed.pending) ? parsed.pending : [],
        last_poll_ms: parsed.last_poll_ms || 0,
        last_error: parsed.last_error || "",
        last_test: parsed.last_test || null,
      };
    } catch {
      // fall through to clean state
    }
  }
  return { jobs: {}, pending: [], last_poll_ms: 0, last_error: "", last_test: null };
}

async function saveState(env: Env, st: StoredState): Promise<void> {
  await env.MONITOR_KV.put(STATE_KEY, JSON.stringify(st));
}

function formatStatusText(st: StoredState): string {
  const nowSec = Date.now() / 1000;
  const jobs = Object.values(st.jobs || {}).sort(
    (a, b) => (ACTIVE.has(a.status) ? -1 : 1) - (ACTIVE.has(b.status) ? -1 : 1),
  );
  if (!jobs.length) return "No cloud jobs polled yet.";
  const lines = jobs.slice(0, 8).map((j) => {
    const liveSecs = ACTIVE.has(j.status) && j.started_at !== null ? Math.max(0, nowSec - j.started_at) : j.elapsed_secs;
    return `${statusEmoji(j.status)} ${j.name}\n   ${j.status.toUpperCase()} \u00B7 ${fmtClock(liveSecs)}`;
  });
  return "Timer Tray Cloud Status\n\n" + lines.join("\n");
}

async function runPoll(env: Env, origin: string | null): Promise<StoredState> {
  await ensureTgWebhook(env, origin);
  const st = await loadState(env);
  const nowMs = Date.now();
  const nowSec = nowMs / 1000;
  const repeatMs = Math.max(30, Number(env.REPEAT_SECONDS || 120)) * 1000;
  const repeatMax = Math.max(1, Number(env.REPEAT_TIMES || 5));
  const errors: string[] = [];
  let dirty = false;

  if (!env.KAGGLE_KEY) {
    if (st.last_error !== "Waiting for KAGGLE_KEY secret" || nowMs - (st.last_poll_ms || 0) >= HEARTBEAT_MS) {
      st.last_poll_ms = nowMs;
      st.last_error = "Waiting for KAGGLE_KEY secret";
      await saveState(env, st);
    }
    return st;
  }

  try {
    const mine = await kaggleListMine(env);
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
        const lastRunStr = timeByRef.get(ref) ?? prev?.last_run_time ?? null;
        const kaggleStart = parseKaggleUtcSec(lastRunStr);
        let startedAt = prev?.started_at ?? null;
        let endedAt = prev?.ended_at ?? null;
        let lastAlerted = prev?.last_alerted ?? null;

        if (ACTIVE.has(mapped)) {
          if (!prev || !ACTIVE.has(prev.status)) {
            startedAt = kaggleStart !== null && kaggleStart <= nowSec ? kaggleStart : nowSec;
            endedAt = null;
            lastAlerted = null;
          } else if (
            kaggleStart !== null &&
            kaggleStart <= nowSec &&
            (startedAt === null || Math.abs(startedAt - kaggleStart) > 30)
          ) {
            startedAt = kaggleStart;
          }
        }
        if (DONE.has(mapped) && prev && ACTIVE.has(prev.status)) endedAt = nowSec;
        const elapsedSecs = startedAt !== null ? Math.max(0, (endedAt ?? nowSec) - startedAt) : null;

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
          last_run_time: lastRunStr,
          last_alerted: lastAlerted,
          reason: mapped === "failed" ? failureMessage : "",
          updated_at: nowSec,
        };

        // Enqueue into st.pending BEFORE sending so transient Telegram failures retry immediately next cron.
        if (prev && ACTIVE.has(prev.status) && DONE.has(mapped) && lastAlerted !== mapped) {
          const alertId = crypto.randomUUID();
          const title = `${statusEmoji(mapped)} ${nextJob.name}: ${mapped.toUpperCase()}`;
          const message = `Time: ${nextJob.elapsed}` + (nextJob.reason ? `\nReason: ${nextJob.reason}` : `\n${nextJob.url}`);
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
          const r = await sendTelegramAlert(env, { id: alertId, title, message, important: true });
          if (r.ok) {
            pendingEntry.sent = 1;
            pendingEntry.next_ms = nowMs + repeatMs;
          } else {
            errors.push(r.error);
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

  const remaining: PendingAlert[] = [];
  for (const p of st.pending) {
    if (nowMs >= p.next_ms) {
      const label = p.sent > 0 ? `${p.title} (reminder ${p.sent + 1}/${repeatMax})` : p.title;
      const r = await sendTelegramAlert(env, { id: p.id, title: label, message: p.message, important: true });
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
  return (req.headers.get("Authorization") || "") === `Bearer ${token}`;
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const MOBILE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Timer Tray Cloud</title>
<style>
  body { margin:0; font-family: system-ui, -apple-system, Segoe UI, sans-serif; background:#000; color:#f5f5f7; padding:16px; }
  .wrap { max-width:560px; margin:0 auto; } h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:#98989d; font-size:12px; margin-bottom:16px; }
  .card { background:#1c1c1e; border:1px solid rgba(255,255,255,0.12); border-radius:14px; padding:14px; margin-bottom:12px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:10px; }
  .pill { font-size:11px; font-weight:700; text-transform:uppercase; padding:3px 8px; border-radius:99px; }
  .running { background:rgba(59,130,246,0.2); color:#93c5fd; } .queued { background:rgba(250,204,21,0.18); color:#fde047; }
  .finished { background:rgba(34,197,94,0.18); color:#86efac; } .failed { background:rgba(239,68,68,0.18); color:#fca5a5; }
  .cancelled,.unknown { background:#2c2c2e; color:#aeaeb2; }
  .btn { background:#3b82f6; color:#fff; border:0; border-radius:8px; padding:8px 12px; font-weight:600; cursor:pointer; }
  .btn.alt { background:#2c2c2e; } input { background:#141416; color:#f5f5f7; border:1px solid rgba(255,255,255,0.14); border-radius:8px; padding:8px 10px; width:100%; box-sizing:border-box; }
  .clk { font-variant-numeric: tabular-nums; font-weight:600; font-size:15px; } .muted { color:#98989d; font-size:12px; } a { color:#60a5fa; text-decoration:none; }
  #testBanner { display:none; margin-bottom:12px; padding:10px 12px; border-radius:10px; font-size:12.5px; word-break:break-word; }
  #testBanner.ok { display:block; background:#052e16; border:1px solid #16a34a; color:#bbf7d0; }
  #testBanner.err { display:block; background:#450a0a; border:1px solid #dc2626; color:#fecaca; }
</style></head><body><div class="wrap">
  <h1>Timer Tray Cloud</h1><div class="sub">24/7 Cloud Monitor &middot; Telegram Alerts &middot; Synced to UTC</div>
  <div id="authBox" class="card" style="display:none;"><div style="margin-bottom:8px;font-weight:600;">Enter API Token</div>
    <div class="row"><input id="tok" type="password" placeholder="API_TOKEN" /><button class="btn" id="saveTok">Save</button></div></div>
  <div class="row" style="margin-bottom:10px;"><button class="btn alt" id="btnRefresh">Refresh</button><button class="btn" id="btnTest">Send Telegram Test</button><span class="muted" id="msg"></span></div>
  <div id="testBanner"></div>
  <div id="alerts"></div><div id="jobs"></div></div>
<script>
let token = localStorage.getItem("tt_api_token") || "";
let liveJobs = [];
const $ = (id) => document.getElementById(id);
function fmt(s) {
  s = Math.max(0, Math.floor(s));
  return [Math.floor(s/3600), Math.floor((s%3600)/60), s%60].map(n => String(n).padStart(2,"0")).join(":");
}
function paintClocks() {
  const nowSec = Date.now() / 1000;
  for (const j of liveJobs) {
    if ((j.status === "running" || j.status === "queued") && j.started_at) {
      const el = document.querySelector('[data-clk="' + j.id + '"]');
      if (el) el.textContent = fmt(nowSec - j.started_at);
    }
  }
}
async function load() {
  if (!token) { $("authBox").style.display = "block"; $("msg").textContent = "Enter API_TOKEN above"; return; }
  const r = await fetch("/status", { headers: { Authorization: "Bearer " + token } });
  if (r.status === 401) { $("authBox").style.display = "block"; $("msg").textContent = "Invalid token"; return; }
  $("authBox").style.display = "none"; const d = await r.json();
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
  liveJobs = Object.values(d.jobs || {}).sort((a,b) => (a.status==="running"?-1:1) - (b.status==="running"?-1:1));
  if (!liveJobs.length) {
    $("jobs").innerHTML = '<div class="card muted">No jobs polled yet.</div>';
  } else {
    $("jobs").replaceChildren(...liveJobs.map(j => {
      const card = document.createElement("div"); card.className = "card";
      const r1 = document.createElement("div"); r1.className = "row";
      const a = document.createElement("a"); a.href = j.url; a.target = "_blank";
      const st = document.createElement("strong"); st.textContent = j.name; a.append(st);
      const pill = document.createElement("span"); pill.className = "pill " + j.status; pill.textContent = j.status;
      r1.append(a, pill);
      const r2 = document.createElement("div"); r2.className = "row"; r2.style.marginTop = "6px";
      const k = document.createElement("span"); k.className = "muted"; k.textContent = j.kernel;
      const clk = document.createElement("span"); clk.className = "clk"; clk.dataset.clk = j.id; clk.textContent = j.elapsed;
      r2.append(k, clk);
      card.append(r1, r2);
      return card;
    }));
  }
}
async function ack(id) { await fetch("/ack/" + id, { method: "POST", headers: { Authorization: "Bearer " + token } }); load(); }
$("saveTok").onclick = () => { token = $("tok").value.trim(); localStorage.setItem("tt_api_token", token); load(); };
$("btnRefresh").onclick = load;
$("btnTest").onclick = async () => {
  const b = $("testBanner");
  if (!token) { $("authBox").style.display = "block"; b.className = "err"; b.textContent = "Enter API_TOKEN first"; return; }
  b.className = "ok"; b.textContent = "Sending Telegram test...";
  try {
    const r = await fetch("/test", { method: "POST", headers: { Authorization: "Bearer " + token } });
    const d = await r.json();
    if (d.ok) { b.className = "ok"; b.textContent = "Sent to Telegram! Check your phone & tap Seen."; load(); }
    else { b.className = "err"; b.textContent = "Failed: " + (d.error || ("HTTP " + r.status)); }
  } catch (e) { b.className = "err"; b.textContent = "Network error: " + e.message; }
};
load(); setInterval(load, 15000); setInterval(paintClocks, 1000);
</script></body></html>`;

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runPoll(env, env.WORKER_ORIGIN || null));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/status")) {
      const saved = await env.MONITOR_KV.get(ORIGIN_KEY);
      if (saved !== origin) await env.MONITOR_KV.put(ORIGIN_KEY, origin);
    }

    if (url.pathname === "/health") {
      return jsonResp({ ok: true, service: "timer-tray-cloud", channel: "telegram" });
    }
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(MOBILE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (url.pathname.startsWith("/tg-webhook/") && request.method === "POST") {
      const tok = decodeURIComponent(url.pathname.slice(12));
      if (!env.ACK_TOKEN || tok !== env.ACK_TOKEN) return jsonResp({ ok: false }, 403);
      const upd = (await request.json().catch(() => ({}))) as Record<string, any>;
      if (upd.callback_query) {
        const cq = upd.callback_query;
        const data = String(cq.data || "");
        const fromChat = String(cq.message?.chat?.id || "");
        const ownerChat = await env.MONITOR_KV.get(TG_CHAT_KEY);
        if (ownerChat && fromChat !== ownerChat) {
          await tgCall(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Unauthorized" });
          return jsonResp({ ok: true });
        }
        if (data.startsWith("seen:")) {
          const alertId = data.slice(5);
          const st = await loadState(env);
          st.pending = st.pending.filter((p) => p.id !== alertId);
          await saveState(env, st);
          await tgCall(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Marked Seen!" });
          if (cq.message?.message_id) {
            await tgCall(env, "editMessageReplyMarkup", {
              chat_id: fromChat,
              message_id: cq.message.message_id,
              reply_markup: { inline_keyboard: [] },
            });
            await tgCall(env, "editMessageText", {
              chat_id: fromChat,
              message_id: cq.message.message_id,
              text: (cq.message.text || "") + "\n\n\u2705 Seen",
              disable_web_page_preview: true,
            });
          }
        }
        return jsonResp({ ok: true });
      }
      if (upd.message && upd.message.chat) {
        const chatId = String(upd.message.chat.id);
        const text = String(upd.message.text || "").trim();
        const ownerChat = await env.MONITOR_KV.get(TG_CHAT_KEY);
        if (!ownerChat) {
          await env.MONITOR_KV.put(TG_CHAT_KEY, chatId);
          await tgCall(env, "sendMessage", {
            chat_id: chatId,
            text: "\u2705 Connected to Timer Tray Cloud!\nCommands:\n/status — Live cloud jobs\n/test — Test alert with Seen button",
          });
          return jsonResp({ ok: true });
        }
        if (chatId !== ownerChat) return jsonResp({ ok: true });
        if (text.startsWith("/status")) {
          const st = await loadState(env);
          await tgCall(env, "sendMessage", { chat_id: chatId, text: formatStatusText(st), disable_web_page_preview: true });
        } else if (text.startsWith("/test")) {
          const id = crypto.randomUUID();
          const r = await sendTelegramAlert(env, {
            id,
            title: "\u2705 Timer Tray Cloud Test",
            message: "Instant Telegram push is working (even when your PC is OFF)!",
            important: true,
          });
          if (r.ok) {
            const st = await loadState(env);
            const nowMs = Date.now();
            st.pending.push({
              id,
              job_id: "tg-test",
              title: "Timer Tray Cloud Test",
              message: "Tap Seen to stop repeats.",
              priority: 4,
              sent: 1,
              next_ms: nowMs + Math.max(30, Number(env.REPEAT_SECONDS || 120)) * 1000,
              created_ms: nowMs,
            });
            await saveState(env, st);
          }
        } else if (text.startsWith("/start")) {
          await tgCall(env, "sendMessage", { chat_id: chatId, text: "Already connected! Send /status or /test." });
        }
      }
      return jsonResp({ ok: true });
    }

    if (url.pathname.startsWith("/ack/") && request.method === "POST") {
      const alertId = url.pathname.slice(5).trim();
      if ((url.searchParams.get("token") || "") !== env.ACK_TOKEN && !bearerOk(request, env.API_TOKEN)) {
        return jsonResp({ ok: false, error: "Unauthorized" }, 401);
      }
      const st = await loadState(env);
      const before = st.pending.length;
      st.pending = st.pending.filter((p) => p.id !== alertId);
      await saveState(env, st);
      return jsonResp({ ok: true, cleared: before - st.pending.length });
    }

    if (url.pathname === "/status" && request.method === "GET") {
      if (!bearerOk(request, env.API_TOKEN)) return jsonResp({ ok: false, error: "Unauthorized" }, 401);
      const st = await loadState(env);
      const nowSec = Date.now() / 1000;
      const jobs = Object.values(st.jobs).map((j) => {
        const liveSecs = ACTIVE.has(j.status) && j.started_at !== null ? Math.max(0, nowSec - j.started_at) : j.elapsed_secs;
        return { ...j, elapsed_secs: liveSecs, elapsed: fmtClock(liveSecs) };
      });
      return jsonResp({
        updated: Math.floor(st.last_poll_ms / 1000),
        jobs,
        pending_alerts: st.pending,
        last_error: st.last_error,
        last_test: st.last_test,
        tg_linked: !!(await env.MONITOR_KV.get(TG_CHAT_KEY)),
      });
    }

    if (url.pathname === "/poll" && request.method === "POST") {
      if (!bearerOk(request, env.API_TOKEN)) return jsonResp({ ok: false, error: "Unauthorized" }, 401);
      const st = await runPoll(env, origin);
      return jsonResp({ ok: true, jobs: Object.keys(st.jobs).length, pending: st.pending.length, last_error: st.last_error });
    }

    if (url.pathname === "/test" && request.method === "POST") {
      if (!bearerOk(request, env.API_TOKEN)) return jsonResp({ ok: false, error: "Unauthorized" }, 401);
      const id = crypto.randomUUID();
      const res = await sendTelegramAlert(env, {
        id,
        title: "\u2705 Timer Tray Cloud Test",
        message: "Instant Telegram push is working (even when your PC is OFF)!",
        important: true,
      });
      const st = await loadState(env);
      const nowMs = Date.now();
      st.last_test = { at: nowMs, ok: res.ok, error: res.error || "" };
      if (res.ok) {
        st.pending.push({
          id,
          job_id: "tg-test",
          title: "Timer Tray Cloud Test",
          message: "Tap Seen to stop repeats.",
          priority: 4,
          sent: 1,
          next_ms: nowMs + Math.max(30, Number(env.REPEAT_SECONDS || 120)) * 1000,
          created_ms: nowMs,
        });
      }
      await saveState(env, st);
      return jsonResp(res, res.ok ? 200 : 502);
    }

    return jsonResp({ ok: false, error: "Not found" }, 404);
  },
};
