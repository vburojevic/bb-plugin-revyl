import { describe, expect, it } from "vitest";

import { shouldRefetchRun } from "../src/shared";

const TASK_A = "11111111-1111-4111-8111-111111111111";
const TASK_B = "22222222-2222-4222-8222-222222222222";

describe("shouldRefetchRun", () => {
  it("ignores publishes for other threads", () => {
    expect(shouldRefetchRun({ scope: "thr_other" }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
    expect(shouldRefetchRun({ scope: "thr_other", taskIds: [TASK_B] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
  });

  it("ignores device-only and unrelated-task publishes on the same thread", () => {
    expect(shouldRefetchRun({ scope: "thr_me", taskIds: [] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
    expect(shouldRefetchRun({ scope: "thr_me", taskIds: [TASK_B] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
    expect(shouldRefetchRun({ scope: "thr_me", runId: TASK_B }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
  });

  it("refetches when the run's taskId or scope matches", () => {
    expect(shouldRefetchRun({ scope: "thr_me", taskIds: [TASK_A.toUpperCase()] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    expect(shouldRefetchRun({ scope: "thr_me", runId: TASK_A }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    expect(shouldRefetchRun({ scope: "thr_me" }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
  });

  it("handles pinned and page scopes accurately", () => {
    expect(shouldRefetchRun({ scope: "_pinned", taskIds: [TASK_A] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(true);
    expect(shouldRefetchRun({ scope: "_pinned", taskIds: [TASK_B] }, { taskId: TASK_A, threadId: "thr_me" })).toBe(false);
    expect(shouldRefetchRun({ scope: "_page", taskIds: [TASK_A] }, { taskId: TASK_A, threadId: null })).toBe(true);
    expect(shouldRefetchRun({ scope: "_page" }, { taskId: TASK_A, threadId: null })).toBe(true);
    expect(shouldRefetchRun({ scope: "thr_other" }, { taskId: TASK_A, threadId: null })).toBe(false);
    expect(shouldRefetchRun({ scope: "thr_other", taskIds: [TASK_A] }, { taskId: TASK_A, threadId: null })).toBe(true);
  });
});
