import { randomUUID } from "node:crypto";
import { TASK_FINISHED_HINT, validOutcome, type Client } from "./client.ts";
import type { Journal } from "./storage.ts";
import { SafeError } from "./http.ts";
import { terminal, type Outcome, type ReplyIntent, type Task } from "./types.ts";

// Recipient replies by Task ID. The exact payload is journaled before the PATCH so an
// unconfirmed write can be inspected; it is never replayed automatically.
export class Replies {
  private journal: Journal;
  private client: Pick<Client, "reply"> & Partial<Pick<Client, "get">>;
  private guard: () => void;
  private now: () => number;
  constructor(journal: Journal, client: Pick<Client, "reply"> & Partial<Pick<Client, "get">>, guard: () => void = () => {}, now: () => number = Date.now) {
    this.journal = journal;
    this.client = client;
    this.guard = guard;
    this.now = now;
  }
  private started = false;
  private tried = new Set<string>();
  onLog = (m: string) => { process.stderr.write(`${m}\n`); };
  kick(run: (f: () => Promise<boolean>) => Promise<boolean>, onCh: () => void, onLog = this.onLog): void {
    const kind = (e: unknown) => e instanceof SafeError ? e.code : (e as Error)?.name || "Error";
    void Promise.resolve().then(() => run(() => this.reconcile(undefined, false, onLog))).then(
      c => { if (c) try { onCh(); } catch (e) { onLog(`status update failed (${kind(e)})`); } },
      e => { onLog(`reconcile failed (${kind(e)})`); },
    );
  }
  async reconcile(taskId?: string, prep = true, onLog = this.onLog, max = 10): Promise<boolean> {
    if (!prep) { if (this.started) return false; this.started = true; }
    this.guard();
    const ok = (r: ReplyIntent) => r.phase === "uncertain" || (prep && r.phase === "prepared");
    const init = this.journal.load(), up = new Map<string, ReplyIntent["phase"]>(), rep: ReplyIntent[] = [];
    for (const r of Object.values(init.replies ?? {})) if (ok(r) && (!taskId || r.taskId === taskId)) if (!r.idSent || !r.outcome) up.set(r.id, "unknown"); else rep.push(r);
    const live = new Set(rep.map(r => r.id)), tr = this.tried;
    if (!taskId) for (const id of tr) if (!live.has(id)) tr.delete(id);
    const fresh = rep.filter(r => !tr.has(r.id));
    if (!fresh.length) for (const id of live) tr.delete(id);
    const batch = (fresh.length ? [...fresh, ...rep.filter(r => tr.has(r.id))] : rep).slice(0, max);
    const more = Math.max(0, rep.length - max);
    if (more) onLog(`reconcile overflow: ${more} remaining (kind=reply)`);
    let io = false;
    const flush = () => {
      if (!up.size) return false;
      this.guard(); const l = io ? this.journal.load() : init, at = new Date(this.now()).toISOString(); let ch = false;
      for (const [id, ph] of up) { const r = l.replies?.[id]; if (r && ok(r)) { r.phase = ph; if (ph !== "uncertain") { delete (r as Partial<ReplyIntent>).outcome; r.settled_at = at; } ch = true; } }
      if (ch) this.journal.save(l); return ch;
    };
    try {
      for (const c of batch) {
        this.guard(); io = true; this.tried.add(c.id);
        try { await this.client.reply(c.taskId, c.outcome, this.guard, c.id); this.guard(); up.set(c.id, "accepted"); }
        catch (e) {
          this.guard(); const st = e instanceof SafeError ? e.status ?? 0 : 0;
          const h = e instanceof SafeError && (e.uncertain || st >= 500 || [401, 403, 429].includes(st));
          if (st && st < 500 && !h) up.set(c.id, "refused");
          else if (!h) { flush(); throw e; } else if (c.phase !== "uncertain") up.set(c.id, "uncertain");
        }
      }
      return flush();
    } finally { if (!prep && more) this.started = false; }
  }
  async send(taskId: string, outcome: Outcome): Promise<Task | { task: Task; warning: string }> {
    this.guard(); validOutcome(outcome);
    await this.reconcile(taskId); this.guard();
    const id = randomUUID(), l = this.journal.load();
    const b = Object.values(l.replies ?? {}).find(r => r.taskId === taskId && (r.phase === "prepared" || r.phase === "uncertain"));
    if (b) throw new SafeError("REPLY_UNCERTAIN_PENDING", false, undefined, { replyId: b.id, taskId });
    l.replies ??= {}; l.replies[id] = { id, taskId, outcome: structuredClone(outcome), idSent: true, phase: "prepared", at: new Date(this.now()).toISOString() }; this.journal.save(l);
    let result: Task;
    try { result = await this.client.reply(taskId, outcome, this.guard, id); }
    catch (e) {
      this.guard();
      const refused = e instanceof SafeError && !e.uncertain && !!e.status && e.status < 500;
      const network = e instanceof SafeError && typeof e.details.network === "string" ? e.details.network : undefined;
      this.record(id, refused ? "refused" : "uncertain", network);
      if (!refused) throw new SafeError(`REPLY_UNCONFIRMED replyId=${id}${network ? ` network=${network}` : ""}; read the original Task before retrying`, true);
      const status = (e as SafeError).status!;
      // The worker API hides why a write was refused. Nothing changed, so a read is safe.
      if (await this.finished(taskId)) throw new SafeError("TASK_ALREADY_FINISHED", false, status, { replyId: id, status }, TASK_FINISHED_HINT);
      throw new SafeError("REPLY_REFUSED", false, status, { replyId: id, status }, "The task was not changed. Check the task ID and reply state before replying again.");
    }
    // Known acceptance remains success if bookkeeping fails, including generation replacement.
    try { this.guard(); this.record(id, "accepted"); return result; }
    catch { return { task: result, warning: "Server accepted; local save failed. Do not repeat the reply." }; }
  }
  private async finished(taskId: string): Promise<boolean> {
    try { const t = await this.client.get?.(taskId); this.guard(); return !!t && terminal(t.status.state); } catch { return false; }
  }
  private record(id: string, phase: ReplyIntent["phase"], network?: string): void {
    const l = this.journal.load(), r = l.replies![id]; r.phase = phase; if (network) r.network = network;
    if (phase !== "prepared" && phase !== "uncertain") { delete (r as Partial<ReplyIntent>).outcome; r.settled_at = new Date(this.now()).toISOString(); }
    this.journal.save(l);
  }
}
