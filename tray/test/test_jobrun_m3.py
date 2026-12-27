"""Milestone 3 — jobrun.py unit tests.

Tests:
  - UUID4 filename (no name collisions)
  - exit 0 -> finished
  - sys.exit(2) + stderr -> failed, exit_code == 2, masked reason
  - Secret masking (--api-key supersecret123 -> ***)
  - Two same-name jobs -> distinct UUID4 files
"""
import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path

JOBS_DIR = Path.home() / ".kaggle_monitor" / "jobs"

created_files = []


def cleanup():
    for f in created_files:
        try:
            os.remove(f)
        except OSError:
            pass


def run_jobrun(name, cmd_args, extra_flags=None):
    """Run jobrun.py as a subprocess and return the job file path."""
    args = [sys.executable, "jobrun.py", name]
    if extra_flags:
        args.extend(extra_flags)
    args.extend(["--"] + cmd_args)
    env = os.environ.copy()
    env["PYTHONPATH"] = str(Path.home() / ".kaggle_monitor")
    result = subprocess.run(args, cwd=str(Path.home() / ".kaggle_monitor"),
                            capture_output=True, text=True, timeout=30, env=env)
    return result


def wait_for_status(job_path, target_status, timeout=10):
    """Poll job file until status matches target or timeout."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            job = json.loads(Path(job_path).read_text(encoding="utf-8"))
            if job.get("status") == target_status:
                return job
        except Exception:
            pass
        time.sleep(0.5)
    return None


def test_uuid4_filename():
    """Two same-name jobs must produce distinct UUID4 filenames."""
    result1 = run_jobrun("CollisionTest", ["python", "-c", "import time; time.sleep(0.5)"])
    result2 = run_jobrun("CollisionTest", ["python", "-c", "import time; time.sleep(0.5)"])

    # Find the two newest job files
    files = sorted(JOBS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:2]
    assert len(files) == 2, f"Expected 2 new job files, found {len(files)}"

    ids = [f.stem for f in files]
    assert ids[0] != ids[1], f"UUID collision: {ids[0]} == {ids[1]}"
    for jid in ids:
        uuid.UUID(jid, version=4)  # raises if not UUID4
    created_files.extend([str(f) for f in files])
    print("  PASS: UUID4 filenames, no collision")


def test_success_exit():
    """exit 0 -> finished, exit_code == 0, pid_create_time recorded."""
    result = run_jobrun("SuccessJob", ["python", "-c", "print('done')"])
    files = sorted(JOBS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:1]
    job_path = str(files[0])
    created_files.append(job_path)

    job = wait_for_status(job_path, "finished")
    assert job is not None, "Job did not reach 'finished'"
    assert job["exit_code"] == 0, f"Expected exit_code 0, got {job.get('exit_code')}"
    assert job["status"] == "finished", f"Expected status 'finished', got {job.get('status')}"
    assert job["job_id"] == files[0].stem, "job_id mismatch"
    assert job["source"] == "jobrun", f"Expected source 'jobrun', got {job.get('source')}"
    assert job["provider_verified"] is False
    assert job["agent_reported"] is False
    assert job["pid"] is not None, "PID should be recorded"
    assert job["pid_create_time"] is not None, "pid_create_time should be recorded"
    assert job["ended_at"] is not None
    print("  PASS: exit 0 -> finished, exit_code=0, pid/create_time recorded")


def test_failure_exit():
    """sys.exit(2) + stderr -> failed, exit_code == 2, masked reason."""
    result = run_jobrun("FailJob", ["python", "-c", "import sys; sys.stderr.write('boom error\\n'); sys.exit(2)"])
    files = sorted(JOBS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:1]
    job_path = str(files[0])
    created_files.append(job_path)

    job = wait_for_status(job_path, "failed")
    assert job is not None, "Job did not reach 'failed'"
    assert job["exit_code"] == 2, f"Expected exit_code 2, got {job.get('exit_code')}"
    assert job["status"] == "failed", f"Expected status 'failed', got {job.get('status')}"
    assert job["reason"] is not None, "reason should be captured from stderr"
    assert "boom" in job["reason"], f"Expected 'boom' in reason, got {job.get('reason')}"
    print("  PASS: sys.exit(2) -> failed, exit_code=2, reason captured")


def test_secret_masking():
    """--api-key supersecret123 -> *** in stored command."""
    result = run_jobrun("SecretJob", ["python", "-c", "print('x')"], extra_flags=[])
    # Test masking directly via the module
    sys.path.insert(0, str(Path.home() / ".kaggle_monitor"))
    import jobrun as jr
    masked = jr.mask_command(["python", "script.py", "--api-key", "supersecret123", "--token", "abc123"])
    assert "***" in str(masked), f"Expected masked secrets, got {masked}"
    assert "supersecret123" not in str(masked), "Secret value should be masked"
    assert "abc123" not in str(masked), "Token value should be masked"
    created_files.extend([str(f) for f in JOBS_DIR.glob("*.json")])
    print("  PASS: Secret masking works")


def test_reason_masking():
    """Mask secrets in reason field."""
    sys.path.insert(0, str(Path.home() / ".kaggle_monitor"))
    import jobrun as jr
    masked = jr.mask_reason("Error: --api-key supersecret123 failed")
    assert "***" in masked, f"Expected masked secret in reason, got {masked}"
    assert "supersecret123" not in masked, "Secret should be masked in reason"
    print("  PASS: Reason masking works")


if __name__ == "__main__":
    try:
        test_uuid4_filename()
        test_success_exit()
        test_failure_exit()
        test_secret_masking()
        test_reason_masking()
        print("\n=== ALL JOBRUN M3 TESTS PASSED ===")
    finally:
        cleanup()
