/**
 * Cold `status` checks as one page load makes them: four at once. A fake
 * revyl answers each call after 300 ms and logs every spawn. BENCH_ROOT picks
 * the tree; BENCH_OUT appends one JSON line.
 */
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";

const ROOT = resolve(process.env.BENCH_ROOT ?? join(__dirname, ".."));

it("cold status, four callers", async () => {
  const { default: plugin } = await import(join(ROOT, "server.ts"));
  const dir = mkdtempSync(join(tmpdir(), "bb-revyl-status-"));
  const log = join(dir, "spawns.log");
  const fake = join(dir, "revyl");
  writeFileSync(
    fake,
    `#!/bin/sh\necho "$1 $2" >> "${log}"\nsleep 0.3\ncase "$1" in\n  version) echo '{"version":"9.9.9"}' ;;\n  auth) echo '{"org_name":"Bench","email":"bench@example.com"}' ;;\n  *) echo '{}' ;;\nesac\n`,
  );
  chmodSync(fake, 0o755);
  writeFileSync(log, "");
  const host = createFakePluginHost({
    pluginId: "revyl",
    dataDir: dir,
    settings: { apiKey: "revyl-secret-key-1234567890", cliPath: fake },
  });
  await plugin(host.bb);
  const started = performance.now();
  const results = await Promise.all([0, 1, 2, 3].map(() => host.harness.callRpc("status", {})));
  const coldMs = performance.now() - started;
  const spawns = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).length;
  await host.harness.dispose();
  rmSync(dir, { recursive: true, force: true });
  const ready = results.every((result) => (result as { state: string }).state === "ready");
  const line = JSON.stringify({ root: ROOT, coldMs, spawns, ready });
  console.log(`BENCH ${line}`);
  if (process.env.BENCH_OUT) appendFileSync(process.env.BENCH_OUT, `${line}\n`);
  expect(ready).toBe(true);
});
