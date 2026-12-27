# Timer Tray Cloud — Serverless 24/7 Monitor (Cloudflare Workers + Telegram)

Monitors your cloud notebook jobs every **1 minute** on Cloudflare's free tier — even when your PC is **OFF** — and sends instant **Telegram Bot** alerts with an inline **Seen** button.

## Key Reliability Features
- **Telegram Bot API** webhook (`/tg-webhook/<ACK_TOKEN>`) with `/start`, `/status`, `/test`, and inline **Seen** acknowledgement.
- **Enqueue-before-send retry queue:** alerts are saved into `pending` before calling Telegram, so transient failures retry automatically on the next cron.
- **KV free-tier safe:** saves to KV only when a job/alert/error changes, plus a **10-minute heartbeat** (~144 writes/day, well under Cloudflare's 1,000/day free limit).
- **Accurate Kaggle states:** maps empty JSON `{}` responses to `QUEUED` and anchors elapsed timers to Kaggle's UTC `lastRunTime`.

## One-Time Setup

1. Create a **KV Namespace** in Cloudflare (bind it as `MONITOR_KV` in `cloudflare.config.ts`).
2. Create a Telegram bot with **@BotFather** and copy its Bot Token.
3. In **Cloudflare Dashboard → Workers & Pages → `timer-tray-cloud` → Settings → Variables and Secrets**, add:

| Name | Type | Value |
|---|---|---|
| `KAGGLE_USERNAME` | Plain text / Secret | Your Kaggle username |
| `KAGGLE_KEY` | **Secret** | Your API key from `%USERPROFILE%\.kaggle\kaggle.json` |
| `TELEGRAM_BOT_TOKEN` | **Secret** | Bot token from **@BotFather** |
| `API_TOKEN` | **Secret** | Long random password for `/status`, `/poll`, `/test`, and the mobile web UI |
| `ACK_TOKEN` | **Secret** | Long random token securing `/tg-webhook/<ACK_TOKEN>` and `/ack/<id>?token=...` |
| `REPEAT_SECONDS` | Plain text (optional) | Reminder interval in seconds (default `120`) |
| `REPEAT_TIMES` | Plain text (optional) | Max reminder attempts until Seen (default `5`) |
| `WORKER_ORIGIN` | Plain text (optional) | Your `https://timer-tray-cloud.<subdomain>.workers.dev` origin |

4. **Immediately after deploying**, open your bot in Telegram and send **`/start`**.
   - **Security note:** If `tg_chat_id` is empty in KV, the **first person** who messages the bot becomes the owner. Always send `/start` right away (and verify with `/test`).

## Bot Commands
- `/start` — links your Telegram chat as the owner (first message only)
- `/status` — shows live cloud job status & elapsed times
- `/test` — sends a test Telegram alert with an inline **Seen** button

## HTTP Endpoints
- `GET /health` — public health check (`{ ok, service, channel: "telegram" }`)
- `GET /` — mobile-friendly dark dashboard (prompts for `API_TOKEN`)
- `GET /status` (`Authorization: Bearer <API_TOKEN>`) — JSON feed of jobs, pending alerts, last error, and `tg_linked`
- `POST /poll` (`Authorization: Bearer <API_TOKEN>`) — trigger an immediate poll
- `POST /test` (`Authorization: Bearer <API_TOKEN>`) — send a test Telegram alert
- `POST /ack/<alertId>?token=<ACK_TOKEN>` — clears a pending alert
- `POST /tg-webhook/<ACK_TOKEN>` — Telegram webhook receiver

## Verify After Setup
1. Send **`/test`** to your bot in Telegram and tap **Seen**.
2. Start a short Kaggle run, close your PC / desktop app, and confirm the finished Telegram alert arrives on your phone.
