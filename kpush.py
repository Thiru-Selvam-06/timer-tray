"""Push a Kaggle kernel and record the exact push time.
Usage: python kpush.py FOLDER [extra kaggle push options]"""
import json, subprocess, sys, time
from pathlib import Path

if len(sys.argv) < 2:
    sys.exit(__doc__)
folder = Path(sys.argv[1])
meta = json.loads((folder / "kernel-metadata.json").read_text(encoding="utf-8-sig"))
started = time.time()
p = subprocess.run(["kaggle", "kernels", "push", "-p", str(folder)] + sys.argv[2:],
                   capture_output=True, text=True, errors="replace")
out = p.stdout + p.stderr
print(out)
if p.returncode != 0 or "push error" in out.lower():
    sys.exit(1)
starts = Path.home() / ".kaggle_monitor" / "starts"
starts.mkdir(parents=True, exist_ok=True)
(starts / (meta["id"].replace("/", "__") + ".json")).write_text(
    json.dumps({"started_at": started}), encoding="utf-8")
