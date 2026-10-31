import { readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { WebSocket } from "ws";
import type { PaseoAgent, PaseoSource, PaseoSnapshot } from "./paseo.js";
import { isRecord } from "./shared.js";

/** Read-only local daemon directory. Never starts, resumes, or writes to an agent. */
export class PaseoClient implements PaseoSource {
  private cached?: PaseoSnapshot;
  private expiresAt = 0;
  private pending?: Promise<PaseoSnapshot | undefined>;
  private socket?: WebSocket;
  private ownedSubscriptionId?: string;
  private directoryCursor?: { serverId: string; generation: string; seq: number };
  private legacyVersions?: { serverId: string; agents: Map<string, string> };
  private revision = 0;
  private closed = false;
  private readonly listeners = new Set<(snapshot: PaseoSnapshot) => void>();
  constructor(private readonly home: string) {}
  subscribe(listener: (snapshot: PaseoSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  close(): void {
    this.closed = true;
    this.disconnect();
    this.directoryCursor = undefined;
    this.legacyVersions = undefined;
    this.listeners.clear();
  }
  private disconnect(): void {
    const socket = this.socket;
    const subscriptionId = this.ownedSubscriptionId;
    this.socket = undefined;
    this.ownedSubscriptionId = undefined;
    this.cached = undefined;
    this.expiresAt = 0;
    if (socket?.readyState === WebSocket.OPEN && subscriptionId) {
      const deadline = setTimeout(() => socket.terminate(), 250);
      deadline.unref();
      socket.once("close", () => clearTimeout(deadline));
      socket.send(JSON.stringify({ type: "session", message: {
        type: "subscription.release.request", requestId: randomUUID(), subscriptionId,
      } }));
      socket.close();
    } else socket?.terminate();
  }
  private publish(snapshot: PaseoSnapshot): void {
    this.cached = snapshot;
    for (const listener of this.listeners) listener(structuredClone(snapshot));
  }
  async read(fresh = false): Promise<PaseoSnapshot | undefined> {
    if (this.closed) return undefined;
    if (this.pending) return this.pending;
    if (!fresh && Date.now() < this.expiresAt) return this.cached;
    const operation = this.query().then(snapshot => {
      if (!snapshot) this.cached = undefined;
      this.expiresAt = Date.now() + 3_000; return this.cached;
    });
    this.pending = operation;
    try { return await operation; }
    finally { if (this.pending === operation) this.pending = undefined; }
  }
  private async query(): Promise<PaseoSnapshot | undefined> {
    try {
      const root = path.join(this.home, ".paseo");
      const instance = JSON.parse(await readSmall(path.join(root, "paseo.pid"), 4_096));
      if (!/^127\.0\.0\.1:\d{1,5}$/.test(instance.listen)
        || !/^[a-zA-Z0-9_-]{1,128}$/.test(instance.serverId)) return undefined;
      const token = (await readSmall(path.join(root, "local-credential"), 4_096)).trim();
      if (!token) return undefined;
      const config = JSON.parse(await readSmall(path.join(root, "config.json"), 1_048_576));
      const providers: Record<string, string> = {};
      for (const [name, value] of Object.entries(config.agents?.providers ?? {})) {
        if (value && typeof value === "object" && "extends" in value && value.extends === "claude") {
          providers[name] = "claude";
        }
      }
      // Reconcile a complete inventory at the existing bounded cadence. An
      // open socket alone cannot prove that no directory update was missed.
      // Retire its authority before bootstrapping the replacement subscription.
      this.disconnect();
      return await new Promise<PaseoSnapshot | undefined>(resolve => {
        const socket = new WebSocket(`ws://${instance.listen}/ws`, { maxPayload: 1_048_576 });
        this.socket = socket;
        let requestId = randomUUID();
        const agents: PaseoSnapshot["agents"] = [];
        const cursors = new Set<string>();
        let requested = false;
        let settled = false;
        let modern = false;
        const legacyInterest = `legacy:${randomUUID()}`;
        let subscriptionId: string | undefined;
        let generation: string | undefined;
        let sequence = -1;
        let snapshotHead = -1;
        const pageHeads = new Map<string, number>();
        const buffered: Array<{ seq: number; agent?: PaseoAgent; agentId: string }> = [];
        const legacyBuffered: Array<{ agent?: PaseoAgent; agentId: string }> = [];
        const legacyRemoved = new Set<string>();
        const applyLegacy = (current: PaseoSnapshot, update: typeof legacyBuffered[number]): PaseoSnapshot => {
          // Legacy removals carry no sequence or timestamp. Only a fresh
          // authoritative directory may re-admit that ID; a late upsert on
          // this socket cannot prove a new incarnation.
          if (update.agent && legacyRemoved.has(update.agentId)) return current;
          if (!update.agent) {
            if (legacyRemoved.size >= 2_048) throw new Error("Paseo removal observation bound exceeded");
            legacyRemoved.add(update.agentId);
          }
          const rows = new Map(current.agents.map(agent => [agent.id, agent]));
          const previous = rows.get(update.agentId);
          if (update.agent && previous && update.agent.updatedAt < previous.updatedAt) return current;
          if (update.agent) rows.set(update.agentId, update.agent); else rows.delete(update.agentId);
          if (rows.size > 2_048) throw new Error("Paseo directory exceeds observation bound");
          return { ...current, agents: [...rows.values()] };
        };
        const applyUpdate = (current: PaseoSnapshot, update: typeof buffered[number], floor: number): PaseoSnapshot => {
          sequence = Math.max(sequence, update.seq);
          if (update.seq <= floor) return current;
          const rows = new Map(current.agents.map(agent => [agent.id, agent]));
          if (update.agent) rows.set(update.agentId, update.agent);
          else rows.delete(update.agentId);
          if (rows.size > 2_048) throw new Error("Paseo directory exceeds observation bound");
          return { ...current, agents: [...rows.values()] };
        };
        const finish = (result?: PaseoSnapshot, observe = false) => {
          if (settled) return;
          if (result && observe && modern) {
            // Build one coherent inventory before publishing. A page can
            // already contain newer evidence than a buffered update for it.
            for (const update of buffered) {
              const floor = pageHeads.get(update.agentId) ?? snapshotHead;
              result = applyUpdate(result, update, floor);
              pageHeads.set(update.agentId, Math.max(floor, update.seq));
            }
            result = { ...result, revision: ++this.revision };
            this.directoryCursor = { serverId: result.serverId, generation: generation!, seq: sequence };
          } else if (result && observe) {
            const previous = this.legacyVersions;
            if (previous?.serverId === result.serverId && result.agents.some(agent =>
              agent.updatedAt < (previous.agents.get(agent.id) ?? ""))) { fail(); return; }
            for (const update of legacyBuffered) result = applyLegacy(result, update);
            result = { ...result, revision: ++this.revision };
            this.legacyVersions = { serverId: result.serverId,
              agents: new Map(result.agents.map(agent => [agent.id, agent.updatedAt])) };
          }
          settled = true;
          clearTimeout(timer);
          if (result) this.publish(result);
          if (!observe) {
            if (this.socket === socket) this.socket = undefined;
            socket.terminate();
          }
          resolve(result);
        };
        const fail = () => {
          if (this.socket === socket) this.disconnect();
          finish();
        };
        const timer = setTimeout(() => finish(), 2_000);
        const request = (cursor?: string) => socket.send(JSON.stringify({ type: "session", message: {
          type: "fetch_agents_request", requestId, filter: { includeArchived: true },
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
          ...(modern ? { sync: {}, ...(!cursor ? { subscribe: {} } : {}) }
            : { subscribe: { subscriptionId: legacyInterest } }),
        } }));
        socket.on("error", fail);
        socket.on("close", fail);
        socket.on("open", () => socket.send(JSON.stringify({
          type: "hello", clientId: `agent-visor-${randomUUID()}`, clientType: "cli", protocolVersion: 1,
          auth: { kind: "localCredential", token }, capabilities: {
            all_providers: true, owned_subscriptions: true,
            explicit_event_subscriptions: true, selective_agent_timeline: true,
            hello_rejection: true,
          },
        })));
        socket.on("message", (data, binary) => {
          if (binary || this.socket !== socket) return;
          try {
            const frame = JSON.parse(data.toString()); const message = frame.message ?? frame;
            if (frame.type === "hello.rejected") { fail(); return; }
            if (message.payload?.status === "server_info" && !requested) {
              if (message.payload.serverId !== instance.serverId) { fail(); return; }
              modern = message.payload.features?.ownedSubscriptions === true
                && message.payload.features?.directorySync === true;
              requested = true;
              request();
            }
            if (!settled && message.type === "fetch_agents_response" && message.payload.requestId === requestId) {
              if (modern && !subscriptionId) {
                const sync = message.payload.sync;
                if (!opaqueIdentifier(message.payload.subscriptionId) || !opaqueIdentifier(sync?.generation)
                  || !Number.isSafeInteger(sync?.headSeq) || sync.headSeq < 0 || sync.mode !== "snapshot") {
                  fail(); return;
                }
                const previous = this.directoryCursor;
                if (previous && previous.serverId === instance.serverId && previous.generation === sync.generation
                  && sync.headSeq < previous.seq) { fail(); return; }
                subscriptionId = message.payload.subscriptionId;
                this.ownedSubscriptionId = subscriptionId;
                generation = sync.generation;
                sequence = sync.headSeq;
                snapshotHead = sequence;
              }
              if (!Array.isArray(message.payload.entries) || message.payload.entries.length > 200) {
                finish(); return;
              }
              const pageAgents = message.payload.entries.map((entry: { agent: unknown }) => parseAgent(entry.agent));
              if (modern) {
                const sync = message.payload.sync;
                if (sync?.generation !== generation || !Number.isSafeInteger(sync?.headSeq)
                  || sync.headSeq < snapshotHead || sync.mode !== "snapshot") { fail(); return; }
                for (const agent of pageAgents) pageHeads.set(agent.id, sync.headSeq);
                sequence = Math.max(sequence, sync.headSeq);
              }
              agents.push(...pageAgents);
              const page = message.payload.pageInfo;
              if (typeof page?.hasMore !== "boolean") { finish(); return; }
              if (agents.length > 2_048) { finish(); return; }
              if (page.hasMore) {
                if (typeof page.nextCursor !== "string" || !page.nextCursor || page.nextCursor.length > 4_096
                  || cursors.has(page.nextCursor) || cursors.size >= 16) {
                  finish(); return;
                }
                cursors.add(page.nextCursor); requestId = randomUUID(); request(page.nextCursor);
              } else finish({ serverId: instance.serverId, providers, agents }, true);
            }
            if (message.type === "agent_update" && requested && !modern) {
              // Pre-v0.8 directories are connection-wide, last-query-wins
              // slots (Paseo SDK LegacySubscriptions). This private socket
              // has one directory interest, no independent multiplexed IDs.
              const update = message.payload;
              const agent = update?.kind === "upsert" ? parseAgent(update.agent) : undefined;
              const agentId = agent?.id ?? (update?.kind === "remove" && safeId(update.agentId) ? update.agentId : undefined);
              if (!agentId) { fail(); return; }
              if (!settled) {
                // A legacy removal has no version to compare against a
                // later bootstrap page. Reconcile rather than revive it.
                if (!agent || legacyBuffered.length >= 2_048) { fail(); return; }
                legacyBuffered.push({ agent, agentId });
              } else {
                const current = this.cached;
                if (!current) { fail(); return; }
                const next = applyLegacy(current, { agent, agentId });
                if (next === current) return;
                this.legacyVersions = { serverId: next.serverId,
                  agents: new Map(next.agents.map(row => [row.id, row.updatedAt])) };
                this.publish({ ...next, revision: ++this.revision });
              }
            } else if (modern && message.type === "agent_update") {
              const update = message.payload;
              if (!subscriptionId || !generation || update?.subscriptionId !== subscriptionId) return;
              if (update.generation !== generation || !Number.isSafeInteger(update.seq) || update.seq < 0) {
                fail(); return;
              }
              const agent = update.kind === "upsert" ? parseAgent(update.agent) : undefined;
              const agentId = agent?.id ?? (update.kind === "remove" && safeId(update.agentId) ? update.agentId : undefined);
              if (!agentId) { fail(); return; }
              const accepted = { seq: update.seq as number, agent, agentId };
              if (!settled) {
                if (buffered.length >= 2_048) { fail(); return; }
                buffered.push(accepted);
              } else {
                if (update.seq <= sequence) return;
                const current = this.cached;
                if (!current) { fail(); return; }
                const updated = applyUpdate(current, accepted, sequence);
                this.directoryCursor = { serverId: current.serverId, generation, seq: update.seq };
                this.publish({ ...updated, revision: ++this.revision });
              }
            }
          } catch { fail(); }
        });
      });
    } catch { this.disconnect(); return undefined; }
  }
}

/** Retain presence/state only, never permission inputs, transcript text, or provider secrets. */
function parseAgent(value: unknown): PaseoAgent {
  if (!isRecord(value) || !safeId(value.id) || !safeId(value.provider)
    || typeof value.cwd !== "string" || !path.isAbsolute(value.cwd) || value.cwd.length > 4_096
    || /[\u0000-\u001f]/.test(value.cwd) || typeof value.status !== "string" || value.status.length > 64
    || !date(value.updatedAt) || (value.title != null && (typeof value.title !== "string" || value.title.length > 512))
    || (value.pendingPermissions !== undefined && (!Array.isArray(value.pendingPermissions) || value.pendingPermissions.length > 128))
    || (value.requiresAttention !== undefined && typeof value.requiresAttention !== "boolean")) {
    throw new Error("Invalid Paseo directory");
  }
  const sessionId = isRecord(value.runtimeInfo) && safeId(value.runtimeInfo.sessionId) ? value.runtimeInfo.sessionId
    : isRecord(value.persistence) && safeId(value.persistence.sessionId) ? value.persistence.sessionId : undefined;
  return {
    id: value.id, provider: value.provider, cwd: value.cwd, status: value.status,
    updatedAt: date(value.updatedAt)!, title: value.title as string | null | undefined,
    archivedAt: typeof value.archivedAt === "string" ? value.archivedAt : undefined,
    internal: value.internal === true, parentAgentId: safeId(value.parentAgentId) ? value.parentAgentId : undefined,
    pendingPermissions: Array.isArray(value.pendingPermissions) ? value.pendingPermissions.map(() => ({})) : [],
    requiresAttention: value.requiresAttention as boolean | undefined,
    attentionReason: typeof value.attentionReason === "string" ? value.attentionReason : undefined,
    attentionTimestamp: date(value.attentionTimestamp),
    ...(sessionId ? { runtimeInfo: { sessionId } } : {}),
  };
}
function safeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}
function opaqueIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
}
function date(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : undefined;
}
async function readSmall(file: string, maxBytes: number): Promise<string> {
  const info = await stat(file);
  if (!info.isFile() || info.size > maxBytes) throw new Error("Invalid Paseo local state");
  const value = await readFile(file, "utf8");
  if (Buffer.byteLength(value) > maxBytes) throw new Error("Invalid Paseo local state");
  return value;
}
