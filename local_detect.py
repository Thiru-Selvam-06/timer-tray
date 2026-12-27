"""Read-only local process discovery helper for Timer Tray.

Scans running processes via psutil and returns candidate long-running jobs that
the user may want to track. Never auto-creates alerts or auto-promotes to
monitored jobs -- candidates are presented for user confirmation only.

Config keys (in %USERPROFILE%\.kaggle_monitor\config.json):
  local_detect_enabled:      bool   (default false -- opt-in)
  local_detect_grace_seconds: int   (default 90 -- ignore processes younger than this)
  local_detect_include:      [str]  (optional regex patterns to include)
  local_detect_exclude:      [str]  (optional regex patterns to exclude)
"""

import json
import os
import re
import time
from pathlib import Path

import psutil

HOME = Path.home() / ".kaggle_monitor"
CONFIG_PATH = HOME / "config.json"

# Default exclusions: dev servers, daemons, browsers, editors, Timer Tray itself.
DEFAULT_EXCLUDE = [
    r"Code\.exe", r"code\.exe", r"electron", r"chrome\.exe", r"msedge\.exe",
    r"firefox\.exe", r"explorer\.exe", r"svchost\.exe", r"services\.exe",
    r"lsass\.exe", r"wininit\.exe", r"spoolsv\.exe", r"dwm\.exe",
    r"lsp", r"language.server", r"pylance", r"jedi",
    r"vite", r"next dev", r"nodemon", r"webpack-dev",
    r"kclock\.py", r"jobrun\.py", r"mcp_server\.py", r"local_detect\.py",
    r"timer.tray", r"wscript\.exe",
]

# Include hints: long-running AI/ML models, training, media rendering, builds, and scripts.
DEFAULT_INCLUDE = [
    r"ollama", r"llama[-_ ]?server", r"llama\.cpp", r"vllm", r"lm.?studio",
    r"comfyui", r"stable[-_ ]?diffusion", r"kohya", r"kobold", r"whisper",
    r"torchrun", r"accelerate", r"deepspeed", r"pytorch", r"diffusers",
    r"transformers", r"jupyter", r"ffmpeg", r"blender",
    r"python", r"pythonw", r"pip",
    r"java", r"gradle", r"maven", r"mvn",
    r"node", r"npm", r"npx", r"cargo", r"rustc", r"pytest",
    r"docker", r"docker-compose", r"podman",
    r"train", r"fit\(", r"eval", r"inference", r"notebook",
    r"build", r"compile", r"make ",
]


def _load_config():
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8").replace("\ufeff", ""))
    except Exception:
        return {}


def _compile_list(patterns):
    out = []
    for p in patterns or []:
        try:
            out.append(re.compile(p, re.IGNORECASE))
        except re.error:
            pass
    return out


def _mask_secrets(cmdline):
    """Mask obvious secret-ish tokens in a command line string."""
    s = cmdline
    patterns = [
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
    for pat in patterns:
        s = pat.sub(lambda m: m.group(1) + "***", s)
    return s


def discover_candidates():
    """Return a list of candidate process dicts (read-only, secrets masked)."""
    config = _load_config()
    enabled = config.get("local_detect_enabled", False)
    grace = config.get("local_detect_grace_seconds", 90)
    include_re = _compile_list(config.get("local_detect_include", DEFAULT_INCLUDE))
    exclude_re = _compile_list(config.get("local_detect_exclude", DEFAULT_EXCLUDE))

    now = time.time()
    cutoff = now - grace
    candidates = []

    for proc in psutil.process_iter(["pid", "name", "cmdline", "create_time", "username"]):
        try:
            info = proc.info
            pid = info.get("pid")
            cmdline = info.get("cmdline") or []
            create_time = info.get("create_time") or 0
            name = info.get("name") or ""
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue

        if not cmdline:
            continue
        # Skip Timer Tray itself and processes younger than grace period.
        if create_time and create_time > cutoff:
            continue

        cmd_str = " ".join(cmdline)
        masked_cmd = _mask_secrets(cmd_str)

        # Apply exclude rules.
        if any(p.search(cmd_str) or p.search(name) for p in exclude_re):
            continue

        # Apply include rules (when include list is non-empty, require a match).
        if include_re and not any(p.search(cmd_str) or p.search(name) for p in include_re):
            continue

        candidates.append({
            "pid": pid,
            "name": name or (cmdline[0] if cmdline else "unknown"),
            "cmdline_masked": masked_cmd,
            "create_time": create_time,
            "age_seconds": round(now - create_time, 1) if create_time else None,
        })

    # Sort newest first.
    candidates.sort(key=lambda c: c["create_time"] or 0, reverse=True)
    return {
        "enabled": enabled,
        "grace_seconds": grace,
        "candidates": candidates,
        "count": len(candidates),
    }


if __name__ == "__main__":
    import sys
    result = discover_candidates()
    print(json.dumps(result, indent=2))
    if not result["enabled"]:
        print("\n(local_detect_enabled is false — opt-in in config.json)", file=sys.stderr)
