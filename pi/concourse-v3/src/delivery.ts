import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Journal } from "./storage.ts";
import { SafeError } from "./http.ts";
import { terminal, type Batch, type Task } from "./types.ts";
import { incoming } from "./format.ts";
type CustomMessage = Parameters<ExtensionAPI["sendMessage"]>[0];
export const DELIVERY_TYPE = "concourse-v3.delivery";
export interface Boundary { sessionId(): string; inject(message: CustomMessage): void }

const batches = (n: number) => `${n} incoming message batch${n === 1 ? "" : "es"}`;
export const adoptedLine = (n: number) => `concourse-v3: ${batches(n)} left queued by an earlier session on this profile: delivering each once now`;
export const idleLine = (n: number, minutes: number) => `concourse-v3 serve: ${batches(n)} ${n === 1 ? "has" : "have"} waited ${minutes} minutes or more and no wait client has collected ${n === 1 ? "it" : "them"}: is this profile's concourse-v3 wait armed?`;

// Mailbox bookkeeping only. Pi owns its human/peer queues, execution and interruption.
export class Mailbox {
  private journal: Journal;
  private boundary: Boundary;
  readonly sessionId: string;
  private guard: () => void;
  private now: () => number;
  constructor(journal: Journal, boundary: Boundary, sessionId: string, guard: () => void = () => {}, now: () => number = Date.now) {
    this.journal = journal;
    this.boundary = boundary;
    this.sessionId = sessionId;
    this.guard = guard;
    this.now = now;
  }
  private current(): void { this.guard(); if (this.boundary.sessionId() !== this.sessionId) throw new SafeError("SESSION_REPLACED"); }
  // Returns how many queued batches an earlier session left behind and this one adopted; the caller says so once.
  recover(): number {
    this.current(); const l = this.journal.load(); let ch = !Object.keys(l.batches).length && !Object.keys(l.outgoing).length && !Object.keys(l.replies ?? {}).length, adopted = 0;
    for (const b of Object.values(l.batches)) {
      // A crash may have handed the message to Pi. Never replay a prompt or gate newer mail on it.
      if (b.phase !== "queued" && !["settled", "canceled", "handed-off"].includes(b.phase)) { b.phase = "uncertain"; ch = true; }
      if (b.phase === "handed-off" && (b.messages || b.artifacts)) { delete b.messages; delete b.artifacts; ch = true; }
      // Queued was never handed to anyone. One consumer owns a profile at a time, so mail an earlier
      // session (serve, or another Pi session) left queued is ours to deliver once; otherwise its IDs
      // fence it from every later read and it is never delivered.
      if (b.phase === "queued" && b.sessionId !== this.sessionId) { b.sessionId = this.sessionId; adopted++; ch = true; }
      if (b.phase === "queued" && b.queuedAt === undefined) { b.queuedAt = this.now(); ch = true; }
    }
    for (const o of [...Object.values(l.outgoing), ...Object.values(l.replies ?? {})]) if (o.phase === "prepared") { o.phase = "uncertain"; ch = true; }
    if (ch) this.journal.save(l);
    return adopted;
  }
  // IDs of this session's queued batches queued at or before `cutoff`: mail no consumer has collected.
  waiting(cutoff: number): string[] {
    this.current();
    return Object.values(this.journal.load().batches).filter(b => b.sessionId === this.sessionId && b.phase === "queued" && (b.queuedAt ?? 0) <= cutoff).map(b => b.id);
  }
  enqueue(t: Task): Batch | undefined {
    this.current(); if (terminal(t.status.state)) return;
    const l = this.journal.load();
    const seen = new Set(Object.values(l.batches).filter(b => b.taskId === t.id).flatMap(b => b.messageIds));
    const messages = (t.history ?? []).filter(m => m.role === "ROLE_USER" && m.messageId && !seen.has(m.messageId));
    if (!messages.length && t.status.message?.role === "ROLE_USER" && !seen.has(t.status.message.messageId)) messages.push(t.status.message);
    const selected = messages.slice(0, 100);
    while (selected.length && Buffer.byteLength(JSON.stringify(selected)) > 256 * 1024) selected.pop();
    if (!selected.length) { if (messages.length) throw new SafeError("DELIVERY_MESSAGE_LIMIT"); return; }
    const ids = selected.map(m => m.messageId);
    if (new Set(ids).size !== ids.length) throw new SafeError("DUPLICATE_CALLER_IDS");
    const b: Batch = { id: randomUUID(), taskId: t.id, sessionId: this.sessionId, messageIds: ids, messages: structuredClone(selected), artifacts: structuredClone(t.artifacts ?? []), contextId: t.contextId, caller: t.metadata?.["concourse.caller"] ?? null, phase: "queued", queuedAt: this.now() };
    l.batches[b.id] = b; this.journal.save(l); return b;
  }
  queued() {
    this.current();
    return Object.values(this.journal.load().batches).filter(b => b.sessionId === this.sessionId && b.phase === "queued")
      .map(b => ({ id: b.id, details: { taskId: b.taskId, messageIds: b.messageIds, sessionId: b.sessionId }, content: incoming({ ...b, messages: b.messages ?? [] }) }));
  }
  ack(ids: string[]): void {
    this.current(); if (!ids.length) return;
    const l = this.journal.load(); let ch = false;
    for (const id of ids) {
      const b = l.batches[id]; if (!b || b.sessionId !== this.sessionId || b.phase !== "queued") continue;
      b.phase = "handed-off"; delete b.messages; delete b.artifacts; ch = true;
    }
    if (ch) this.journal.save(l);
  }
  flush(): void {
    this.current();
    const queued = Object.values(this.journal.load().batches).filter(b => b.sessionId === this.sessionId && b.phase === "queued").map(b => b.id);
    for (const id of queued) {
      this.current(); const l = this.journal.load(), b = l.batches[id];
      if (!b || b.sessionId !== this.sessionId || b.phase !== "queued") continue;
      // Persist the at-most-once local hand-off attempt before using Pi's ordinary follow-up API.
      b.phase = "uncertain"; this.journal.save(l);
      this.boundary.inject({ customType: DELIVERY_TYPE, display: true, details: { taskId: b.taskId, messageIds: b.messageIds, sessionId: b.sessionId }, content: incoming({ ...b, messages: b.messages ?? [] }) });
      // The ledger is bounded: after hand-off only the IDs are kept, as dedupe fences.
      // Until Pi consumes it, the message lives only in memory (src/handoff.ts puts it back if
      // Escape clears Pi's queue). After a restart, handed-off stays final, as before.
      this.current(); b.phase = "handed-off"; delete b.messages; delete b.artifacts; this.journal.save(l);
    }
  }
}
