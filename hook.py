"""Called by an AI tool's hook. Usage: python hook.py APP start|stop|waiting|resume
Records one file per task in ~/.kaggle_monitor/agents. Stores no prompt text.
Also supports internal detached mode: python hook.py --watch <agent_json_path>
which starts Timer Tray only when a task runs long (>= min_minutes) or enters waiting,
so Timer Tray does not need to run on every system startup."""
import json, os, re, subprocess, sys, time
from pathlib import Path

BASE = Path.home() / ".kaggle_monitor"
CONFIG_PATH = BASE / "config.json"
LAUNCH_VBS = BASE / "tray" / "launch_tray.vbs"
STALE_S = 12 * 3600


def _read_json(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None


def _min_seconds() -> float:
    cfg = _read_json(CONFIG_PATH) or {}
    try:
        mm = float(cfg.get("min_minutes", 2))
        return max(0.0, mm) * 60.0
    except (TypeError, ValueError):
        return 120.0


def _tray_is_running() -> bool:
    if os.name != "nt":
        return False
    try:
        cmd = [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "if (Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'electron.exe' -and $_.CommandLine -like '*kaggle_monitor*' }) { 'YES' }",
        ]
        out = subprocess.check_output(
            cmd,
            stderr=subprocess.DEVNULL,
            timeout=6,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return b"YES" in out
    except Exception:
        return False


def _launch_tray():
    if os.name != "nt" or not LAUNCH_VBS.exists():
        return
    if _tray_is_running():
        return
    wscript = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "wscript.exe"
    if not wscript.exists():
        return
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
    subprocess.Popen(
        [str(wscript), str(LAUNCH_VBS)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
        close_fds=True,
    )


def _watch_task(task_path: Path):
    while True:
        job = _read_json(task_path)
        if not isinstance(job, dict):
            return
        status = str(job.get("status") or "")
        if status not in ("running", "waiting"):
            return
        now = time.time()
        updated = float(job.get("updated_at") or job.get("started_at") or now)
        if now - updated > STALE_S:
            return
        started = float(job.get("started_at") or now)
        if status == "waiting" or (now - started) >= _min_seconds():
            _launch_tray()
            return
        time.sleep(5)


def _spawn_watcher(task_path: Path):
    if os.name != "nt" or not LAUNCH_VBS.exists():
        return
    exe = Path(sys.executable)
    pythonw = exe.with_name("pythonw.exe")
    runner = str(pythonw if pythonw.exists() else exe)
    flags = (
        getattr(subprocess, "CREATE_NO_WINDOW", 0)
        | getattr(subprocess, "DETACHED_PROCESS", 0)
        | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    )
    subprocess.Popen(
        [runner, str(Path(__file__).resolve()), "--watch", str(task_path)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
        close_fds=True,
    )


if len(sys.argv) >= 3 and sys.argv[1] == "--watch":
    try:
        _watch_task(Path(sys.argv[2]))
    except Exception:
        pass
    raise SystemExit(0)

app, event = sys.argv[1], sys.argv[2]
# the reply each tool expects on stdout
reply = {"decision": "stop"} if (app, event) == ("antigravity", "stop") else {}

try:
    data = json.loads(sys.stdin.buffer.read().decode("utf-8-sig") or "{}")
    task = str(data.get("conversationId") or data.get("session_id")
               or data.get("conversation_id") or "unknown")
    folders = data.get("workspacePaths") or data.get("workspace_roots") or [data.get("cwd")]
    project = Path(folders[0]).name if folders and folders[0] else "task"

    home = BASE / "agents"
    home.mkdir(parents=True, exist_ok=True)
    path = home / (app + "_" + re.sub(r"[^A-Za-z0-9_-]", "_", task)[:80] + ".json")
    job = _read_json(path)
    if not isinstance(job, dict):
        job = None

    now = time.time()
    live = bool(job and job.get("status") in ("running", "waiting"))
    should_watch = False
    if event == "start":
        # some tools call this many times in one task: keep the first start time
        if not live:
            job = {"id": task, "app": app, "name": project, "status": "running",
                   "started_at": now, "ended_at": None}
            should_watch = True
        else:
            job["status"] = "running"
    elif event == "waiting" and live:
        job["status"] = "waiting"
        should_watch = True
    elif event == "resume" and live:
        job["status"] = "running"
    elif event == "stop" and live:
        if data.get("fullyIdle", True):  # False = background work still going
            failed = data.get("error") or data.get("status") == "error"
            cancelled = data.get("status") == "aborted"
            job["status"] = "failed" if failed else "cancelled" if cancelled else "finished"
            job["ended_at"] = now
    if job:
        job["updated_at"] = now
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(job), encoding="utf-8")
        os.replace(tmp, path)
    if should_watch:
        _spawn_watcher(path)
except Exception as e:  # never block the AI tool
    print("job hook: %s" % e, file=sys.stderr)

print(json.dumps(reply))
