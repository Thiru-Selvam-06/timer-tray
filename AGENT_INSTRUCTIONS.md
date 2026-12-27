# Timer Tray — AI Agent Instructions (MCP)

Timer Tray exposes a **local stdio MCP server** (`mcp_server.py`) so AI agents can
register, update, and report on long-running jobs without needing direct access to
the desktop UI. All jobs share a single local store:
`%USERPROFILE%\.kaggle_monitor\jobs\<job_id>.json`.

## When to register a job

Register a job when you are about to start work expected to take **more than ~2 minutes**,
for example: training runs, large builds, data migrations, long test suites, or any
task where you want Timer Tray to track progress and alert you when it needs attention.

## Tool lifecycle

Use the MCP tools in this order:

1. **`register_job(name, source, expected_minutes?, provider_ref?)`**
   - Creates a new job with a unique `job_id` (UUID4).
   - `source` should describe where the work is happening (e.g. `"cursor"`, `"claude"`, `"antigravity"`).
   - Returns `{job_id, status, path}`. **Save and reuse the `job_id`.**

2. **`update_job(job_id, progress?, message?, status?)`**
   - Call periodically to refresh heartbeat, progress (0–100), and a short message.
   - `status` can only be `queued`, `running`, or `needs_input`. Do not invent terminal states here.

3. **`request_attention(job_id, message?)`** (when blocked)
   - Sets `status: "needs_input"` and triggers a high-priority desktop + ntfy alert.
   - Use when you are waiting on user input, a decision, or unblocking.

4. **`complete_job(job_id, summary?)`** — work finished successfully (`status: "finished"`, agent-reported).
5. **`fail_job(job_id, error_summary)`** — work failed (`status: "failed"`, agent-reported).
6. **`cancel_job(job_id, reason?)`** — work was cancelled (`status: "cancelled"`).

## Important rules

- **Reuse the returned `job_id`** — never invent or guess job IDs.
- **Never claim provider-verified completion without evidence.** MCP jobs are stamped
  `agent_reported: true`, `provider_verified: false`. Timer Tray distinguishes these
  from provider-verified jobs (Kaggle, GitHub, HTTP) in the UI.
- **Secrets are masked** in all stored fields — never pass raw tokens, keys, or passwords.
- **One job per unit of work** — don't reuse a job_id for unrelated tasks.

## MCP server stdio config snippets

### Claude Code

Add to your MCP settings (usually `~/.claude.json` or project `.mcp.json`):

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

### Cursor

Add to Cursor MCP settings (Settings → Features → MCP):

```json
{
  "timer-tray": {
    "command": "python",
    "args": ["%USERPROFILE%/.kaggle_monitor/mcp_server.py"]
  }
}
```

### Antigravity

Add the MCP server via the Antigravity MCP configuration:

```json
{
  "name": "timer-tray",
  "command": "python",
  "args": ["%USERPROFILE%/.kaggle_monitor/mcp_server.py"]
}
```

> **Note:** ChatGPT remote MCP connections are out of scope for this local stdio server.
> Timer Tray's MCP server runs locally on your machine and communicates over stdio only.

## What Timer Tray does with MCP jobs

- Displays them in the Dashboard **Jobs & Overview** tab alongside provider jobs.
- Shows an `agent-reported` provenance chip so you know the status came from an agent,
  not an independent provider check.
- Raises a high-priority desktop + ntfy alert when a job enters `needs_input`.
- Never auto-promotes MCP reports to provider-verified status.
