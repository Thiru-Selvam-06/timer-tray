"""Local stdio MCP server for Timer Tray.

Shares the same job store as jobrun.py: %USERPROFILE%\.kaggle_monitor\jobs\<job_id>.json
with atomic writes (tmp + os.replace). All MCP-created/updated jobs are stamped
agent_reported: true, provider_verified: false so the UI never presents agent
reports as independent provider verification.

Exposes 8 tools: register_job, update_job, request_attention, complete_job,
fail_job, cancel_job, get_job, list_jobs.
"""
import json
import os
import re
import time
import uuid
from pathlib import Path

from mcp.server.fastmcp import FastMCP

JOBS_DIR = Path.home() / ".kaggle_monitor" / "jobs"

UUID4_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.IGNORECASE)
MAX_NAME = 120
MAX_SOURCE = 60
MAX_MESSAGE = 500
MAX_ERROR = 200

_SECRET_PATTERNS = [
    re.compile(r"(--token\b)\S+", re.IGNORECASE),
    re.compile(r"(--key\b)\S+", re.IGNORECASE),
    re.compile(r"(--api[-_]?key\b)\S+", re.IGNORECASE),
    re.compile(r"(--password\b)\S+", re.IGNORECASE),
    re.compile(r"(--secret\b)\S+", re.IGNORECASE),
    re.compile(r"([A-Za-z_][A-Za-z0-9_]*_TOKEN\s*=\s*\S+)", re.IGNORECASE),
    re.compile(r"([A-Za-z_][A-Za-z0-9_]*_KEY\s*=\s*\S+)", re.IGNORECASE),
    re.compile(r"([A-Za-z_][A-Za-z0-9_]*_SECRET\s*=\s*\S+)", re.IGNORECASE),
    re.compile(r"(Bearer\s+)\S+", re.IGNORECASE),
]


def mask_secrets(s):
    if not s:
        return s
    # Inline patterns: --token=value, TOKEN=value, Bearer token
    for pat in _SECRET_PATTERNS:
        s = pat.sub(lambda m: m.group(1) + "***", s)
    # Flag + value separated by space: --api-key value
    flag_value_pat = re.compile(r"(--token\b|--key\b|--api[-_]?key\b|--password\b|--secret\b)\s+(\S+)", re.IGNORECASE)
    s = flag_value_pat.sub(lambda m: m.group(1) + " ***", s)
    return s


def validate_job_id(job_id):
    """Strict UUID4 validation; reject traversal, null bytes, oversized strings."""
    if not job_id or not isinstance(job_id, str):
        raise ValueError("job_id is required")
    if "\x00" in job_id or "/" in job_id or "\\" in job_id or ".." in job_id:
        raise ValueError("invalid job_id")
    if not UUID4_RE.match(job_id):
        raise ValueError("job_id must be a UUID4")
    return job_id


def validate_name(name, max_len=MAX_NAME):
    if not name or not isinstance(name, str):
        raise ValueError("name is required")
    if len(name) > max_len:
        raise ValueError("name too long")
    return mask_secrets(name.strip())


def validate_source(source, max_len=MAX_SOURCE):
    if source is None:
        return "mcp"
    if not isinstance(source, str):
        raise ValueError("source must be a string")
    if len(source) > max_len:
        raise ValueError("source too long")
    return mask_secrets(source.strip())


def validate_message(msg, max_len=MAX_MESSAGE):
    if msg is None:
        return None
    if not isinstance(msg, str):
        raise ValueError("message must be a string")
    if len(msg) > max_len:
        raise ValueError("message too long")
    return mask_secrets(msg)


def job_path(job_id):
    return JOBS_DIR / (job_id + ".json")


def read_job(job_id):
    p = job_path(job_id)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def write_job(job):
    JOBS_DIR.mkdir(parents=True, exist_ok=True)
    p = job_path(job["job_id"])
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(job, indent=2), encoding="utf-8")
    os.replace(tmp, p)


app = FastMCP("timer-tray")


@app.tool()
def register_job(name: str, source: str = "mcp", expected_minutes: int = None, provider_ref: str = None):
    """Register a new long-running job. Returns {job_id, status, path}."""
    name = validate_name(name)
    source = validate_source(source)
    if provider_ref is not None:
        provider_ref = mask_secrets(str(provider_ref)[:200])
    if expected_minutes is not None:
        expected_minutes = int(expected_minutes)
        if expected_minutes < 1:
            raise ValueError("expected_minutes must be >= 1")
    job_id = str(uuid.uuid4())
    now = time.time()
    job = {
        "job_id": job_id,
        "name": name,
        "source": source,
        "provider_verified": False,
        "agent_reported": True,
        "user_managed": False,
        "command": None,
        "pid": None,
        "pid_create_time": None,
        "child_pids": [],
        "started_at": now,
        "heartbeat": now,
        "ended_at": None,
        "exit_code": None,
        "status": "running",
        "reason": None,
        "progress": None,
        "message": None,
        "expected_minutes": expected_minutes,
        "provider_ref": provider_ref,
        "important": False,
    }
    write_job(job)
    return {"job_id": job_id, "status": "running", "path": str(job_path(job_id))}


@app.tool()
def update_job(job_id: str, progress: int = None, message: str = None, status: str = None):
    """Update heartbeat/progress/message on an existing job. Non-terminal statuses only."""
    validate_job_id(job_id)
    job = read_job(job_id)
    if not job:
        raise ValueError("job not found")
    if progress is not None:
        progress = int(progress)
        if progress < 0 or progress > 100:
            raise ValueError("progress must be 0-100")
        job["progress"] = progress
    if message is not None:
        job["message"] = validate_message(message)
    if status is not None:
        if status not in ("queued", "running", "needs_input"):
            raise ValueError("update_job cannot set terminal status; use complete_job/fail_job/cancel_job")
        job["status"] = status
    job["heartbeat"] = time.time()
    write_job(job)
    return {"job_id": job_id, "status": job["status"], "heartbeat": job["heartbeat"]}


@app.tool()
def request_attention(job_id: str, message: str = None):
    """Set status to needs_input and trigger a high-priority alert."""
    validate_job_id(job_id)
    job = read_job(job_id)
    if not job:
        raise ValueError("job not found")
    job["status"] = "needs_input"
    job["message"] = validate_message(message)
    job["heartbeat"] = time.time()
    job["attention_requested_at"] = time.time()
    write_job(job)
    return {"job_id": job_id, "status": "needs_input", "message": job["message"]}


@app.tool()
def complete_job(job_id: str, summary: str = None):
    """Mark a job as finished (agent-reported)."""
    validate_job_id(job_id)
    job = read_job(job_id)
    if not job:
        raise ValueError("job not found")
    job["status"] = "finished"
    job["ended_at"] = time.time()
    job["message"] = validate_message(summary)
    job["agent_reported"] = True
    write_job(job)
    return {"job_id": job_id, "status": "finished", "ended_at": job["ended_at"]}


@app.tool()
def fail_job(job_id: str, error_summary: str):
    """Mark a job as failed (agent-reported)."""
    validate_job_id(job_id)
    job = read_job(job_id)
    if not job:
        raise ValueError("job not found")
    if not error_summary:
        raise ValueError("error_summary is required")
    job["status"] = "failed"
    job["ended_at"] = time.time()
    job["reason"] = mask_secrets(str(error_summary)[:MAX_ERROR])
    job["agent_reported"] = True
    write_job(job)
    return {"job_id": job_id, "status": "failed", "reason": job["reason"]}


@app.tool()
def cancel_job(job_id: str, reason: str = None):
    """Mark a job as cancelled."""
    validate_job_id(job_id)
    job = read_job(job_id)
    if not job:
        raise ValueError("job not found")
    job["status"] = "cancelled"
    job["ended_at"] = time.time()
    job["reason"] = mask_secrets(str(reason)[:MAX_ERROR]) if reason else None
    write_job(job)
    return {"job_id": job_id, "status": "cancelled", "ended_at": job["ended_at"]}


@app.tool()
def get_job(job_id: str):
    """Return the validated job JSON (or structured error if missing/invalid ID)."""
    try:
        validate_job_id(job_id)
    except ValueError as e:
        return {"error": str(e)}
    job = read_job(job_id)
    if not job:
        return {"error": "job not found"}
    return job


@app.tool()
def list_jobs(include_done: bool = False):
    """List jobs in jobs/ sorted newest first."""
    JOBS_DIR.mkdir(parents=True, exist_ok=True)
    jobs = []
    for f in JOBS_DIR.glob("*.json"):
        try:
            job = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not include_done and job.get("status") in ("finished", "failed", "cancelled"):
            continue
        jobs.append(job)
    jobs.sort(key=lambda j: j.get("heartbeat", 0), reverse=True)
    return {"jobs": jobs, "count": len(jobs)}


if __name__ == "__main__":
    app.run()
