// Phone alerts through ntfy. Important alerts repeat until "Seen" is tapped.
// Milestone 1.1 — Persistent ACK cursor, replay deduplication, per-line JSON error safety,
// dirty-checked atomic persistence, safe mkdir, and created_at timestamps.
//
// ntfy retention note (verified against https://docs.ntfy.sh):
//   Default server cache-duration is 12 hours (configurable/disableable via 0 on self-hosted).
//   `poll=1&since=<unix_ts>` returns cached messages at or after <unix_ts>.
//   Alerts older than 12h may no longer have replayable ACKs on ntfy.sh.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");

const MAX_SEEN_ACK_IDS = 256;

module.exports = function makeNotifier(config, opts = {}) {
  const server = String((config && config.ntfy_server) || "https://ntfy.sh").replace(/\/+$/, "");
  const topic = config && config.ntfy_topic ? String(config.ntfy_topic).trim() : "";
  const tgToken = config && config.telegram_bot_token ? String(config.telegram_bot_token).trim() : "";
  const tgChatId = config && config.telegram_chat_id ? String(config.telegram_chat_id).trim() : "";
  const tgEnabled = Boolean(config && config.telegram_enabled !== false && tgToken && tgChatId);
  const discordUrl = config && config.discord_webhook_url ? String(config.discord_webhook_url).trim() : "";
  const discordEnabled = Boolean(config && config.discord_enabled && discordUrl);
  const webhookUrl = config && config.webhook_url ? String(config.webhook_url).trim() : "";
  const webhookEnabled = Boolean(config && config.webhook_enabled && webhookUrl);
  const ntfyEnabled =
    config && typeof config.ntfy_enabled === "boolean"
      ? config.ntfy_enabled
      : Boolean(topic && !tgEnabled && !discordEnabled && !webhookEnabled);
  const gap = Math.max(5, Number((config && config.repeat_seconds) || 120)) * 1000;
  const max = Math.max(1, Number((config && config.repeat_times) || 5));
  const channelRetryMax = Math.max(max, 12);
  const channelRetryDelay = (attempts) => Math.min(30 * 60 * 1000, gap * Math.pow(2, Math.max(0, attempts - 1)));
  const dataDir = opts.dataDir || path.join(os.homedir(), ".kaggle_monitor");
  const PENDING_FILE = path.join(dataDir, "pending.json");
  const fetchFn = opts.fetch || global.fetch;
  const nowMs = opts.now || (() => Date.now());
  const nowSec = () => Math.floor(nowMs() / 1000);
  const ackPollIntervalMs =
    typeof opts.ackPollIntervalMs === "number"
      ? opts.ackPollIntervalMs
      : (opts.fetch ? 0 : 15000);
  let lastAckPollMs = 0;

  const pending = new Map();
  const channelRetries = new Map(); // retry queue for Telegram, Discord, and generic Webhook blips
  const seenAckIds = new Set(); // tracks ntfy message IDs (replay dedupe) AND acked alert IDs
  let ackSince = nowSec();
  let lastSavedJson = null;
  let busy = false;
  let lastError = "";
  const metrics = {
    ackPolls: 0,
    diskWrites: 0,
    acksApplied: 0,
    replaysIgnored: 0,
    malformedLines: 0,
    channelRetriesQueued: 0,
    channelRetriesSucceeded: 0,
  };

  function serializeState() {
    return JSON.stringify(
      {
        version: 3,
        ack_since: ackSince,
        seen_ack_ids: [...seenAckIds].slice(-MAX_SEEN_ACK_IDS),
        pending: [...pending.entries()].map(([id, p]) => ({
          id,
          body: p.body,
          sent: p.sent,
          next: p.next,
          created_at: p.created_at,
        })),
        channel_retries: [...channelRetries.entries()].map(([id, r]) => ({
          id,
          channel: r.channel,
          title: r.title,
          message: r.message,
          attempts: r.attempts,
          next: r.next,
          created_at: r.created_at,
        })),
      },
      null,
      2,
    );
  }

  function rememberSeenAck(id) {
    if (!id) return false;
    const key = String(id);
    if (seenAckIds.has(key)) return false;
    seenAckIds.add(key);
    while (seenAckIds.size > MAX_SEEN_ACK_IDS) {
      const oldest = seenAckIds.values().next().value;
      seenAckIds.delete(oldest);
    }
    return true;
  }

  function loadPending() {
    try {
      const raw = fs.readFileSync(PENDING_FILE, "utf8");
      const parsed = JSON.parse(raw);
      let items = [];
      if (Array.isArray(parsed)) {
        // Backwards-compatible migration from Milestone 1 array format
        items = parsed;
      } else if (parsed && typeof parsed === "object") {
        if (typeof parsed.ack_since === "number" && Number.isFinite(parsed.ack_since)) {
          ackSince = Math.max(0, Math.floor(parsed.ack_since));
        }
        if (Array.isArray(parsed.seen_ack_ids)) {
          for (const sid of parsed.seen_ack_ids) rememberSeenAck(sid);
        }
        if (Array.isArray(parsed.pending)) items = parsed.pending;
        if (Array.isArray(parsed.channel_retries)) {
          for (const r of parsed.channel_retries) {
            if (!r || !r.id || !r.channel || !r.title) continue;
            channelRetries.set(String(r.id), {
              channel: String(r.channel),
              title: String(r.title),
              message: String(r.message || ""),
              attempts: Number(r.attempts) || 1,
              next: Number(r.next) || nowMs() + gap,
              created_at: Number(r.created_at) || nowMs(),
            });
          }
        }
      }
      let earliestAlertSec = null;
      for (const entry of items) {
        if (!entry || !entry.id || !entry.body) continue;
        const createdAt =
          typeof entry.created_at === "number" && Number.isFinite(entry.created_at)
            ? entry.created_at
            : nowMs();
        pending.set(String(entry.id), {
          body: entry.body,
          sent: Number(entry.sent) || 1,
          next: Number(entry.next) || nowMs() + gap,
          created_at: createdAt,
        });
        const cSec = Math.floor(createdAt / 1000);
        if (earliestAlertSec === null || cSec < earliestAlertSec) earliestAlertSec = cSec;
      }
      // If we migrated a v1 file without ack_since, anchor replay safely at earliest pending alert
      if (Array.isArray(parsed) && earliestAlertSec !== null) {
        ackSince = Math.min(ackSince, earliestAlertSec);
      }
      lastSavedJson = raw;
    } catch (e) {
      // No pending file yet or unreadable — start clean without crashing.
      lastSavedJson = null;
    }
  }

  function savePending(force = false) {
    try {
      const json = serializeState();
      if (!force && json === lastSavedJson) return false;
      fs.mkdirSync(path.dirname(PENDING_FILE), { recursive: true });
      const tmp = PENDING_FILE + ".tmp";
      fs.writeFileSync(tmp, json, "utf8");
      fs.renameSync(tmp, PENDING_FILE);
      lastSavedJson = json;
      metrics.diskWrites += 1;
      return true;
    } catch (e) {
      lastError = "pending save: " + e.message;
      console.error(lastError);
      return false;
    }
  }

  loadPending();

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  async function postTelegram(title, message, overrideToken, overrideChatId) {
    const tok = String(overrideToken || tgToken || "").trim();
    const cid = String(overrideChatId || tgChatId || "").trim();
    if (!tok || !cid) return { ok: false, error: "Telegram bot token and chat ID are required" };
    try {
      const text = `<b>${escapeHtml(title)}</b>\n${escapeHtml(message)}`;
      const res = await fetchFn(`https://api.telegram.org/bot${tok}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: cid,
          text,
          parse_mode: "HTML",
          disable_notification: false,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data || data.ok !== true) {
        const desc = (data && data.description) ? String(data.description).slice(0, 160) : ("HTTP " + res.status);
        lastError = "telegram: " + desc;
        return { ok: false, error: desc };
      }
      lastError = "";
      return { ok: true, messageId: data.result && data.result.message_id != null ? data.result.message_id : null };
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 160);
      lastError = "telegram: " + msg;
      return { ok: false, error: msg };
    }
  }

  async function getTelegramBotInfo(overrideToken) {
    const tok = String(overrideToken || tgToken || "").trim();
    if (!tok) return { ok: false, error: "Enter your Telegram Bot Token first" };
    try {
      const res = await fetchFn(`https://api.telegram.org/bot${tok}/getMe`, {
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data || data.ok !== true || !data.result) {
        return { ok: false, error: (data && data.description) ? String(data.description).slice(0, 160) : ("HTTP " + res.status) };
      }
      const u = String(data.result.username || "").trim();
      const url = u ? `https://t.me/${u}?start=connect` : "";
      return { ok: true, username: u, name: String(data.result.first_name || u || "Telegram Bot"), url };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 160) };
    }
  }

  async function detectTelegramChat(overrideToken) {
    const tok = String(overrideToken || tgToken || "").trim();
    if (!tok) return { ok: false, error: "Enter your Telegram Bot Token first" };
    try {
      const res = await fetchFn(`https://api.telegram.org/bot${tok}/getUpdates?limit=20`, {
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data || data.ok !== true) {
        const desc = (data && data.description) ? String(data.description).slice(0, 180) : ("HTTP " + res.status);
        if (res.status === 409 || /webhook/i.test(desc)) {
          return { ok: false, error: "This bot uses a Cloudflare webhook, so auto-detect is blocked by Telegram (409). Enter your numeric Chat ID directly (or message @userinfobot)." };
        }
        return { ok: false, error: desc };
      }
      const updates = Array.isArray(data.result) ? data.result : [];
      for (let i = updates.length - 1; i >= 0; i--) {
        const u = updates[i] || {};
        const msg = u.message || u.edited_message || u.channel_post || (u.callback_query && u.callback_query.message);
        const chat = msg && msg.chat;
        if (chat && chat.id != null) {
          const who = [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || chat.title || "chat";
          return { ok: true, chatId: String(chat.id), label: who };
        }
      }
      return { ok: false, error: "No messages found yet — open your bot in Telegram, tap Start (or send /start), then click Detect again." };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 160) };
    }
  }

  async function postDiscord(title, message, overrideUrl) {
    const url = String(overrideUrl || discordUrl || "").trim();
    if (!/^https:\/\/(ptb\.|canary\.)?discord(app)?\.com\/api\/webhooks\//i.test(url)) {
      return { ok: false, error: "Enter a valid Discord webhook URL (https://discord.com/api/webhooks/...)" };
    }
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "Timer Tray",
          embeds: [{ title: String(title || "Timer Tray"), description: String(message || ""), color: 3900150, timestamp: new Date().toISOString() }],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const err = `HTTP ${res.status}`;
        lastError = "discord: " + err;
        return { ok: false, error: err };
      }
      lastError = "";
      return { ok: true };
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 160);
      lastError = "discord: " + msg;
      return { ok: false, error: msg };
    }
  }

  async function postWebhook(title, message, overrideUrl) {
    const url = String(overrideUrl || webhookUrl || "").trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
      return { ok: false, error: "Enter a valid http:// or https:// webhook URL" };
    }
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "timer-tray",
          title: String(title || "Timer Tray"),
          message: String(message || ""),
          text: `${title}: ${message}`,
          timestamp: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const err = `HTTP ${res.status}`;
        lastError = "webhook: " + err;
        return { ok: false, error: err };
      }
      lastError = "";
      return { ok: true };
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 160);
      lastError = "webhook: " + msg;
      return { ok: false, error: msg };
    }
  }

  async function post(body) {
    if (!ntfyEnabled || !topic) return false;
    try {
      const res = await fetchFn(server, {
        method: "POST",
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        let detail = "";
        try {
          const ej = await res.json();
          if (ej && ej.error) detail = ": " + String(ej.error).slice(0, 140);
        } catch (_) {}
        lastError = "ntfy HTTP " + res.status + detail;
        console.error(lastError);
        return false;
      }
      lastError = "";
      return true;
    } catch (e) {
      lastError = "ntfy: " + e.message;
      console.error(lastError);
      return false;
    }
  }

  function queueChannelRetry(channel, title, message) {
    const id = crypto.randomUUID();
    const createdAt = nowMs();
    channelRetries.set(id, {
      channel,
      title: String(title || ""),
      message: String(message || ""),
      attempts: 1,
      next: createdAt + gap,
      created_at: createdAt,
    });
    metrics.channelRetriesQueued += 1;
    savePending();
    return id;
  }

  function deliverWithRetry(channel, fn, title, message) {
    return Promise.resolve()
      .then(() => fn(title, message))
      .then((res) => {
        if (!res || !res.ok) queueChannelRetry(channel, title, message);
        return res;
      })
      .catch(() => {
        queueChannelRetry(channel, title, message);
        return { ok: false, error: "queued for retry" };
      });
  }

  async function send(title, message, priority, important) {
    if (tgEnabled) {
      deliverWithRetry("telegram", postTelegram, title, message);
    }
    if (discordEnabled) {
      deliverWithRetry("discord", postDiscord, title, message);
    }
    if (webhookEnabled) {
      deliverWithRetry("webhook", postWebhook, title, message);
    }
    if (!ntfyEnabled || !topic) return null;
    const body = { topic, title, message, priority };
    let alertId = null;
    const createdAt = nowMs();
    const seenAction = {
      action: "http",
      label: "Seen",
      url: server + "/" + topic + "-ack",
      method: "POST",
      body: alertId,
      clear: true,
    };
    if (important) {
      alertId = crypto.randomUUID();
      seenAction.body = alertId;
      body.priority = 5;
      body.actions = [seenAction];
      // Anchor ackSince no later than this alert if this is the first pending item
      const cSec = Math.floor(createdAt / 1000);
      if (pending.size === 0 || cSec < ackSince) {
        ackSince = Math.max(0, cSec - 1);
      }
      pending.set(alertId, { body, sent: 1, next: createdAt + gap, created_at: createdAt });
      savePending();
    }
    const ok = await post(body).catch(() => false);
    if (!ok && !alertId) {
      // Delivery failed and this was not already queued: retry so no alert is silently lost.
      alertId = crypto.randomUUID();
      seenAction.body = alertId;
      const retryBody = { topic, title, message, priority: 5, actions: [seenAction] };
      pending.set(alertId, { body: retryBody, sent: 1, next: createdAt + gap, created_at: createdAt });
      savePending();
    }
    return alertId;
  }

  async function readAcks() {
    // Skip unnecessary HTTP polling when ntfy is disabled, no topic is configured, or no alerts are pending.
    if (!ntfyEnabled || !topic || pending.size === 0) return false;
    if (ackPollIntervalMs > 0 && nowMs() - lastAckPollMs < ackPollIntervalMs) return false;
    lastAckPollMs = nowMs();
    metrics.ackPolls += 1;
    let changed = false;
    try {
      // Cushion 120s behind ackSince so PC clock skew (e.g. +62s fast) never hides fresh ACKs.
      // Replayed messages are safely deduplicated by seenAckIds.
      const querySince = Math.max(0, Math.floor(ackSince) - 120);
      const res = await fetchFn(
        server + "/" + topic + "-ack/json?poll=1&since=" + querySince,
        { signal: AbortSignal.timeout(15000) },
      );
      if (!res.ok) {
        lastError = "ntfy ack HTTP " + res.status;
        console.error(lastError);
        return false;
      }
      const text = await res.text();
      let maxSeenTs = ackSince;
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch (parseErr) {
          metrics.malformedLines += 1;
          continue; // Never let one malformed line abort the rest of the batch!
        }
        if (!ev || typeof ev !== "object") continue;
        if (typeof ev.time === "number" && Number.isFinite(ev.time) && ev.time > maxSeenTs) {
          maxSeenTs = Math.floor(ev.time);
        }
        // Ignore ntfy control events (e.g. open/keepalive) that are not messages
        if (ev.event && ev.event !== "message") continue;

        const msgId = ev.id ? "msg:" + String(ev.id) : null;
        if (msgId && seenAckIds.has(msgId)) {
          metrics.replaysIgnored += 1;
          continue;
        }
        const ackedAlertId = typeof ev.message === "string" ? ev.message.trim() : "";
        if (msgId) {
          rememberSeenAck(msgId);
          changed = true;
        }
        if (ackedAlertId) {
          const alertKey = "alert:" + ackedAlertId;
          if (seenAckIds.has(alertKey) && !pending.has(ackedAlertId)) {
            metrics.replaysIgnored += 1;
            continue;
          }
          rememberSeenAck(alertKey);
          if (pending.delete(ackedAlertId)) {
            metrics.acksApplied += 1;
            changed = true;
          }
        }
      }
      if (maxSeenTs > ackSince) {
        ackSince = maxSeenTs;
        changed = true;
      }
      lastError = "";
    } catch (e) {
      lastError = "ntfy ack: " + e.message;
      console.error(lastError);
    }
    return changed;
  }

  async function tick() {
    if (busy) return;
    busy = true;
    let changed = false;
    try {
      if (await readAcks()) changed = true;
      const now = nowMs();
      const dueList = [...pending].filter(([, p]) => now >= p.next);
      for (const [id, p] of dueList) {
        await post(p.body);
        p.sent += 1;
        p.next = nowMs() + gap;
        if (p.sent >= max) pending.delete(id);
        changed = true;
      }
      const dueRetries = [...channelRetries].filter(([, r]) => now >= r.next);
      for (const [id, r] of dueRetries) {
        let res = { ok: false };
        if (r.channel === "telegram" && tgEnabled) res = await postTelegram(r.title, r.message);
        else if (r.channel === "discord" && discordEnabled) res = await postDiscord(r.title, r.message);
        else if (r.channel === "webhook" && webhookEnabled) res = await postWebhook(r.title, r.message);
        else {
          channelRetries.delete(id);
          changed = true;
          continue;
        }
        if (res && res.ok) {
          channelRetries.delete(id);
          metrics.channelRetriesSucceeded += 1;
        } else {
          r.attempts += 1;
          r.next = nowMs() + channelRetryDelay(r.attempts);
          if (r.attempts >= channelRetryMax) channelRetries.delete(id);
        }
        changed = true;
      }
      if (changed) savePending();
    } finally {
      busy = false;
    }
  }

  async function sendAsync(title, message, priority, important) {
    if (tgEnabled && !(ntfyEnabled && topic)) {
      const tr = await postTelegram(title, message);
      if (discordEnabled) postDiscord(title, message).catch(() => {});
      if (webhookEnabled) postWebhook(title, message).catch(() => {});
      return { ok: tr.ok, alertId: tr.messageId != null ? String(tr.messageId) : null, channel: "telegram", error: tr.error || "" };
    }
    if (discordEnabled && !(ntfyEnabled && topic)) {
      const dr = await postDiscord(title, message);
      if (webhookEnabled) postWebhook(title, message).catch(() => {});
      return { ok: dr.ok, alertId: null, channel: "discord", error: dr.error || "" };
    }
    if (webhookEnabled && !(ntfyEnabled && topic)) {
      const wr = await postWebhook(title, message);
      return { ok: wr.ok, alertId: null, channel: "webhook", error: wr.error || "" };
    }
    if (!ntfyEnabled || !topic) {
      return { ok: false, alertId: null, error: "No phone channel enabled. Configure Telegram, Discord, Webhook, or ntfy in Phone Alerts." };
    }
    if (tgEnabled) postTelegram(title, message).catch(() => {});
    if (discordEnabled) postDiscord(title, message).catch(() => {});
    if (webhookEnabled) postWebhook(title, message).catch(() => {});
    const body = { topic, title, message, priority };
    let alertId = null;
    if (important) {
      alertId = crypto.randomUUID();
      const createdAt = nowMs();
      body.priority = 5;
      body.actions = [
        {
          action: "http",
          label: "Seen",
          url: server + "/" + topic + "-ack",
          method: "POST",
          body: alertId,
          clear: true,
        },
      ];
      const cSec = Math.floor(createdAt / 1000);
      if (pending.size === 0 || cSec < ackSince) {
        ackSince = Math.max(0, cSec - 1);
      }
      pending.set(alertId, { body, sent: 1, next: createdAt + gap, created_at: createdAt });
      savePending();
    }
    const ok = await post(body);
    if (!ok && alertId) {
      // Do not queue fake un-delivered test alerts for repeat spam if initial POST failed
      pending.delete(alertId);
      savePending();
      return { ok: false, alertId: null, error: lastError || "Failed to reach ntfy server" };
    }
    return { ok, alertId, error: ok ? "" : (lastError || "Failed to reach ntfy server") };
  }

  return {
    send,
    sendAsync,
    sendTelegramAsync: postTelegram,
    sendDiscordAsync: postDiscord,
    sendWebhookAsync: postWebhook,
    getTelegramBotInfo,
    detectTelegramChat,
    hasTelegram: () => tgEnabled,
    hasDiscord: () => discordEnabled,
    hasWebhook: () => webhookEnabled,
    hasNtfy: () => Boolean(ntfyEnabled && topic),
    tick,
    seen: (id) => {
      if (!id) return false;
      const k = String(id);
      const removed = pending.delete(k);
      const remembered = rememberSeenAck("alert:" + k);
      if (removed || remembered) {
        metrics.acksApplied += removed ? 1 : 0;
        savePending();
      }
      return removed;
    },
    seenAll: () => {
      if (pending.size === 0) return;
      for (const id of pending.keys()) rememberSeenAck("alert:" + id);
      pending.clear();
      savePending();
    },
    waiting: () => pending.size + channelRetries.size,
    pendingList: () =>
      [...pending.entries()].map(([id, p]) => ({
        id,
        title: p.body.title,
        sent: p.sent,
        created_at: p.created_at,
      })),
    getState: () => ({ ackSince, pendingCount: pending.size, seenCount: seenAckIds.size, lastError, metrics: { ...metrics } }),
  };
};
