import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTimingLog } from "../src/model-timing-log.js";

const sample = { requestBytes: 123, toolCount: 2, status: null, headersMs: null,
  firstChunkMs: null, maxGapMs: 0, totalMs: 300001, outcome: "cancelled", stage: "headers",
  body: "DO_NOT_LOG", authorization: "DO_NOT_LOG" } as const;

test("timings are private, allowlisted, serialized and rotated", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "loop-timing-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = createTimingLog(dir, 320);
  await Promise.all([1, 2, 3].map(requestBytes => log({ ...sample, requestBytes })));
  const file = join(dir, "logs", "model-timing.jsonl");
  assert.equal((await readdir(join(dir, "logs"))).length, 2);
  for (const [path, expected] of [[file, 3], [file + ".1", 2]] as const) {
    const raw = await readFile(path, "utf8");
    assert.ok(!raw.includes("DO_NOT_LOG"));
    const record = JSON.parse(raw);
    assert.equal(record.requestBytes, expected);
    assert.equal(record.stage, "headers");
    assert.ok(Number.isFinite(Date.parse(record.endedAt)));
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
});

test("a blocked log path cannot reject model diagnostics", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "loop-blocked-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "logs"), "blocked");
  await assert.doesNotReject(createTimingLog(dir)(sample));
});
