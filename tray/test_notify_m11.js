// Isolated Milestone 1.1 regression test suite for tray/notify.js.
// Uses a local mock HTTP ntfy server and a temporary dataDir — ZERO real Kaggle/ntfy calls.
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const makeNotifier = require("./notify");

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-m11-"));
  let ackMessages = [];
  let published = [];
  let ackRequestUrls = [];
  let sendBadJson = false;

  const server = http.createServer((req, res) => {
    if (req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try { published.push(JSON.parse(body)); } catch { published.push(body); }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
      return;
    }
    if (req.method === "GET" && req.url.includes("-ack/json")) {
      ackRequestUrls.push(req.url);
      const u = new URL(req.url, "http://127.0.0.1");
      const since = Number(u.searchParams.get("since") || 0);
      const lines = [];
      if (sendBadJson) lines.push("{not valid json!!");
      for (const m of ackMessages) {
        if (m.time >= since) lines.push(JSON.stringify(m));
      }
      if (sendBadJson) lines.push("another broken line");
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end(lines.join("\n") + (lines.length ? "\n" : ""));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let passed = 0;

  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`[PASS ${passed}/6] ${name}`);
  }

  try {
    // 1. Alert pending -> tray closes -> user acks -> tray restarts -> ACK still processed
    await test("ACK sent while app closed is processed after restart", async () => {
      const d = path.join(tmpDir, "case1");
      let clock = 1700000100000;
      const n1 = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "t1", repeat_seconds: 120, repeat_times: 5 }, { dataDir: d, now: () => clock });
      const alertId = await n1.send("Job A", "Done", 5, true);
      assert(alertId, "send should return alert UUID");
      assert.strictEqual(n1.waiting(), 1);
      assert(typeof n1.pendingList()[0].created_at === "number", "created_at must be stored");

      // App "closes" (new instance created later while clock moved forward +60s)
      clock += 60000;
      ackMessages = [{ id: "m1", event: "message", time: 1700000120, message: alertId }];
      const n2 = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "t1", repeat_seconds: 120, repeat_times: 5 }, { dataDir: d, now: () => clock });
      await n2.tick();
      assert.strictEqual(n2.waiting(), 0, "ACK during downtime must clear alert after restart");
      assert.strictEqual(n2.getState().metrics.acksApplied, 1);
    });

    // 2. Replayed acknowledgement messages do not cause duplicate actions
    await test("Replayed ACKs are deduplicated", async () => {
      const d = path.join(tmpDir, "case2");
      let clock = 1700000200000;
      const n = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "t2" }, { dataDir: d, now: () => clock });
      const id = await n.send("Job R", "Done", 5, true);
      const id2 = await n.send("Job R2", "Done", 5, true);
      ackMessages = [
        { id: "dup-msg-1", event: "message", time: 1700000210, message: id },
        { id: "dup-msg-1", event: "message", time: 1700000210, message: id },
      ];
      await n.tick();
      const firstWrites = n.getState().metrics.diskWrites;
      // Poll again with exact same replayed message while id2 keeps polling active
      await n.tick();
      assert.strictEqual(n.waiting(), 1, "id2 must remain pending");
      assert.strictEqual(n.getState().metrics.acksApplied, 1, "must apply ACK only once");
      assert(n.getState().metrics.replaysIgnored >= 1, "must ignore replayed message");
      assert.strictEqual(n.getState().metrics.diskWrites, firstWrites, "must not write disk on pure replay");
    });

    // 3. Malformed JSON line does not prevent valid later messages in batch
    await test("Malformed JSON skipped per message", async () => {
      const d = path.join(tmpDir, "case3");
      let clock = 1700000300000;
      sendBadJson = true;
      const n = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "t3" }, { dataDir: d, now: () => clock });
      const id = await n.send("Job M", "Done", 5, true);
      ackMessages = [{ id: "m-good", event: "message", time: 1700000310, message: id }];
      await n.tick();
      sendBadJson = false;
      assert.strictEqual(n.waiting(), 0, "valid message after malformed JSON must still apply");
      assert.strictEqual(n.getState().metrics.malformedLines, 2);
    });

    // 4. Empty pending alerts skip ACK polling and skip disk writes
    await test("Empty pending skips polling and disk writes", async () => {
      const d = path.join(tmpDir, "case4");
      ackRequestUrls = [];
      const n = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "t4" }, { dataDir: d });
      await n.tick();
      await n.tick();
      assert.strictEqual(ackRequestUrls.length, 0, "must not poll when pending is empty");
      assert.strictEqual(n.getState().metrics.ackPolls, 0);
      assert.strictEqual(n.getState().metrics.diskWrites, 0, "must not write disk when unchanged");
      // Also empty topic must skip send/poll cleanly
      const nNoTopic = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "" }, { dataDir: d });
      await nNoTopic.send("No topic", "x", 5, true);
      await nNoTopic.tick();
      assert.strictEqual(ackRequestUrls.length, 0);
    });

    // 5. Acknowledging alert A leaves alert B pending
    await test("Independent per-alert ACK preserves alert B", async () => {
      const d = path.join(tmpDir, "case5");
      let clock = 1700000500000;
      const n = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "t5" }, { dataDir: d, now: () => clock });
      const idA = await n.send("Alert A", "msg A", 5, true);
      const idB = await n.send("Alert B", "msg B", 5, true);
      assert.strictEqual(n.waiting(), 2);
      n.seen(idA);
      const rem = n.pendingList();
      assert.strictEqual(rem.length, 1);
      assert.strictEqual(rem[0].id, idB, "Alert B must stay pending");
      assert.strictEqual(rem[0].title, "Alert B");
    });

    // 6. Pending & ACK checkpoint state survive isolated restart (including missing directory creation)
    await test("State & checkpoint persist across restart + safe mkdir", async () => {
      const nested = path.join(tmpDir, "case6", "deep", "nested");
      let clock = 1700000600000;
      const n1 = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "t6" }, { dataDir: nested, now: () => clock });
      const idA = await n1.send("Persist A", "msg", 5, true);
      const idB = await n1.send("Persist B", "msg", 5, true);
      ackMessages = [{ id: "m-p1", event: "message", time: 1700000625, message: idA }];
      await n1.tick();
      const raw = JSON.parse(fs.readFileSync(path.join(nested, "pending.json"), "utf8"));
      assert(raw.version >= 2, "pending.json version must be >= 2");
      assert.strictEqual(raw.ack_since, 1700000625);
      assert(raw.seen_ack_ids.includes("msg:m-p1"));
      assert.strictEqual(raw.pending.length, 1);
      assert.strictEqual(raw.pending[0].id, idB);

      const n2 = makeNotifier({ ntfy_server: baseUrl, ntfy_topic: "t6" }, { dataDir: nested, now: () => clock + 10000 });
      assert.strictEqual(n2.getState().ackSince, 1700000625);
      assert.strictEqual(n2.waiting(), 1);
      assert.strictEqual(n2.pendingList()[0].id, idB);
    });

    console.log(`\nALL ${passed}/6 MILESTONE 1.1 REGRESSION TESTS PASSED.`);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((e) => {
  console.error("TEST FAILED:", e);
  process.exit(1);
});
