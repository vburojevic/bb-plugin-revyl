import { describe, expect, it } from "vitest";

import type { Session } from "../src/model";
import { Store, type Kv } from "../src/store";
import { newRun } from "../src/tracker";

interface Gate {
  promise: Promise<void>;
  release: () => void;
}

function gate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

class ControlledKv implements Kv {
  readonly data = new Map<string, unknown>();
  readonly getCounts = new Map<string, number>();
  private readonly getHooks = new Map<string, Array<() => Promise<void>>>();
  private readonly setHooks = new Map<string, Array<() => Promise<void>>>();

  hookGet(key: string, hook: () => Promise<void>) {
    const list = this.getHooks.get(key) ?? [];
    list.push(hook);
    this.getHooks.set(key, list);
  }

  hookSet(key: string, hook: () => Promise<void>) {
    const list = this.setHooks.get(key) ?? [];
    list.push(hook);
    this.setHooks.set(key, list);
  }

  async get<T>(key: string): Promise<T | undefined> {
    this.getCounts.set(key, (this.getCounts.get(key) ?? 0) + 1);
    const hook = this.getHooks.get(key)?.shift();
    if (hook !== undefined) await hook();
    const value = this.data.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }

  async set(key: string, value: unknown): Promise<void> {
    const hook = this.setHooks.get(key)?.shift();
    if (hook !== undefined) await hook();
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}

const makeSession = (threadId: string, stoppedAt: number | null = null): Session => ({
  sessionId: "66666666-6666-4666-8666-666666666666",
  threadId,
  platform: "ios",
  appName: "Tasklet",
  screenWidth: 440,
  screenHeight: 956,
  startedAt: 1000,
  stoppedAt,
  origin: "bb",
  idleTimeoutSeconds: 600,
});

describe("Store concurrency and scope caching", () => {
  it("does not skip markIn(..., false) when markIn(..., true) is still in flight", async () => {
    const kv = new ControlledKv();
    const store = new Store(kv);
    await store.prime();

    // Hold the KV set of live-session-scopes during markIn(..., true).
    const enteredSet = gate();
    const releaseSet = gate();
    kv.hookSet("live-session-scopes", async () => {
      enteredSet.release();
      await releaseSet.promise;
    });

    const addPromise = store.updateSessions("thr_race", () => [makeSession("thr_race", null)]);
    await enteredSet.promise;

    // Cache still says false while addPromise is mid-write; forgetThread must queue behind the lock, not short-circuit.
    const forgetPromise = store.forgetThread("thr_race");
    releaseSet.release();

    await Promise.all([addPromise, forgetPromise]);
    expect(store.hasLiveSession("thr_race")).toBe(false);
    expect(store.hasActiveWork("thr_race")).toBe(false);
    expect(await store.liveSessionScopes()).toEqual([]);
  });

  it("serializes activeScopes() and liveSessionScopes() with concurrent markIn writes so stale reads never clobber cache", async () => {
    const kv = new ControlledKv();
    const store = new Store(kv);
    await store.prime();

    // Hold the KV get inside activeScopes() while a concurrent updateRuns adds an active scope.
    const enteredRead = gate();
    const releaseRead = gate();
    kv.hookGet("active-scopes", async () => {
      enteredRead.release();
      await releaseRead.promise;
    });

    const readPromise = store.activeScopes();
    await enteredRead.promise;

    const writePromise = store.updateRuns("thr_new", () => [
      newRun({ kind: "test", taskId: "11111111-1111-4111-8111-111111111111", threadId: "thr_new", startedAt: 1000, origin: "bb" }),
    ]);

    // Release the initial read; writePromise runs strictly after it under the same key lock.
    releaseRead.release();
    const [initialScopes] = await Promise.all([readPromise, writePromise]);

    expect(initialScopes).toEqual([]);
    expect(store.hasActiveRun("thr_new")).toBe(true);
    expect(store.hasActiveWork("thr_new")).toBe(true);
    expect(await store.activeScopes()).toEqual(["thr_new"]);
  });

  it("skips redundant KV reads in markIn when idle and cache already matches", async () => {
    const kv = new ControlledKv();
    const store = new Store(kv);
    await store.prime();

    const activeReadsBefore = kv.getCounts.get("active-scopes") ?? 0;
    const liveReadsBefore = kv.getCounts.get("live-session-scopes") ?? 0;
    await store.forgetThread("thr_never_active");
    expect(kv.getCounts.get("active-scopes")).toBe(activeReadsBefore);
    expect(kv.getCounts.get("live-session-scopes")).toBe(liveReadsBefore);
  });
});
