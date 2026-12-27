# Timer Tray

> **Free, open-source, local-first desktop monitor for all long-running tasks** — AI/ML training, local LLMs (Ollama, vLLM, llama.cpp, ComfyUI, Whisper), cloud notebooks (Kaggle), GitHub Actions, builds, HTTP status endpoints, and AI coding agents — with an Apple Live Activity-style floating pill, animated status mascot, MCP server, and instant phone alerts (Telegram, Discord, Webhook, ntfy).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6.svg)](#quick-start)
[![Electron](https://img.shields.io/badge/Built%20with-Electron-47848F.svg)](tray/package.json)
[![MCP Ready](https://img.shields.io/badge/MCP-8%20Tools-22c55e.svg)](AGENT_INSTRUCTIONS.md)

**Website:** https://thiru-selvam-06.github.io/timer-tray/  
**Repository:** https://github.com/Thiru-Selvam-06/timer-tray  
**AI Discovery (`llms.txt`):** https://thiru-selvam-06.github.io/timer-tray/llms.txt

---

## 2× Speed Walkthrough Video

![Timer Tray 2x Speed Tour](docs/demo-2x.gif)

**[Watch / Download Full HD 2× Speed MP4 (`demo-2x.mp4`)](https://thiru-selvam-06.github.io/timer-tray/demo-2x.mp4)**

---

## Screenshots

### Transparent Color-Changing Mascot
No square background — the mascot body itself shifts color to represent your job state:

![Timer Tray transparent mascot states](docs/mascot-states.png)

### Apple Live Activity Mini Tray & Full Tray Popover

<p align="center">
  <img src="docs/mini-tray-running.png" alt="Timer Tray Apple Live Activity Mini Tray" width="440" />
  &nbsp;&nbsp;
  <img src="docs/full-tray.png" alt="Timer Tray Full Popover" width="380" />
</p>

### Main Dashboard & Control Hub

| Jobs, Agent Tasks & Local ML Scanner | Phone Alerts (Telegram QR, Discord, Webhook, ntfy) |
| :---: | :---: |
| ![Jobs & Overview Dashboard](docs/dashboard-jobs.png) | ![Phone Alerts Dashboard](docs/dashboard-alerts.png) |

| Integrations & MCP | Settings & Mascot Controls |
| :---: | :---: |
| ![Integrations Dashboard](docs/dashboard-integrations.png) | ![Settings Dashboard](docs/dashboard-settings.png) |

---

## Why Timer Tray?

Stop alt-tabbing to check whether a model training run, build, notebook, CI workflow, or AI agent finished or got stuck in a queue. Timer Tray keeps a tiny, distraction-free floating mascot and resizable **Apple Live Activity** card on your desktop, and pings your phone the moment a job completes, fails, or needs input.

- **Local-first & private:** Zero accounts, zero SaaS, zero telemetry. Tokens and configs live strictly in `%USERPROFILE%\.kaggle_monitor\config.json` (masked in UI).
- **Universal task support:** Built for *every* long-running workflow — not tied to any single cloud provider.
- **Zero-clutter startup:** Optionally launches **only when a long AI agent task runs** (`>= min_minutes`), rather than sitting on every Windows boot.

---

## Key Features

### Floating UI & Mascot
- **Transparent color-changing mascot:** No square background — the mascot body itself shifts color to match job state:
  - **Blue** — running · **Yellow** — queued · **Amber** — waiting / needs input · **Green** — finished · **Red** — failed · **White** — idle / paused
- **Resizable Apple Live Activity mini tray (`dot.html`):** Pure black rounded card with centered tabular rolling clock, circular progress ring wrapping a tinted mascot cutout, `↗` direct job/app link, pause/quit/settings/refresh/minimize controls, and drag-to-resize corner handle (size persisted in `config.json`).
- **Auto-collapse on click outside:** Clicking anywhere outside the mini tray or full tray collapses back to the mascot icon cleanly with zero flicker.
- **Unified Apple-black Dashboard (`dashboard.html`):** Single window for Jobs & Overview, Phone Alerts, Connections & MCP, Integrations, and Settings.

### Providers & Task Recognition
- **Local command wrapper (`jobrun.py`):** Track any command with UUID identity, atomic heartbeat JSON, child process-tree graceful termination on Ctrl+C, and automatic secret masking.
- **Local process & ML model scanner (`local_detect.py`):** Read-only discovery for long-running Python, Ollama, llama.cpp / llama-server, vLLM, LM Studio, ComfyUI, Stable Diffusion, Kohya, Whisper, PyTorch/torchrun, Accelerate, DeepSpeed, Diffusers, Jupyter, ffmpeg, Blender, Cargo, pytest, Docker/Podman, Node, and Java/Gradle/Maven jobs.
- **AI coding agent hooks (`hook.py`):** Automatic tracking for **Antigravity** (and hook templates for Claude Code, Cursor, Codex CLI). Launches Timer Tray silently via `pythonw.exe` only when a task runs long (`>= min_minutes`) or enters `waiting`.
- **Local stdio MCP server (`mcp_server.py`):** Exposes 8 tools (`register_job`, `update_job`, `request_attention`, `complete_job`, `fail_job`, `cancel_job`, `get_job`, `list_jobs`) for any MCP-capable AI assistant or desktop app.
- **GitHub Actions:** Tracks exact workflow `run_id` via `gh` CLI (or latest run if unpinned).
- **Generic HTTP/JSON endpoints:** Poll any status URL with dot-path `field`, `progress_field`, `message_field`, and optional Bearer token env var.
- **Cloud notebooks (Kaggle CLI):** Optional integration with version-aware timers, queued vs running state separation, and runtime second sync (`kclock.py`).

### Phone & Mobile Alerts
- **Telegram Bot API (recommended):** Instant native push notifications with built-in offline **Bot QR code** auto-loaded from your saved token and Chat ID auto-detect.
- **Discord Webhook:** Rich embed notifications to mobile/desktop Discord.
- **Generic Webhook:** Clean JSON POST (`{ source, title, message, text, timestamp }`) for Slack, Gotify, Pushover relays, Home Assistant, n8n, or Zapier.
- **ntfy (optional legacy):** Persistent ACK cursor (`pending.json`), replay deduplication, repeat alerts until tapped **Seen**, and offline subscribe QR code.
- **Optional Cloudflare Worker companion (`cloud_worker/`):** Keep monitoring cloud jobs 24/7 even when your PC is turned off.

---

## Quick Start

### Requirements
- Windows 10 or Windows 11
- Node.js 18+ (for Electron tray app)
- Python 3.10+ (for `jobrun.py`, `local_detect.py`, `hook.py`, `mcp_server.py`, `kclock.py`)
- **Required Python package for local tracking:** `pip install psutil` (required by `jobrun.py` and `local_detect.py`)
- Optional Python packages:
  - `pip install mcp` (required for `mcp_server.py` stdio MCP server)
  - `pip install kaggle` (required for optional Kaggle notebook monitoring)
- Optional CLI: `gh` CLI (for GitHub Actions)

### 1. Clone Into `%USERPROFILE%\.kaggle_monitor` & Install

> `hook.py` expects the tray app at `%USERPROFILE%\.kaggle_monitor\tray\launch_tray.vbs`, so cloning directly there makes hooks and long-task auto-launch work out of the box.

```powershell
# If %USERPROFILE%\.kaggle_monitor already exists with files, back it up (or clone elsewhere and copy tray/ + *.py over) first.
git clone https://github.com/Thiru-Selvam-06/timer-tray.git "$env:USERPROFILE\.kaggle_monitor"
cd "$env:USERPROFILE\.kaggle_monitor\tray"
npm install
pip install psutil
```

*(Optional: run `pip install mcp` for the MCP server and `pip install kaggle` for Kaggle monitoring.)*

### 2. Create Your Local Config

Copy `config.example.json` to `%USERPROFILE%\.kaggle_monitor\config.json` and edit your alert channels / jobs (or configure them in the Dashboard UI after launch).

### 3. Run Timer Tray

```bash
npm start
```

Or double-click `tray/launch_tray.vbs` for a windowless background launch (no console window).

---

## Track Any Local Command or ML Model

```bash
python %USERPROFILE%\.kaggle_monitor\jobrun.py "Llama Fine-Tune" --expected-minutes 45 -- python train.py
```

Or scan already-running local models & builds from **Dashboard → Jobs & Overview → Scan Local Tasks**.

## Connect an AI Agent via MCP

Add to your MCP client config:

```json
{
  "mcpServers": {
    "timer-tray": {
      "command": "python",
      "args": ["%USERPROFILE%/.kaggle_monitor/mcp_server.py"]
    }
  }
}
```

See [AGENT_INSTRUCTIONS.md](AGENT_INSTRUCTIONS.md) for the full lifecycle (`register_job` → `update_job` → `complete_job` / `fail_job`).

---

## Security & Privacy

- No secrets are committed in this repository.
- API keys, bot tokens, and webhook URLs are stored locally in `%USERPROFILE%\.kaggle_monitor\config.json`, masked in the UI, and never sent anywhere except the provider you explicitly enable.
- Command-line scanning (`local_detect.py` and `jobrun.py`) masks `--token`, `--key`, `--api-key`, `--password`, `--secret`, `*_TOKEN=`, `*_KEY=`, `*_SECRET=`, and `Bearer` values.

---

## Keywords

`timer-tray`, `long-running-tasks`, `task-monitor`, `system-tray`, `electron`, `apple-live-activity`, `dynamic-island`, `mcp-server`, `model-context-protocol`, `ai-agent-hooks`, `local-llm-monitor`, `ollama`, `pytorch`, `comfyui`, `kaggle-monitor`, `github-actions-monitor`, `telegram-bot-alerts`, `discord-webhook`, `ntfy`, `local-first`, `open-source`, `windows-utility`

---

## License

Released under the [MIT License](LICENSE).
