/**
 * Plain values the app and server both use. Imports nothing, so the app
 * bundle never pulls in the SDK runtime, zod or server code.
 */

export const REALTIME_RUNS = "runs";
export const REALTIME_THREAD_STATE = "thread-state";
export const STILL_ROUTE = "/still";

const ACTIVE = new Set<string>(["starting", "queued", "running"]);

/** A run (or workflow test) that has not finished yet. */
export const isActive = (status: string): boolean => ACTIVE.has(status);

/**
 * Whether a `REALTIME_RUNS` event can affect a single tracked run (`useRun`).
 * Filters by `taskIds` / `runId` when present, and by `scope` against the
 * thread or pinned/page scope so unrelated threads and device-only publishes
 * never trigger refetches.
 */
export function shouldRefetchRun(
  payload: unknown,
  target: { taskId: string; threadId: string | null; runThreadId?: string | null },
): boolean {
  const event = payload as { scope?: unknown; taskIds?: unknown; runId?: unknown } | null;
  const scope = typeof event?.scope === "string" ? event.scope : undefined;
  const expectedScope = target.runThreadId ?? target.threadId;
  const normalizedTaskId = target.taskId.toLowerCase();

  if (Array.isArray(event?.taskIds)) {
    if (!event.taskIds.some((id) => typeof id === "string" && id.toLowerCase() === normalizedTaskId)) {
      return false;
    }
  } else if (typeof event?.runId === "string") {
    if (event.runId.toLowerCase() !== normalizedTaskId) return false;
  }

  if (scope !== undefined) {
    if (expectedScope !== null) {
      return scope === expectedScope || scope === "_pinned";
    }
    if (Array.isArray(event?.taskIds) || typeof event?.runId === "string") return true;
    return scope === "_page" || scope === "_pinned";
  }

  return true;
}

/** How a device session ended, as a phrase: "stopped by the agent". */
export function endedLabel(by: string | null | undefined): string {
  switch (by) {
    case "agent":
      return "stopped by the agent";
    case "person":
      return "stopped from bb";
    case "timeout":
      return "stopped after sitting idle";
    case "archived":
      return "stopped when the thread was archived";
    case "revyl":
      return "ended on Revyl";
    default:
      return "ended";
  }
}
