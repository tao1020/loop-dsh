import { constants } from "node:fs";
import { mkdir, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { defaultPluginStateDir } from "./config.js";
import type { LoopModelTiming } from "./loop-model-fetch.js";

// Keep transport diagnostics outside the daemon, conversation and memory stores.
export function createTimingLog(root = defaultPluginStateDir(), limit = 1024 * 1024) {
  const dir = join(root, "logs");
  const file = join(dir, "model-timing.jsonl");
  const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  let tail = Promise.resolve();
  let pending = 0;
  let warned = false;

  async function append(line: string) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const handle = await open(file, flags, 0o600);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      if (stat.size + Buffer.byteLength(line) <= limit) {
        await handle.writeFile(line);
        return;
      }
    } finally {
      await handle.close();
    }
    await rename(file, `${file}.1`);
    const next = await open(file, flags, 0o600);
    try { await next.writeFile(line); } finally { await next.close(); }
  }

  return (sample: LoopModelTiming) => {
    if (pending >= 128) return tail;
    // Explicit allowlist: never spread a transport object into the persisted record.
    const { requestBytes, toolCount, status, headersMs, firstChunkMs, maxGapMs, totalMs, outcome, stage } = sample;
    const line = JSON.stringify({ endedAt: new Date().toISOString(), requestBytes, toolCount,
      status, headersMs, firstChunkMs, maxGapMs, totalMs, outcome, stage }) + "\n";
    pending++;
    tail = tail.then(() => append(line)).catch(() => {
      if (!warned) console.warn("[loop-dsh] Local model timing log unavailable");
      warned = true;
    }).finally(() => { pending--; });
    return tail;
  };
}
