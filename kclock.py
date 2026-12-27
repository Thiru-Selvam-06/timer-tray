"""Read Kaggle's EXACT run clock from the kernel log (sub-second sync).
python kclock.py OWNER/KERNEL          follow a running kernel
python kclock.py OWNER/KERNEL --final  length of a finished run

Sync strategy:
  1. PRIMARY (EXACT ±0.3s): Parse ISO-8601 UTC timestamps embedded in log lines
     (e.g. [2026-12-25T13:18:39Z]) minus event["time"]. Immune to replay bursts!
  2. SECONDARY (live-only): Only when no UTC timestamps exist, lock on arrival
     deltas that track event["time"] deltas in real time (ignores replay bursts).
"""
import datetime as dt
import json
import re
import statistics
import sys
import threading
import time
from kaggle.api.kaggle_api_extended import KaggleApi

ISO_RE = re.compile(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)")

api = KaggleApi()
api.authenticate()
kernel = sys.argv[1]


def out(data):
    print(json.dumps(data), flush=True)


def parse_iso_utc(s):
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


if "--final" in sys.argv:
    events = json.loads(api.kernels_logs(kernel) or "[]")
    times = [float(e["time"]) for e in events if "time" in e]
    if times:
        duration = max(times)
        out({"duration": duration, "kaggle_secs": round(duration, 1)})
    sys.exit()

utc_estimates = []
utc_lo = None
utc_hi = None
live_best = None
prev_ev_time = None
prev_arrived = None
latest_ev_t = None
sent = None
lock = threading.Lock()


def current_state():
    with lock:
        if utc_lo is not None and utc_hi is not None and utc_lo <= utc_hi:
            # Exact tight-interval midpoint from integer-second UTC timestamps:
            # ts_int <= actual_ts < ts_int + 1  ==>  ts_int - ev_t <= start < ts_int + 1 - ev_t
            return (round((utc_lo + utc_hi) / 2.0, 3), True, "utc")
        if utc_estimates:
            # Fallback median if a clock skew made bounds cross
            return (round(statistics.median(utc_estimates[-25:]), 3), True, "utc")
        if live_best is not None:
            return (round(live_best, 3), True, "live")
        return None


def report():
    global sent
    st = current_state()
    if st is None:
        return
    payload = {"start": st[0], "live": st[1], "source": st[2]}
    if latest_ev_t is not None:
        payload["kaggle_secs"] = round(latest_ev_t, 1)
    key = (payload["start"], payload["live"], payload["source"], payload.get("kaggle_secs"))
    if key != sent:
        sent = key
        out(payload)


def ticker():
    while True:
        time.sleep(1.5)
        report()


threading.Thread(target=ticker, daemon=True).start()

for event in api.kernels_logs_stream(kernel):
    if "time" not in event:
        continue
    ev_t = float(event["time"])
    latest_ev_t = ev_t
    arrived = time.time()
    data_str = str(event.get("data") or "")

    # 1. Exact UTC anchor from log line
    m = ISO_RE.search(data_str)
    if m:
        ts_epoch = parse_iso_utc(m.group(1))
        if ts_epoch is not None and ev_t >= 0:
            has_frac = "." in m.group(1)
            est_lo = ts_epoch - ev_t
            est_hi = est_lo if has_frac else est_lo + 1.0
            est_mid = (est_lo + est_hi) / 2.0
            # Sanity check: reject clearly bogus timestamps (>48h from now or in future)
            if abs(arrived - est_mid) < 48 * 3600 and est_mid <= arrived + 10:
                with lock:
                    utc_estimates.append(est_mid)
                    if has_frac:
                        utc_lo = est_lo
                        utc_hi = est_hi
                    else:
                        new_lo = est_lo if utc_lo is None else max(utc_lo, est_lo)
                        new_hi = est_hi if utc_hi is None else min(utc_hi, est_hi)
                        if new_lo <= new_hi:
                            utc_lo, utc_hi = new_lo, new_hi
                report()
                prev_ev_time, prev_arrived = ev_t, arrived
                continue

    # 2. Live-delta fallback (ignores burst replay where dt_arrived << dt_ev_t)
    if prev_ev_time is not None and prev_arrived is not None:
        dt_ev = ev_t - prev_ev_time
        dt_ar = arrived - prev_arrived
        if dt_ar >= 1.5 and dt_ev > 0 and abs(dt_ar - dt_ev) <= 2.5:
            cand = arrived - ev_t
            with lock:
                live_best = cand if live_best is None else min(live_best, cand)
            report()
    prev_ev_time, prev_arrived = ev_t, arrived
    report()

report()
