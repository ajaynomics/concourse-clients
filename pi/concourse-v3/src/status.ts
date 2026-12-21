import { SafeError } from "./http.ts";
import type { Ledger } from "./types.ts";

export const explain = (e: unknown) =>
  e instanceof SafeError ? e.message : "V3 operation blocked; inspect private configuration/ledger offline";

// One footer line. Pi shows status values without their keys, so the line names the
// service and agent itself. Live means the doorbell is connected, not that Pi is idle.
export interface StatusView { handle: string; host: string; live: boolean; checkedAt?: number; lastOkAt?: number; error?: string; failures: number }

export function attention(l: Ledger, sessionId: string): { mail: number; unconfirmed: number; blocked: number; unknown?: number } {
  const unknown = Object.values(l.replies ?? {}).filter(r => r.phase === "unknown" && r.idSent === true).length;
  return {
    mail: Object.values(l.batches).filter(b => b.sessionId === sessionId && b.phase === "handed-off").length,
    unconfirmed: Object.values(l.outgoing).filter(o => ["prepared", "uncertain"].includes(o.phase)).length + Object.values(l.replies ?? {}).filter(r => ["prepared", "uncertain"].includes(r.phase)).length,
    blocked: Object.keys(l.blockedInbox ?? {}).length + Object.keys(l.blockedAnswers ?? {}).length,
    ...(unknown ? { unknown } : {}),
  };
}

export function renderStatus(input: {
  config: { owner: string; agent: string; origin: string };
  sessionId: string;
  loadLedger: () => Ledger;
  live: boolean;
  checkedAt?: number;
  error?: string;
  failures: number;
}): string {
  let counts = { mail: 0, unconfirmed: 0, blocked: 0 };
  let ledgerUnreadable = false;
  try { counts = attention(input.loadLedger(), input.sessionId); } catch { ledgerUnreadable = true; }
  return statusLine(
    {
      handle: `${input.config.owner}/${input.config.agent}`,
      host: new URL(input.config.origin).host,
      live: input.live,
      checkedAt: input.checkedAt,
      lastOkAt: input.checkedAt,
      error: input.error,
      failures: input.failures,
    },
    { ...counts, ledgerUnreadable },
  );
}

export function statusLine(v: StatusView, a: ReturnType<typeof attention> & { ledgerUnreadable?: boolean }): string {
  const who = `Concourse ${v.failures ? "⚠" : "✓"} ${v.handle} @ ${v.host}`;
  const notes = [
    ...(a.ledgerUnreadable ? ["ledger unreadable"] : []),
    ...(a.unconfirmed ? [`${a.unconfirmed} unconfirmed: /concourse-v3 status`] : []),
    ...(a.unknown ? [`${a.unknown} unknown ${a.unknown === 1 ? "reply" : "replies"}`] : []),
    ...(a.blocked ? [`${a.blocked} blocked`] : []),
  ];
  if (v.failures) {
    const last = v.lastOkAt ? ` · last ok ${clock(v.lastOkAt)}` : "";
    return [`${who} ${v.failures} failed check${v.failures === 1 ? "" : "s"} (${shorten(v.error ?? "unknown", 60)})${last}`, ...notes].join(" · ");
  }
  if (!v.checkedAt) return [who, "starting", ...notes].join(" · ");
  return [who, v.live ? "⚡ push" : "polling", `checked ${clock(v.checkedAt)}`, ...(a.mail ? [`mail ${a.mail}`] : []), ...notes].join(" · ");
}

function clock(at: number): string { return new Date(at).toTimeString().slice(0, 5); }
function shorten(s: string, n: number): string { return s.length > n ? `${s.slice(0, n - 1)}…` : s; }
