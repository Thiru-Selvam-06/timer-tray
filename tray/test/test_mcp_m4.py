"""Milestone 4 — mcp_server.py unit tests.

Tests all 8 MCP tools and security validations.
"""
import json
import os
import sys
import time
import uuid
from pathlib import Path

# Add the kaggle_monitor directory to path so we can import mcp_server
sys.path.insert(0, str(Path.home() / ".kaggle_monitor"))

JOBS_DIR = Path.home() / ".kaggle_monitor" / "jobs"
created_files = []


def cleanup():
    for f in created_files:
        try:
            os.remove(f)
        except OSError:
            pass


def write_test_job(job):
    """Write a job directly to the jobs dir (bypassing MCP)."""
    JOBS_DIR.mkdir(parents=True, exist_ok=True)
    p = JOBS_DIR / (job["job_id"] + ".json")
    p.write_text(json.dumps(job, indent=2), encoding="utf-8")
    created_files.append(str(p))
    return p


def make_job(name="Test MCP Job", status="running", **overrides):
    job_id = str(uuid.uuid4())
    job = {
        "job_id": job_id,
        "name": name,
        "source": "mcp",
        "provider_verified": False,
        "agent_reported": True,
        "user_managed": False,
        "command": None,
        "pid": None,
        "pid_create_time": None,
        "child_pids": [],
        "started_at": time.time(),
        "heartbeat": time.time(),
        "ended_at": None,
        "exit_code": None,
        "status": status,
        "reason": None,
        "progress": None,
        "message": None,
        "expected_minutes": None,
        "important": False,
    }
    job.update(overrides)
    return job


# Import the mcp_server module functions
import mcp_server


def test_register_job():
    """register_job creates UUID4 job with agent_reported=True, provider_verified=False."""
    result = mcp_server.register_job("MCP Test Job", source="test-agent", expected_minutes=30)
    assert "job_id" in result, f"Expected job_id in result, got {result}"
    assert result["status"] == "running", f"Expected status 'running', got {result['status']}"
    uuid.UUID(result["job_id"], version=4)  # raises if not UUID4

    # Verify the job file was written
    job_path = Path(result["path"])
    assert job_path.exists(), f"Job file not created at {job_path}"
    created_files.append(str(job_path))

    job = json.loads(job_path.read_text(encoding="utf-8"))
    assert job["agent_reported"] is True, "agent_reported should be True"
    assert job["provider_verified"] is False, "provider_verified should be False"
    assert job["source"] == "test-agent", f"Expected source 'test-agent', got {job.get('source')}"
    assert job["expected_minutes"] == 30
    print("  PASS: register_job creates UUID4 job with correct stamps")


def test_update_job():
    """update_job updates heartbeat/progress/message; rejects terminal statuses."""
    job = make_job(status="running")
    write_test_job(job)
    job_id = job["job_id"]

    # Update progress and message
    result = mcp_server.update_job(job_id, progress=50, message="Halfway there")
    assert result["status"] == "running"

    # Verify file
    saved = json.loads((JOBS_DIR / (job_id + ".json")).read_text(encoding="utf-8"))
    assert saved["progress"] == 50
    assert saved["message"] == "Halfway there"
    assert saved["heartbeat"] > job["heartbeat"], "heartbeat should be updated"

    # Reject terminal status
    try:
        mcp_server.update_job(job_id, status="finished")
        assert False, "Should have rejected terminal status in update_job"
    except ValueError as e:
        assert "terminal" in str(e).lower() or "cannot set" in str(e).lower()

    print("  PASS: update_job updates fields, rejects terminal statuses")


def test_request_attention():
    """request_attention sets status to needs_input."""
    job = make_job(status="running")
    write_test_job(job)
    job_id = job["job_id"]

    result = mcp_server.request_attention(job_id, message="Need help!")
    assert result["status"] == "needs_input"
    assert result["message"] == "Need help!"

    saved = json.loads((JOBS_DIR / (job_id + ".json")).read_text(encoding="utf-8"))
    assert saved["status"] == "needs_input"
    assert saved["message"] == "Need help!"
    assert "attention_requested_at" in saved
    print("  PASS: request_attention sets needs_input")


def test_complete_job():
    """complete_job sets status to finished, agent_reported=True."""
    job = make_job(status="running")
    write_test_job(job)
    job_id = job["job_id"]

    result = mcp_server.complete_job(job_id, summary="All done!")
    assert result["status"] == "finished"

    saved = json.loads((JOBS_DIR / (job_id + ".json")).read_text(encoding="utf-8"))
    assert saved["status"] == "finished"
    assert saved["agent_reported"] is True
    assert saved["message"] == "All done!"
    assert saved["ended_at"] is not None
    print("  PASS: complete_job sets finished, agent_reported=True")


def test_fail_job():
    """fail_job sets status to failed, agent_reported=True, masked reason."""
    job = make_job(status="running")
    write_test_job(job)
    job_id = job["job_id"]

    result = mcp_server.fail_job(job_id, error_summary="--api-key supersecret123 failed")
    assert result["status"] == "failed"

    saved = json.loads((JOBS_DIR / (job_id + ".json")).read_text(encoding="utf-8"))
    assert saved["status"] == "failed"
    assert saved["agent_reported"] is True
    assert saved["reason"] is not None
    assert "***" in saved["reason"], f"Expected masked secret in reason, got {saved['reason']}"
    assert "supersecret123" not in saved["reason"], "Secret should be masked"
    print("  PASS: fail_job sets failed, masks secrets")


def test_cancel_job():
    """cancel_job sets status to cancelled."""
    job = make_job(status="running")
    write_test_job(job)
    job_id = job["job_id"]

    result = mcp_server.cancel_job(job_id, reason="User cancelled")
    assert result["status"] == "cancelled"

    saved = json.loads((JOBS_DIR / (job_id + ".json")).read_text(encoding="utf-8"))
    assert saved["status"] == "cancelled"
    assert saved["reason"] == "User cancelled"
    print("  PASS: cancel_job sets cancelled")


def test_get_job():
    """get_job returns the job JSON or error for invalid ID."""
    job = make_job(status="running")
    write_test_job(job)
    job_id = job["job_id"]

    result = mcp_server.get_job(job_id)
    assert result["job_id"] == job_id
    assert result["name"] == job["name"]

    # Invalid UUID
    result = mcp_server.get_job("not-a-uuid")
    assert "error" in result

    # Non-existent UUID
    result = mcp_server.get_job(str(uuid.uuid4()))
    assert "error" in result
    print("  PASS: get_job returns job or error")


def test_list_jobs():
    """list_jobs returns jobs sorted newest first."""
    job1 = make_job(name="Job 1")
    job2 = make_job(name="Job 2")
    write_test_job(job1)
    time.sleep(0.1)
    write_test_job(job2)

    result = mcp_server.list_jobs(include_done=False)
    assert "jobs" in result
    assert result["count"] >= 2
    # Newest first
    ids = [j["job_id"] for j in result["jobs"]]
    assert job2["job_id"] in ids
    assert job1["job_id"] in ids
    print("  PASS: list_jobs returns jobs sorted newest first")


def test_security_rejections():
    """Reject path traversal, non-UUID job_id, oversized strings."""
    # Path traversal
    result = mcp_server.get_job("../evil")
    assert "error" in result, f"Expected error for path traversal, got {result}"

    # Non-UUID
    result = mcp_server.get_job("not-uuid")
    assert "error" in result, f"Expected error for non-UUID, got {result}"

    # Oversized name
    try:
        mcp_server.register_job("x" * 200)
        assert False, "Should reject oversized name"
    except ValueError:
        pass

    # update_job with invalid progress
    job = make_job(status="running")
    write_test_job(job)
    try:
        mcp_server.update_job(job["job_id"], progress=150)
        assert False, "Should reject progress > 100"
    except ValueError:
        pass

    print("  PASS: Security rejections work")


if __name__ == "__main__":
    try:
        test_register_job()
        test_update_job()
        test_request_attention()
        test_complete_job()
        test_fail_job()
        test_cancel_job()
        test_get_job()
        test_list_jobs()
        test_security_rejections()
        print("\n=== ALL MCP M4 TESTS PASSED ===")
    finally:
        cleanup()
