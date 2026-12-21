import { SafeError } from "./http.ts";
import { stateOnlyClosure, type Closure } from "./output.ts";
import { object, type Message, type Task } from "./types.ts";

// Hosted runtimes replace a tool result over 48 KiB with a size note that reads
// like an empty answer. A page this size fails instead, with room to spare.
export const PAGE_MAX_BYTES = 40 * 1024;
export const DEFAULT_LAST = 20, MAX_LAST = 100;

// from, to and at are what Concourse recorded (concourse.sender, .receiver and
// .sentAt), or null. The task's status time is never an older message's time.
export interface PageMessage { messageId: string; from: string | null; to: string | null; at: string | null }
// Added beside the Task, never in place of it: scripts reading id, status,
// history, artifacts or metadata keep working.
export interface Page {
  // Who sent each message in history, to whom and when; same order as history (oldest first).
  messages: PageMessage[];
  // The current status message's sender, when it is not already in history.
  statusMessage?: PageMessage;
  // older: pass as before for the older page; newest: pass as since later for newer replies.
  older: string | null; newest: string | null; returned: number; total: number | null;
  // Set for a history-only read: artifacts and the status message were left out.
  historyOnly?: true; statusMessageId?: string; artifactCount?: number;
  // A terminal close that shows no output here; attached "none" only when the server proves it.
  closure?: Closure;
}
export type TaskPage = Task & { page: Page };

const text = (v: unknown) => typeof v === "string" && v ? v : null;
const handle = (v: unknown) => object(v) ? text(v.handle) : null;
const who = (m: Message): PageMessage => ({ messageId: m.messageId, from: handle(m.metadata?.["concourse.sender"]),
  to: handle(m.metadata?.["concourse.receiver"]), at: text(m.metadata?.["concourse.sentAt"]) });

// One bounded page of a Task, as concourse_v3_get shows it.
export function taskPage(task: Task): TaskPage {
  const history = task.metadata?.["concourse.history"];
  const meta = object(history) ? history : {};
  const messages = (task.history ?? []).map(who);
  const status = task.status.message && !messages.some(m => m.messageId === task.status.message!.messageId) ? who(task.status.message) : undefined;
  const closure = meta.historyOnly === true ? undefined : stateOnlyClosure(task);
  const page: Page = {
    messages, ...(status ? { statusMessage: status } : {}),
    older: meta.truncated === true ? text(meta.before) : null, newest: text(meta.newest) ?? messages.at(-1)?.messageId ?? null,
    returned: messages.length, total: typeof meta.total === "number" ? meta.total : null,
    ...(meta.historyOnly === true ? { historyOnly: true as const, ...(text(meta.statusMessageId) ? { statusMessageId: text(meta.statusMessageId)! } : {}),
      ...(typeof meta.artifactCount === "number" ? { artifactCount: meta.artifactCount } : {}) } : {}),
    ...(closure ? { closure } : {}),
  };
  const result: TaskPage = { ...task, page };
  const bytes = Buffer.byteLength(JSON.stringify(result));
  if (bytes > PAGE_MAX_BYTES) {
    const hint = meta.historyOnly === true ? "ask again with a smaller last" : "ask again with a smaller last, or with history_only to leave out artifacts and the repeated status message";
    throw new SafeError("OVER_LIMIT", false, undefined, { bytes, limit: PAGE_MAX_BYTES }, `This page of ${messages.length} messages is too large to return whole. Nothing was cut: ${hint}.`);
  }
  return result;
}
