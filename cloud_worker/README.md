# Timer Tray Cloud — LIVE on Cloudflare Workers

**Live URL:** `https://timer-tray-cloud.your-username.workers.dev`  
**Account ID:** `f6db46551d262bbe92fb272ffad66027`  
**KV Namespace:** `timer-tray-kv` (`YOUR_CLOUDFLARE_KV_NAMESPACE_ID`)  
**Cron Trigger:** `* * * * *` (every 1 minute, 24/7 — works even when your PC is **OFF**)  
**Push Server:** `https://ntfy.sh` (from Cloudflare's edge → native Google FCM push, zero background battery on Android Play Store `ntfy`!)  
**Observability:** Logs + Traces enabled

## Final One-Time Step: Add 5 Encrypted Secrets
In **Cloudflare Dashboard → Workers & Pages → `timer-tray-cloud` → Settings → Variables and Secrets**, add these **5 encrypted Secrets** (type: **Secret**):

| Name | Value |
|---|---|
| `KAGGLE_USERNAME` | Your Kaggle username (`your-username`) |
| `KAGGLE_KEY` | Your API key from `%USERPROFILE%\.kaggle\kaggle.json` |
| `NTFY_TOPIC` | A private random topic name (subscribe to it in the Play Store `ntfy` app on **`https://ntfy.sh`**) |
| `API_TOKEN` | A long random password for `/status`, `/poll`, `/test`, and the mobile web UI |
| `ACK_TOKEN` | Another random token used by the notification's inline **Seen** button |

*(Alternatively, run `cf auth login` locally and upload via `cf deploy --secrets-file secrets.json`, then delete `secrets.json`.)*

## Endpoints
- `GET /health` — public health check
- `GET /` — mobile-friendly dark-slate dashboard (prompts for `API_TOKEN`)
- `GET /status` (`Authorization: Bearer <API_TOKEN>`) — Timer Tray JSON feed
- `POST /poll` (`Authorization: Bearer <API_TOKEN>`) — trigger an immediate poll
- `POST /test` (`Authorization: Bearer <API_TOKEN>`) — send a test FCM push via `ntfy.sh`
- `POST /ack/<alertId>?token=<ACK_TOKEN>` — clears an alert (called automatically by the Android **Seen** button)
