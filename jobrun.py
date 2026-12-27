"""Run a local command as a tracked job with UUID identity and process-tree lifecycle.

Usage:
  python jobrun.py "Job name" [--expected-minutes N] [--important] -- command arg1 arg2

Writes a unique `jobs/<job_id>.json` record (atomic tmp + os.replace) and updates
heartbeat while the command runs. On Ctrl+C / SIGTERM, terminates the entire
child process tree gracefully then records `cancelled`.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

import psutil

JOBS_DIR = Path.home() / ".kaggle_monitor" / "jobs"

# Obvious secret-ish flags / env-ish patterns to mask in stored command lines.
_SECRET_PATTERNS = [
    re.compile(r"(--token\b)(.+)", re.IGNORECASE),
    re.compile(r"(--key\b)(.+)", re.IGNORECASE),
    re.compile(r"(--api[-_]?key\b)(.+)", re.IGNORECASE),
    re.compile(r"(--password\b)(.+)", re.IGNORECASE),
    re.compile(r"(--secret\b)(.+)", re.IGNORECASE),
    re.compile(r"([A-Za-z_][A-Za-z0-9_]*_TOKEN\s*=\s*).+", re.IGNORECASE),
    re.compile(r"([A-Za-z_][A-Za-z0-9_]*_KEY\s*=\s*).+", re.IGNORECASE),
    re.compile(r"([A-Za-z_][A-Za-z0-9_]*_SECRET\s*=\s*).+", re.IGNORECASE),
    re.compile(r"(Bearer\s+).+", re.IGNORECASE),
    re.compile(r"(-p\s+).+", re.IGNORECASE),
]


def mask_command(cmd):
    """Return a sanitized copy of `cmd` with obvious secret values masked."""
    out = []
    i = 0
    while i < len(cmd):
        s = str(cmd[i])
        masked = False
        # Check if this arg is a secret flag that takes the next arg as value
        flag_patterns = [
            re.compile(r"^(--token\b)$", re.IGNORECASE),
            re.compile(r"^(--key\b)$", re.IGNORECASE),
            re.compile(r"^(--api[-_]?key\b)$", re.IGNORECASE),
            re.compile(r"^(--password\b)$", re.IGNORECASE),
            re.compile(r"^(--secret\b)$", re.IGNORECASE),
        ]
        is_secret_flag = any(p.match(s) for p in flag_patterns)
        if is_secret_flag and i + 1 < len(cmd):
            out.append(s)
            out.append("***")
            i += 2
            continue
        # Check inline patterns (--token=value, TOKEN=value, Bearer token)
        for pat in _SECRET_PATTERNS:
            m = pat.match(s)
            if m:
                s = m.group(1) + "***"
                masked = True
                break
        out.append(s)
        i += 1
    return out


def mask_reason(reason):
    """Mask obvious secret content in a stderr reason line."""
    if not reason:
        return reason
    s = str(reason)
    for pat in _SECRET_PATTERNS:
        s = pat.sub(lambda m: m.group(1) + "***", s)
    return s[:200]


def save_job(job, path):
    """Atomically write job JSON to `path` via tmp + os.replace."""
    job["heartbeat"] = time.time()
    tmp = path.with_suffix(".tmp")
    try:
        tmp.write_text(json.dumps(job, indent=2), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


def terminate_tree(proc):
    """Gracefully terminate `proc` and its entire child process tree."""
    try:
        parent = psutil.Process(proc.pid)
    except psutil.NoSuchProcess:
        return
    try:
        children = parent.children(recursive=True)
    except psutil.NoSuchProcess:
        children = []
    for child in children:
        try:
            child.terminate()
        except psutil.NoSuchProcess:
            pass
    try:
        parent.terminate()
    except psutil.NoSuchProcess:
        pass
    gone, alive = psutil.wait_procs([parent] + children, timeout=5)
    for p in alive:
        try:
            p.kill()
        except psutil.NoSuchProcess:
            pass


def main():
    # Manual arg parsing: jobrun.py "Name" [--expected-minutes N] [--important] -- cmd args...
    argv = sys.argv[1:]
    if len(argv) < 3 or "--" not in argv:
        sys.exit('usage: python jobrun.py "Job name" [--expected-minutes N] [--important] -- command arg1 arg2')

    dash_idx = argv.index("--")
    name = argv[0]
    flags = argv[1:dash_idx]
    cmd = argv[dash_idx + 1:]

    expected_minutes = None
    important = False
    i = 0
    while i < len(flags):
        f = flags[i]
        if f == "--expected-minutes" and i + 1 < len(flags):
            expected_minutes = int(flags[i + 1])
            i += 2
        elif f == "--important":
            important = True
            i += 1
        else:
            i += 1

    if not cmd:
        sys.exit('usage: python jobrun.py "Job name" [--expected-minutes N] [--important] -- command arg1 arg2')

    JOBS_DIR.mkdir(parents=True, exist_ok=True)
    job_id = str(uuid.uuid4())
    path = JOBS_DIR / (job_id + ".json")

    job = {
        "job_id": job_id,
        "name": name,
        "source": "jobrun",
        "provider_verified": False,
        "agent_reported": False,
        "user_managed": True,
        "command": mask_command(cmd),
        "pid": None,
        "pid_create_time": None,
        "child_pids": [],
        "started_at": time.time(),
        "heartbeat": time.time(),
        "ended_at": None,
        "exit_code": None,
        "status": "running",
        "reason": None,
        "progress": None,
        "message": None,
        "expected_minutes": expected_minutes,
        "important": important,
    }
    save_job(job, path)

    code = 1
    proc = None
    try:
        proc = subprocess.Popen(
            [shutil.which(cmd[0]) or cmd[0]] + cmd[1:],
            stderr=subprocess.PIPE,
            stdout=None,  # stream normally to the terminal
            text=True,
            errors="replace",
        )
        job["pid"] = proc.pid
        try:
            p = psutil.Process(proc.pid)
            job["pid_create_time"] = p.create_time()
        except psutil.NoSuchProcess:
            job["pid_create_time"] = None
        save_job(job, path)

        last_stderr = ""

        def watch_errors():
            nonlocal last_stderr
            try:
                for line in proc.stderr or []:
                    sys.stderr.write(line)
                    if line.strip():
                        last_stderr = mask_reason(line.strip())
            except (ValueError, OSError):
                pass

        reader = threading.Thread(target=watch_errors, daemon=True)
        reader.start()

        while proc.poll() is None:
            # Refresh child PIDs periodically.
            try:
                p = psutil.Process(proc.pid)
                job["child_pids"] = [c.pid for c in p.children(recursive=True)]
            except psutil.NoSuchProcess:
                job["child_pids"] = []
            save_job(job, path)
            time.sleep(2)

        code = proc.returncode
        reader.join(timeout=5)
        job["status"] = "finished" if code == 0 else "failed"
        job["exit_code"] = code
        if last_stderr and code != 0:
            job["reason"] = last_stderr
    except KeyboardInterrupt:
        job["status"] = "cancelled"
        job["exit_code"] = None
        job["reason"] = "Cancelled by user (Ctrl+C)"
        if proc is not None:
            terminate_tree(proc)
    except OSError as e:
        print(e)
        job["status"] = "failed"
        job["exit_code"] = None
        job["reason"] = str(e)[:200]
    finally:
        job["ended_at"] = time.time()
        save_job(job, path)
    sys.exit(130 if job["status"] == "cancelled" else (code if isinstance(code, int) else 1))


if __name__ == "__main__":
    main()
