import { describe, expect, it } from "vitest";

import { shouldRefetchRun } from "../src/shared";

const TASK_A = "11111111-1111-4111-8111-111111111111";
const TASK_B = "22222222-2222-4222-8222-222222222222";

describe("shouldRefetchRun", () => {
  it("ignores publishes for other threads when taskIds is absent or does not match", () => {
    expect(shouldRefetchRun({ scope: "thr_other" }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
    expect(shouldRefetchRun({ scope: "thr_other", taskIds: [TASK_B] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
  });

  it("ignores device-only and unrelated-task publishes on the same thread", () => {
    expect(shouldRefetchRun({ scope: "thr_me", taskIds: [] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
    expect(shouldRefetchRun({ scope: "thr_me", taskIds: [TASK_B] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
  });

  it("refetches immediately when taskIds includes this run regardless of scope", () => {
    expect(shouldRefetchRun({ scope: "thr_me", taskIds: [TASK_A.toUpperCase()] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    // A run started from the Revyl page or another thread referenced inside thr_me still updates.
    expect(shouldRefetchRun({ scope: "_page", taskIds: [TASK_A] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    expect(shouldRefetchRun({ scope: "thr_other", taskIds: [TASK_A] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    expect(shouldRefetchRun({ scope: "_pinned", taskIds: [TASK_A] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    expect(shouldRefetchRun({ scope: "_page", taskIds: [TASK_A] }, { taskId: TASK_A, threadId: null })).toBe(true);
    expect(shouldRefetchRun({ scope: "thr_other", taskIds: [TASK_A] }, { taskId: TASK_A, threadId: null })).toBe(true);
  });

  it("falls back to scope matching when taskIds is absent", () => {
    expect(shouldRefetchRun({ scope: "thr_me" }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    expect(shouldRefetchRun({ scope: "_pinned" }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    expect(shouldRefetchRun({ scope: "_page" }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
    expect(shouldRefetchRun({ scope: "_page" }, { taskId: TASK_A, threadId: null })).toBe(true);
    expect(shouldRefetchRun({ scope: "_pinned" }, { taskId: TASK_A, threadId: null })).toBe(true);
    expect(shouldRefetchRun({ scope: "thr_other" }, { taskId: TASK_A, threadId: null })).toBe(false);
    expect(shouldRefetchRun({}, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
  });
});
