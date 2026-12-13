/**
 * Replays a busy bb day against one tree's server.ts in the SDK's fake host
 * and prints one JSON line of what bb would pay for it. BENCH_ROOT picks the
 * tree (defaults to this checkout), so the same harness measures base and
 * change. BENCH_OUT appends the line to a file.
 */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";

const ROOT = resolve(process.env.BENCH_ROOT ?? join(__dirname, ".."));
const EVENTS = 5_000;
const THREADS = 20;
const EVENTS_PER_TURN = 25;
const TICKS = 2_000;
const ARCHIVED_ON = ["thr_arch1", "thr_arch2"];

it("busy day", async () => {
  const { default: plugin } = await import(join(ROOT, "server.ts"));
  const { Store } = await import(join(ROOT, "src/store.ts"));
  const { Tracker } = await import(join(ROOT, "src/tracker.ts"));
  const dataDir = mkdtempSync(join(tmpdir(), "bb-revyl-bench-"));
  let sdkCalls = 0;
  const host = createFakePluginHost({
    pluginId: "revyl",
    dataDir,
    settings: { apiKey: "revyl-secret-key-1234567890", cliPath: "/nonexistent/revyl" },
    sdk: {
      threads: {
        list: (async () => {
          sdkCalls++;
          return ARCHIVED_ON.map((id) => makeThreadResponse({ id, status: "idle", archivedAt: Date.now() - 86_400_000 }));
        }) as never,
        get: (async ({ threadId }: { threadId: string }) => {
          sdkCalls++;
          return makeThreadResponse({ id: threadId, archivedAt: ARCHIVED_ON.includes(threadId) ? Date.now() - 86_400_000 : null });
        }) as never,
        events: {
          list: (async () => {
            sdkCalls++;
            return [];
          }) as never,
        },
      },
    },
  });
  await plugin(host.bb);
  // Two threads switched on long ago and archived since: the live MacBook's state.
  for (const threadId of ARCHIVED_ON) await host.harness.callRpc("set_thread_mode", { threadId, on: true });
  const loaded = await host.harness.reload(plugin);
  const harness = loaded.harness;
  const service = harness.runService("run-poller");
  await new Promise((done) => setTimeout(done, 100));
  sdkCalls = 0;

  const plain = Array.from({ length: THREADS }, (_, index) => makeThreadResponse({ id: `thr_plain${index}` }));
  let invocations = 0;
  const emit = async (event: string, payload: unknown) => {
    invocations += (harness.registrations.threadEventHandlers as Record<string, number>)[event] ?? 0;
    await harness.emitThreadEvent(event as never, payload as never);
  };
  const started = performance.now();
  for (let index = 0; index < EVENTS; index++) {
    const thread = plain[index % THREADS]!;
    if (index % EVENTS_PER_TURN === 0) {
      await emit("thread.active", { thread });
      invocations += 2;
      harness.registrations.instructionProvider?.({ threadId: thread.id } as never);
      await harness.resolveProviderEnv("claude-code", { threadId: thread.id } as never);
    }
    await emit("experimental_thread.events", { thread, sequence: index });
    if (index % EVENTS_PER_TURN === EVENTS_PER_TURN - 1) await emit("thread.idle", { thread, lastAssistantText: null });
  }
  const workloadMs = performance.now() - started;
  await new Promise((done) => setTimeout(done, 50));
  const workSdkCalls = sdkCalls;
  // Composers opening threads without devices: each asks for the thread's runs.
  sdkCalls = 0;
  for (let index = 0; index < 200; index++) await harness.callRpc("thread_runs", { threadId: plain[index % THREADS]!.id });
  const threadRunsSdkCalls = sdkCalls;
  service.controller.abort();
  await service.done.catch(() => undefined);
  await harness.dispose();

  // The poller's idle tick: nothing active anywhere.
  let kvGets = 0;
  const backing = new Map<string, unknown>();
  const kv = {
    get: async <T>(key: string) => {
      kvGets++;
      return (backing.get(key) as T | undefined) ?? null;
    },
    set: async (key: string, value: unknown) => void backing.set(key, value),
    delete: async (key: string) => void backing.delete(key),
  };
  const store = new Store(kv);
  await store.prime();
  const tracker = new Tracker(store, {} as never, {
    deviceCwd: tmpdir(),
    now: () => Date.now(),
    log: () => undefined,
    publish: () => undefined,
  } as never);
  kvGets = 0;
  const tickStart = performance.now();
  for (let index = 0; index < TICKS; index++) await tracker.tick();
  const tickUs = ((performance.now() - tickStart) / TICKS) * 1000;
  const kvGetsPerTick = kvGets / TICKS;

  // The mode check bb's per-turn and per-event paths make.
  const { default: Database } = await import("better-sqlite3");
  const { MODE_MIGRATIONS, createModeStore } = await import(join(ROOT, "src/mode.ts"));
  const db = new Database(":memory:");
  for (const sql of MODE_MIGRATIONS) db.exec(sql);
  const modes = createModeStore(db);
  for (const threadId of ARCHIVED_ON) modes.set(threadId, true);
  const CHECKS = 50_000;
  const checkStart = performance.now();
  let on = 0;
  for (let index = 0; index < CHECKS; index++) on += Number(modes.isOn(`thr_plain${index % THREADS}`));
  const isOnNs = ((performance.now() - checkStart) / CHECKS) * 1e6;
  db.close();

  rmSync(dataDir, { recursive: true, force: true });
  const line = JSON.stringify({ root: ROOT, invocations, workloadMs, sdkCalls: workSdkCalls, threadRunsSdkCalls, kvGetsPerTick, tickUs, isOnNs, on });
  console.log(`BENCH ${line}`);
  if (process.env.BENCH_OUT) appendFileSync(process.env.BENCH_OUT, `${line}\n`);
  expect(invocations).toBeGreaterThan(0);
});
