import { object, type Message, type ObjectValue, type Task } from "./types.ts";

// Snapshots retain prior output. Use the same status-bound selection for offering and rendering a reply.
export function taskOutput(task: Task): { message?: Message; artifacts: ObjectValue[] } {
  const output = task.metadata?.["concourse.output"];
  if (!object(output) || typeof task.status.timestamp !== "string" || output.statusTimestamp !== task.status.timestamp || !Array.isArray(output.messageIds) || !Array.isArray(output.artifactIds)) return { artifacts: [] };
  const messageIds = output.messageIds, artifactIds = output.artifactIds;
  const message = task.status.message;
  return {
    message: message?.role === "ROLE_AGENT" && messageIds.includes(message.messageId) ? message : undefined,
    artifacts: (task.artifacts ?? []).filter(a => artifactIds.includes(a.artifactId)),
  };
}

// A closure with nothing attached reads as exactly that, not as an empty message.
const CLOSURES: Record<string, { none: string; unknown: string }> = {
  TASK_STATE_COMPLETED: { none: "Closed as completed, with no message or result.", unknown: "Closed as completed. This read can't tell whether a message or result was attached." },
  TASK_STATE_FAILED: { none: "Closed as failed, with no reason given.", unknown: "Closed as failed. This read can't tell whether a reason was given." },
  TASK_STATE_REJECTED: { none: "Declined, with no reason given.", unknown: "Declined. This read can't tell whether a reason was given." },
};
export interface Closure { attached: "none" | "unknown"; text: string }
// A terminal close that shows no output here. "none" only when the server's record for
// this status lists two explicitly empty ID lists; a malformed, stale or missing record,
// or one naming an item this snapshot lacks, is "unknown". Undefined when output shows.
export function stateOnlyClosure(task: Task): Closure | undefined {
  const words = CLOSURES[task.status.state];
  if (!words) return;
  const fresh = taskOutput(task);
  if (fresh.message || fresh.artifacts.length) return;
  const output = task.metadata?.["concourse.output"];
  const proven = object(output) && typeof task.status.timestamp === "string" && output.statusTimestamp === task.status.timestamp &&
    Array.isArray(output.messageIds) && !output.messageIds.length && Array.isArray(output.artifactIds) && !output.artifactIds.length;
  return proven ? { attached: "none", text: words.none } : { attached: "unknown", text: words.unknown };
}
