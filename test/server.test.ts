import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import plugin from "../server";
import { REALTIME_RUNS, REALTIME_THREAD_STATE, STILL_ROUTE } from "../src/shared";

const SESSION_ID = "66666666-6666-4666-8666-666666666666";
const RUN_ID = "77777777-7777-4777-8777-777777777777";
const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const tempDirs: string[] = [];
const hosts: Array<{ dispose(): Promise<void> }> = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bb-revyl-server-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function loadPlugin(options: {
  eventsList?: (args: { threadId: string; signal?: AbortSignal }) => Promise<unknown[]>;
  threadsList?: () => Promise<unknown[]>;
  archived?: readonly string[];
  status?: string;
  onGet?: (threadId: string) => void;
} = {}) {
  const dataDir = makeTempDir();
  const host = createFakePluginHost({
    pluginId: "revyl",
    dataDir,
    settings: { apiKey: "revyl-secret-key-1234567890", cliPath: "/nonexistent/revyl" },
    sdk: {
      threads: {
        list: (async () => (options.threadsList ? options.threadsList() : [])) as never,
        get: (async ({ threadId }: { threadId: string }) => {
          options.onGet?.(threadId);
          return makeThreadResponse({
            id: threadId,
            archivedAt: options.archived?.includes(threadId) ? 1 : null,
            ...(options.status === undefined ? {} : { status: options.status }),
          } as never);
        }) as never,
        events: {
          list: (async (args: { threadId: string; signal?: AbortSignal }) => (options.eventsList ? options.eventsList(args) : [])) as never,
        },
      },
    },
  });
  hosts.push(host.harness);
  await plugin(host.bb);
  return host;
}

describe("server gating, cancellation, and still serving", () => {
  it("gates experimental_thread.events and thread state publishes to Revyl threads only", async () => {
    const eventCalls: string[] = [];
    const { harness } = await loadPlugin({
      eventsList: async ({ threadId }) => {
        eventCalls.push(threadId);
        return [];
      },
    });

    const plain = makeThreadResponse({ id: "thr_plain" });
    await harness.emitThreadEvent("thread.active", { thread: plain });
    await harness.emitThreadEvent("experimental_thread.events", { thread: plain, sequence: 10 });
    await harness.emitThreadEvent("thread.idle", { thread: plain, lastAssistantText: null });
    await harness.emitThreadEvent("thread.failed", { thread: plain, error: "boom" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(eventCalls).toEqual([]);
    expect(harness.realtimeSignals.filter((s) => s.channel === REALTIME_THREAD_STATE)).toEqual([]);

    // Turn Test on Revyl on for thr_revyl; now events and thread-state publishes flow for it only.
    await harness.callRpc("set_thread_mode", { threadId: "thr_revyl", on: true });
    const revyl = makeThreadResponse({ id: "thr_revyl" });
    await harness.emitThreadEvent("thread.active", { thread: revyl });
    await harness.emitThreadEvent("experimental_thread.events", { thread: revyl, sequence: 12 });
    await harness.emitThreadEvent("thread.idle", { thread: revyl, lastAssistantText: null });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(eventCalls.every((id) => id === "thr_revyl")).toBe(true);
    expect(eventCalls.length).toBeGreaterThan(0);
    expect(harness.realtimeSignals.filter((s) => s.channel === REALTIME_THREAD_STATE)).toEqual([
      { channel: REALTIME_THREAD_STATE, payload: { threadId: "thr_revyl", busy: true } },
      { channel: REALTIME_THREAD_STATE, payload: { threadId: "thr_revyl", busy: false } },
    ]);

    // Plain threads remain completely ignored.
    const callsBefore = eventCalls.length;
    await harness.emitThreadEvent("experimental_thread.events", { thread: plain, sequence: 11 });
    await harness.emitThreadEvent("thread.active", { thread: plain });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(eventCalls.length).toBe(callsBefore);
    expect(harness.realtimeSignals.filter((s) => s.channel === REALTIME_THREAD_STATE)).toHaveLength(2);
  });

  it("keeps tracking a thread with an active device session even when Test on Revyl is off", async () => {
    const eventCalls: string[] = [];
    const { bb, harness } = await loadPlugin({
      eventsList: async ({ threadId }) => {
        eventCalls.push(threadId);
        return [];
      },
    });
    // Pre-seed a live session in KV and reload so store.prime() hydrates it.
    await bb.storage.kv.set("live-session-scopes", ["thr_dev"]);
    await bb.storage.kv.set("sessions:thr_dev", [
      {
        sessionId: SESSION_ID,
        threadId: "thr_dev",
        platform: "ios",
        appName: "Tasklet",
        screenWidth: 440,
        screenHeight: 956,
        startedAt: Date.now(),
        stoppedAt: null,
        origin: "bb",
        idleTimeoutSeconds: 600,
      },
    ]);
    const reloaded = await harness.reload(plugin);
    hosts.push(reloaded.harness);

    const devThread = makeThreadResponse({ id: "thr_dev" });
    await reloaded.harness.emitThreadEvent("thread.active", { thread: devThread });
    await reloaded.harness.emitThreadEvent("experimental_thread.events", { thread: devThread, sequence: 3 });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(eventCalls.includes("thr_dev")).toBe(true);
    expect(reloaded.harness.realtimeSignals.filter((s) => s.channel === REALTIME_THREAD_STATE)).toEqual([
      { channel: REALTIME_THREAD_STATE, payload: { threadId: "thr_dev", busy: true } },
    ]);
  });

  it("skips catchUp SDK calls when no Revyl threads exist and only catches up Revyl threads", async () => {
    let threadsListCalls = 0;
    const eventsCalls: string[] = [];
    const { harness } = await loadPlugin({
      threadsList: async () => {
        threadsListCalls++;
        return [
          makeThreadResponse({ id: "thr_plain", status: "active", updatedAt: Date.now() }),
          makeThreadResponse({ id: "thr_revyl", status: "active", updatedAt: Date.now() }),
        ];
      },
      eventsList: async ({ threadId }) => {
        eventsCalls.push(threadId);
        return [{ seq: 5, type: "item/completed", createdAt: Date.now(), data: {} }];
      },
    });

    const firstRun = harness.runService("run-poller");
    await new Promise((resolve) => setTimeout(resolve, 25));
    firstRun.controller.abort();
    await firstRun.done;
    expect(threadsListCalls).toBe(0);
    expect(eventsCalls).toEqual([]);

    await harness.callRpc("set_thread_mode", { threadId: "thr_revyl", on: true });
    const secondRun = harness.runService("run-poller");
    await new Promise((resolve) => setTimeout(resolve, 25));
    secondRun.controller.abort();
    await secondRun.done;
    expect(threadsListCalls).toBe(1);
    expect(eventsCalls.length).toBeGreaterThan(0);
    expect(eventsCalls.every((id) => id === "thr_revyl")).toBe(true);
  });

  it("aborts in-flight ingests on thread.deleted without warn spam", async () => {
    let observedSignal: AbortSignal | undefined;
    let rejectEvents!: (error: Error) => void;
    const { harness } = await loadPlugin({
      eventsList: async ({ signal }) => {
        observedSignal = signal;
        return new Promise<unknown[]>((_resolve, reject) => {
          rejectEvents = reject;
        });
      },
    });

    await harness.callRpc("set_thread_mode", { threadId: "thr_del", on: true });
    const delThread = makeThreadResponse({ id: "thr_del" });
    await harness.emitThreadEvent("experimental_thread.events", { thread: delThread, sequence: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observedSignal?.aborted).toBe(false);

    await harness.emitThreadEvent("thread.deleted", { thread: delThread });
    expect(observedSignal?.aborted).toBe(true);
    rejectEvents(new Error("HTTP 404: Thread not found"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.logEntries.filter((entry) => entry.level === "warn")).toEqual([]);
  });

  it("stores device stills on disk, returns a lightweight URL via RPC, serves immutable HTTP responses, and cleans up on delete", async () => {
    const { harness } = await loadPlugin();
    await harness.callRpc("set_thread_mode", { threadId: "thr_shot", on: true });
    const envEntries = await harness.resolveProviderEnv("claude-code", {
      threadId: "thr_shot",
      projectId: "proj_1",
      environmentId: null,
      hostId: "host_1",
      providerId: "claude-code",
    } as never);
    const token = envEntries.find((entry) => entry.name === "REVYL_API_KEY")?.value as string;
    expect(token).toMatch(/^bbrvl\.thr_shot\./);

    // Intercept upstream fetch calls made by the Revyl proxy.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/execution/start_device")) {
        return new Response(JSON.stringify({ session_id: SESSION_ID, workflow_run_id: RUN_ID, platform: "ios" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes(`/api/v1/execution/device-proxy/${RUN_ID}/screenshot`)) {
        return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response(JSON.stringify({ app_name: "Tasklet", build_version: "1.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const startRes = await harness.fetchHttp("POST", "/revyl?p=/api/v1/execution/start_device", {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ platform: "ios" }),
    });
    expect(startRes.status).toBe(200);

    const shotRes = await harness.fetchHttp("GET", `/revyl?p=/api/v1/execution/device-proxy/${RUN_ID}/screenshot`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(shotRes.status).toBe(200);

    // Device actions publish REALTIME_RUNS with empty taskIds so unrelated run directives don't refetch.
    const runSignals = harness.realtimeSignals.filter((s) => s.channel === REALTIME_RUNS);
    expect(runSignals.at(-1)?.payload).toEqual({ scope: "thr_shot", taskIds: [] });

    // RPC returns an HTTP URL, never a multi-MB base64 data URL.
    const meta = (await harness.callRpc("device_still", {
      threadId: "thr_shot",
      sessionId: SESSION_ID,
      n: null,
      pin: true,
    })) as { n: number; takenAt: number; url: string; dataUrl: string };
    expect(meta.n).toBe(1);
    expect(meta.url).toBe(`/api/v1/plugins/revyl/http${STILL_ROUTE}?thread=thr_shot&session=${SESSION_ID}&n=1`);
    expect(meta.dataUrl).toBe(meta.url);
    expect(meta.url.startsWith("data:")).toBe(false);

    // HTTP route serves the image bytes with immutable cache headers.
    const httpRes = await harness.fetchHttp("GET", `${STILL_ROUTE}?thread=thr_shot&session=${SESSION_ID}&n=1`);
    expect(httpRes.status).toBe(200);
    expect(httpRes.headers.get("content-type")).toBe("image/png");
    expect(httpRes.headers.get("cache-control")).toContain("immutable");
    expect(httpRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await httpRes.arrayBuffer())).toEqual(PNG_BYTES);

    // Wrong thread gets 404; invalid query gets 400.
    expect((await harness.fetchHttp("GET", `${STILL_ROUTE}?thread=thr_other&session=${SESSION_ID}&n=1`)).status).toBe(404);
    expect((await harness.fetchHttp("GET", `${STILL_ROUTE}?thread=thr_shot&session=not-a-uuid&n=1`)).status).toBe(400);

    // Deleting the thread cleans up its stills.
    await harness.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: "thr_shot" }) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await harness.fetchHttp("GET", `${STILL_ROUTE}?thread=thr_shot&session=${SESSION_ID}&n=1`)).status).toBe(404);
  });
});

describe("thread event listeners", () => {
  const listeners = (harness: { registrations: { threadEventHandlers: Record<string, number> } }) => ({
    events: harness.registrations.threadEventHandlers["experimental_thread.events"],
    active: harness.registrations.threadEventHandlers["thread.active"],
    idle: harness.registrations.threadEventHandlers["thread.idle"],
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("adds no thread event listeners until a thread turns Test on Revyl on, then adds them once", async () => {
    const { harness } = await loadPlugin();
    await settle();
    expect(listeners(harness)).toEqual({ events: 0, active: 0, idle: 0 });

    await harness.callRpc("set_thread_mode", { threadId: "thr_a", on: true });
    expect(listeners(harness)).toEqual({ events: 1, active: 1, idle: 1 });
    await harness.callRpc("set_thread_mode", { threadId: "thr_b", on: true });
    await harness.callRpc("set_thread_mode", { threadId: "thr_a", on: false });
    expect(listeners(harness)).toEqual({ events: 1, active: 1, idle: 1 });
  });

  it("does not listen for threads that are archived with Test on Revyl on, and listens again when one is unarchived", async () => {
    const first = await loadPlugin({ archived: ["thr_old"] });
    await first.harness.callRpc("set_thread_mode", { threadId: "thr_old", on: true });
    const { harness } = await first.harness.reload(plugin);
    hosts.push(harness);
    await settle();
    expect(listeners(harness).events).toBe(0);

    await harness.emitThreadEvent("thread.unarchived", { thread: makeThreadResponse({ id: "thr_old" }) });
    await settle();
    expect(listeners(harness).events).toBe(1);
  });

  it("listens for a thread unarchived while the load-time lookup still runs", async () => {
    const dataDir = makeTempDir();
    let archived = true;
    let slow = false;
    let release: () => void = () => undefined;
    const sdk = {
      threads: {
        list: (async () => []) as never,
        get: (async ({ threadId }: { threadId: string }) => {
          const answer = archived;
          if (slow) await new Promise<void>((resolve) => (release = resolve));
          return makeThreadResponse({ id: threadId, archivedAt: answer ? 1 : null } as never);
        }) as never,
        events: { list: (async () => []) as never },
      },
    };
    const first = createFakePluginHost({ pluginId: "revyl", dataDir, settings: { apiKey: "revyl-secret-key-1234567890", cliPath: "/nonexistent/revyl" }, sdk });
    hosts.push(first.harness);
    await plugin(first.bb);
    await first.harness.callRpc("set_thread_mode", { threadId: "thr_a", on: true });
    slow = true;
    const { harness } = await first.harness.reload(plugin);
    hosts.push(harness);
    await settle();
    archived = false;
    await harness.emitThreadEvent("thread.unarchived", { thread: makeThreadResponse({ id: "thr_a" }) });
    release();
    await settle();
    expect(listeners(harness).events).toBe(1);
  });

  it("listens while a thread has a device live even with Test on Revyl off", async () => {
    const first = await loadPlugin();
    await first.bb.storage.kv.set("live-session-scopes", ["thr_dev"]);
    const { harness } = await first.harness.reload(plugin);
    hosts.push(harness);
    await settle();
    expect(listeners(harness).events).toBe(1);
  });

  it("does not listen for runs started from the Revyl page, which belong to no thread", async () => {
    const first = await loadPlugin();
    await first.bb.storage.kv.set("active-scopes", ["_page", "_pinned"]);
    const { harness } = await first.harness.reload(plugin);
    hosts.push(harness);
    await settle();
    expect(listeners(harness).events).toBe(0);
  });
});

describe("thread_runs", () => {
  it("asks bb whether the agent is busy only for a thread with a live device", async () => {
    const asked: string[] = [];
    const { bb, harness } = await loadPlugin({ status: "active", onGet: (threadId) => asked.push(threadId) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    asked.length = 0;

    expect(await harness.callRpc("thread_runs", { threadId: "thr_plain" })).toMatchObject({ runs: [], sessions: [], agentBusy: false });
    expect(asked).toEqual([]);

    await bb.storage.kv.set("sessions:thr_dev", [
      { sessionId: SESSION_ID, threadId: "thr_dev", platform: "ios", appName: null, screenWidth: null, screenHeight: null, startedAt: 1, stoppedAt: null, origin: "agent", idleTimeoutSeconds: null },
    ]);
    expect(await harness.callRpc("thread_runs", { threadId: "thr_dev" })).toMatchObject({ agentBusy: true });
    expect(asked).toEqual(["thr_dev"]);
  });
});

describe("status", () => {
  it("shares one check among callers that ask at once, and asks the CLI both questions together", async () => {
    const dir = makeTempDir();
    const log = join(dir, "spawns.log");
    const fake = join(dir, "revyl");
    writeFileSync(
      fake,
      `#!/bin/sh\necho "$1" >> "${log}"\nsleep 0.2\ncase "$1" in\n  version) echo '{"version":"1.2.3"}' ;;\n  auth) echo '{"org_name":"Acme","email":"a@example.com"}' ;;\nesac\n`,
    );
    chmodSync(fake, 0o755);
    writeFileSync(log, "");
    const host = createFakePluginHost({
      pluginId: "revyl",
      dataDir: dir,
      settings: { apiKey: "revyl-secret-key-1234567890", cliPath: fake },
    });
    hosts.push(host.harness);
    await plugin(host.bb);

    const results = await Promise.all([1, 2, 3].map(() => host.harness.callRpc("status", {})));
    for (const result of results) expect(result).toMatchObject({ state: "ready", version: "1.2.3", orgName: "Acme" });
    expect(readFileSync(log, "utf8").trim().split("\n").sort()).toEqual(["auth", "version"]);

    // Cached now; a refresh runs a new check.
    await host.harness.callRpc("status", {});
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
    await host.harness.callRpc("status", { refresh: true });
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(4);
  });
});

