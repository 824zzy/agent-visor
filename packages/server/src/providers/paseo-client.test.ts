import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { PaseoClient } from "./paseo-client.js";
import { PaseoProvider, type PaseoAgent } from "./paseo.js";
import { liveProviders } from "./index.js";
import { nativeHelperRequestSchema, sessionSnapshotSchema } from "@agent-visor/protocol";
import { SessionRepository } from "../sessions.js";
import { menuPresentation } from "../menu.js";

const roots: string[] = [];
const servers: WebSocketServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "visor-paseo-")); roots.push(home);
  const root = path.join(home, ".paseo"); await mkdir(root);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 }); servers.push(server);
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address(); if (typeof address === "string" || !address) throw new Error("No address");
  const instance = {
    pid: process.pid, listen: `127.0.0.1:${address.port}`, serverId: "srv_fixture",
  };
  await writeFile(path.join(root, "paseo.pid"), JSON.stringify(instance));
  await writeFile(path.join(root, "local-credential"), "fixture-local-token", { mode: 0o600 });
  await writeFile(path.join(root, "config.json"), JSON.stringify({
    agents: { providers: { "claude-copilot": { extends: "claude" } } },
  }));
  const requests: string[] = [];
  const releases: string[] = [];
  let serverId = "srv_fixture";
  let secondPage = false;
  let customProvidersAccepted = false;
  let modern = false;
  let legacyStream = false;
  let subscriptionId = "fixture-agents";
  let generation = "fixture-generation";
  let headSeq = 0;
  const duringBootstrap: Array<{ agent: PaseoAgent; seq: number }> = [];
  let rows: PaseoAgent[] = [{ id: "agent_one", provider: "claude-copilot", title: "Work",
    cwd: "/Users/me/Codes", status: "idle", updatedAt: "2026-10-12T21:00:00.000Z",
    pendingPermissions: [], archivedAt: null }];
  server.on("connection", socket => socket.on("message", data => {
    const frame = JSON.parse(data.toString()); const message = frame.message ?? frame;
    requests.push(message.type);
    if (message.type === "hello") {
      // Paseo's published capability gates provider IDs outside the original built-in set.
      customProvidersAccepted = message.capabilities?.all_providers === true;
      expect(message.auth).toEqual({ kind: "localCredential", token: "fixture-local-token" });
      socket.send(JSON.stringify({ type: "session", message: {
        type: "status", payload: { status: "server_info", serverId,
          ...(modern ? { features: { ownedSubscriptions: true, directorySync: true } } : {}) },
      } }));
    } else if (message.type === "subscription.release.request") {
      releases.push(message.subscriptionId);
    } else if (message.type === "fetch_agents_request") {
      const more = secondPage && !message.page?.cursor;
      socket.send(JSON.stringify({ type: "session", message: {
        type: "fetch_agents_response", payload: { requestId: message.requestId,
          ...(modern ? { subscriptionId, sync: {
            generation, headSeq, mode: "snapshot", removals: [],
          } } : {}),
          entries: (customProvidersAccepted ? rows : []).map(agent => ({ agent: more ? agent : secondPage ? { ...agent, id: "agent_two" } : agent })),
          pageInfo: { hasMore: more, nextCursor: more ? "page_two" : null } },
      } }));
      if (more) for (const update of duringBootstrap) socket.send(JSON.stringify({ type: "session", message: {
        type: "agent_update", payload: { subscriptionId, generation,
          seq: update.seq, kind: "upsert", agent: update.agent },
      } }));
    }
  }));
  return { home, root, instance, requests, releases, setRows(next: typeof rows) { rows = next; },
    setHeadSeq(value: number) { headSeq = value; },
    setServerId(value: string) { serverId = value; }, useTwoPages() { secondPage = true; },
    enableStream(id = subscriptionId, gen = generation) { modern = true; subscriptionId = id; generation = gen; },
    enableLegacyStream() { legacyStream = true; },
    updateDuringBootstrap(agent: PaseoAgent, seq = 1) { duringBootstrap.push({ agent, seq }); },
    async disconnect() {
      await Promise.all([...server.clients].map(socket => new Promise<void>(resolve => {
        socket.once("close", () => resolve()); socket.close();
      })));
    },
    async flush() {
      await Promise.all([...server.clients].filter(socket => socket.readyState === 1).map(socket =>
        new Promise<void>(resolve => { socket.once("pong", () => resolve()); socket.ping(); })));
    },
    remove(agentId: string) {
      rows = rows.filter(row => row.id !== agentId);
      for (const socket of server.clients) if (socket.readyState === 1) socket.send(JSON.stringify({
        type: "session", message: { type: "agent_update", payload: { kind: "remove", agentId } },
      }));
    },
    update(agent: PaseoAgent, seq = 1, gen = generation) {
      if (gen === generation && seq > headSeq) {
        rows = rows.map(row => row.id === agent.id ? agent : row); headSeq = seq;
      }
      for (const socket of server.clients) if (socket.readyState === 1) socket.send(JSON.stringify({
        type: "session", message: { type: "agent_update", payload: {
          ...(legacyStream ? {} : { subscriptionId, generation: gen, seq }), kind: "upsert", agent,
        } },
      }));
    },
  };
}

it("publishes a streamed Paseo question while unrelated discovery is stalled", async () => {
  const f = await fixture(); f.enableStream();
  const initial: PaseoAgent = { id: "agent_one", provider: "claude-copilot", title: "Work",
    cwd: "/Users/me/Codes", status: "running", updatedAt: "2026-10-30T20:00:00.000Z",
    pendingPermissions: [], archivedAt: null };
  f.setRows([initial]);
  let block = false;
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const repository = new SessionRepository([
    new PaseoProvider(new PaseoClient(f.home)),
    { id: "auggie", discover: async () => { if (block) { entered(); await gate; } return []; } },
  ], { now: () => new Date("2026-10-30T20:00:02.000Z") });
  await repository.refresh();
  block = true;
  const refresh = repository.refresh();
  await waiting;
  try {
    f.update({ ...initial, updatedAt: "2026-10-30T20:00:01.000Z", pendingPermissions: [
      { id: "question_one", provider: "claude-copilot", name: "AskUserQuestion", kind: "question" },
    ],
      requiresAttention: true, attentionReason: "permission" });
    await expect.poll(() => repository.current().sessions[0]?.section, { interval: 5, timeout: 150 })
      .toBe("needs_you");
    expect(menuPresentation(repository.current(), [], Date.parse("2026-10-30T20:00:02.000Z")).pills[0])
      .toMatchObject({ phase: "needs_you", title: "Work", owner: "Paseo" });
    release(); await refresh;
    expect(repository.current().sessions[0]).toMatchObject({
      section: "needs_you", sourceProfile: "claude-copilot", canOpenOwner: true,
    });
    let focused: unknown;
    repository.setControls({ focus: async session => { focused = session.controlTarget; } });
    expect(await repository.focusSession("paseo:srv_fixture:agent_one")).toBeUndefined();
    expect(focused).toEqual({ kind: "url", url: "paseo://h/srv_fixture/agent/agent_one" });
  } finally {
    release(); await refresh; await repository.close();
  }
});

it("keeps a legacy connection-scoped Paseo directory live for a custom-profile question", async () => {
  const f = await fixture(); f.enableLegacyStream();
  const base: PaseoAgent = { id: "agent_one", provider: "claude-copilot", title: "Work", cwd: "/Users/me/Codes",
    status: "running", updatedAt: "2026-10-30T20:00:00.000Z", pendingPermissions: [] };
  f.setRows([base]);
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  try {
    await repository.refresh();
    f.update({ ...base, updatedAt: "2026-10-30T20:00:01.000Z", pendingPermissions: [{}], attentionReason: "permission" });
    // Pin the clock: the menu hides sessions older than seven days.
    await expect.poll(() => menuPresentation(repository.current(), [], Date.parse("2026-10-30T20:00:02.000Z")).pills[0]?.phase,
      { interval: 5, timeout: 200 }).toBe("needs_you");
    expect(repository.current().sessions[0]?.sourceProfile).toBe("claude-copilot");
    // Legacy directory slots belong to this connection and have no release RPC.
    await repository.close(); expect(f.releases).toEqual([]);
  } finally { await repository.close(); }
});

it("renders the next Paseo turn after reconciliation has observed an idle runtime", async () => {
  const f = await fixture(); f.enableStream();
  const base: PaseoAgent = { id: "agent_one", provider: "claude-copilot", title: "Work", cwd: "/Users/me/Codes",
    status: "running", updatedAt: new Date(Date.now() - 1000).toISOString(), pendingPermissions: [] };
  f.setRows([base]);
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  try {
    await repository.refresh();
    const completed = { ...base, status: "idle", updatedAt: new Date(Date.now() - 500).toISOString(),
      attentionReason: "finished", attentionTimestamp: new Date(Date.now() - 500).toISOString(), requiresAttention: true };
    f.update(completed, 1); await f.flush();
    await expect.poll(() => repository.current().sessions[0]?.section).toBe("ready");
    await repository.refresh();
    expect(repository.current().sessions[0]?.presence?.state).toBe("unknown");
    f.update({ ...base, updatedAt: new Date().toISOString() }, 2);
    await expect.poll(() => menuPresentation(repository.current(), []).pills[0]?.phase,
      { interval: 5, timeout: 200 }).toBe("working");
    expect(repository.current().sessions[0]).toMatchObject({ owner: "Paseo", canOpenOwner: true });
  } finally { await repository.close(); }
});

it("does not revive a removed legacy agent from a late unversioned upsert", async () => {
  const f = await fixture(); f.enableLegacyStream();
  const base: PaseoAgent = { id: "agent_one", provider: "claude", cwd: "/Users/me/Codes",
    status: "running", updatedAt: "2026-10-30T20:00:00.000Z" };
  f.setRows([base]);
  const client = new PaseoClient(f.home);
  try {
    expect((await client.read())?.agents).toHaveLength(1);
    f.remove(base.id); await f.flush();
    await expect.poll(async () => (await client.read())?.agents).toEqual([]);
    f.update(base); await f.flush();
    expect((await client.read())?.agents).toEqual([]);
    // A new authoritative directory can admit the same identity again.
    f.setRows([{ ...base, updatedAt: "2026-10-30T20:00:01.000Z" }]);
    expect((await client.read(true))?.agents).toHaveLength(1);
  } finally { client.close(); }
});

it("keeps a streamed question received between directory pages", async () => {
  const f = await fixture(); f.enableStream(); f.useTwoPages();
  f.updateDuringBootstrap({ id: "agent_one", provider: "claude-copilot", title: "Work",
    cwd: "/Users/me/Codes", status: "running", updatedAt: "2026-10-30T20:00:01.000Z",
    pendingPermissions: [{ id: "q", provider: "claude-copilot", kind: "question", name: "AskUserQuestion" }],
    requiresAttention: true, attentionReason: "permission" });
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  try {
    await repository.refresh();
    expect(repository.current().sessions.find(session => session.id === "paseo:srv_fixture:agent_one"))
      .toMatchObject({ section: "needs_you" });
  } finally { await repository.close(); }
});

it("accepts opaque server-owned subscription and directory generation strings", async () => {
  const f = await fixture(); f.enableStream("agents:owned/one", "directory:g/1");
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  try {
    await repository.refresh();
    expect(repository.current().sessions[0]).toMatchObject({ id: "paseo:srv_fixture:agent_one", owner: "Paseo" });
  } finally { await repository.close(); }
});

it("releases its exact server-owned directory subscription on repository shutdown", async () => {
  const f = await fixture(); f.enableStream("agents:owned/self");
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  await repository.refresh();
  await repository.close();
  await expect.poll(() => f.releases, { interval: 5, timeout: 150 }).toEqual(["agents:owned/self"]);
});

it("recovers a missed Paseo update at the normal reconciliation cadence", async () => {
  const f = await fixture(); f.enableStream();
  const base: PaseoAgent = { id: "agent_one", provider: "claude-copilot", title: "Work",
    cwd: "/Users/me/Codes", status: "running", updatedAt: "2026-10-30T20:00:00.000Z", pendingPermissions: [] };
  f.setRows([base]);
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  try {
    await repository.refresh();
    f.setRows([{ ...base, updatedAt: "2026-10-30T20:00:01.000Z", pendingPermissions: [
      { id: "q", provider: "claude-copilot", kind: "question", name: "AskUserQuestion" },
    ], requiresAttention: true, attentionReason: "permission" }]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_100);
    await repository.refresh();
    expect(repository.current().sessions[0]).toMatchObject({ section: "needs_you" });
  } finally { await repository.close(); }
});

it("rejects an older completion buffered after a current Paseo question", async () => {
  const f = await fixture(); f.enableStream(); f.useTwoPages();
  const base: PaseoAgent = { id: "agent_one", provider: "claude-copilot", title: "Work",
    cwd: "/Users/me/Codes", status: "running", updatedAt: "2026-10-30T20:00:00.000Z", pendingPermissions: [] };
  f.setRows([base]);
  f.updateDuringBootstrap({ ...base, updatedAt: "2026-10-30T20:00:01.000Z",
    pendingPermissions: [{ id: "q", provider: "claude-copilot", kind: "question", name: "AskUserQuestion" }],
    requiresAttention: true, attentionReason: "permission" }, 2);
  f.updateDuringBootstrap({ ...base, status: "idle", requiresAttention: true,
    attentionReason: "finished", attentionTimestamp: base.updatedAt }, 1);
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  try {
    await repository.refresh();
    expect(repository.current().sessions.find(session => session.id === "paseo:srv_fixture:agent_one"))
      .toMatchObject({ section: "needs_you" });
  } finally { await repository.close(); }
});

it("rejects stale live completions and recovers exact identity after a stream reconnect", async () => {
  const f = await fixture(); f.enableStream();
  const base: PaseoAgent = { id: "agent_one", provider: "claude-copilot", title: "Work",
    cwd: "/Users/me/Codes", status: "running", updatedAt: "2026-10-30T20:00:00.000Z", pendingPermissions: [] };
  f.setRows([base]);
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  try {
    await repository.refresh();
    f.update({ ...base, pendingPermissions: [{}], attentionReason: "permission" }, 2);
    await f.flush();
    const phases: string[] = [];
    const unsubscribe = repository.subscribe(snapshot => {
      phases.push(snapshot.sessions[0]?.section ?? "absent");
    });
    f.update({ ...base, status: "idle", attentionReason: "finished", attentionTimestamp: base.updatedAt }, 1);
    await f.flush();
    expect(repository.current().sessions[0]).toMatchObject({ section: "needs_you" });
    expect(phases).not.toContain("ready");
    await f.disconnect();
    f.enableStream("replacement-subscription", "replacement-generation");
    f.setHeadSeq(0);
    f.setRows([{ ...base, updatedAt: "2026-10-30T20:00:02.000Z" }]);
    await expect.poll(async () => (await repository.refresh()).sessions[0]?.section,
      { interval: 5, timeout: 200 }).toBe("working");
    expect(repository.current().sessions).toMatchObject([{
      id: "paseo:srv_fixture:agent_one", section: "working", owner: "Paseo", sourceProfile: "claude-copilot",
    }]);
    unsubscribe();
  } finally { await repository.close(); }
});

it("does not accept a regressed snapshot head from the same Paseo directory generation", async () => {
  const f = await fixture(); f.enableStream();
  const base: PaseoAgent = { id: "agent_one", provider: "claude-copilot", title: "Work",
    cwd: "/Users/me/Codes", status: "running", updatedAt: "2026-10-30T20:00:00.000Z", pendingPermissions: [] };
  f.setRows([base]);
  const repository = new SessionRepository([new PaseoProvider(new PaseoClient(f.home))]);
  try {
    await repository.refresh();
    f.update({ ...base, updatedAt: "2026-10-30T20:00:02.000Z" }, 2);
    await f.flush();
    f.setRows([{ ...base, status: "idle", attentionReason: "finished", attentionTimestamp: base.updatedAt }]);
    f.setHeadSeq(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_100);
    const phases: string[] = [];
    repository.subscribe(snapshot => phases.push(...snapshot.sessions.map(session => session.section)));
    await repository.refresh();
    expect(phases).not.toContain("ready");
    expect(repository.current().sessions[0]?.presence?.state).toBe("unknown");
  } finally { await repository.close(); }
});

it("reads the live authenticated directory and custom Claude profile without any session-control request", async () => {
  const f = await fixture();
  expect(await new PaseoClient(f.home).read()).toMatchObject({
    serverId: "srv_fixture", providers: { "claude-copilot": "claude" },
    agents: [{ id: "agent_one", title: "Work" }],
  });
  expect(f.requests).toEqual(["hello", "fetch_agents_request"]);
});

it("shows the confirmed Claude profile in hover details without changing the Paseo pill title", async () => {
  const f = await fixture();
  const now = new Date("2026-10-12T21:00:00.000Z");
  const provider = liveProviders(f.home).find(provider => provider.id === "paseo")!;
  const repository = new SessionRepository([provider], { now: () => now });
  const snapshot = sessionSnapshotSchema.parse(await repository.refresh());
  const presentation = menuPresentation(snapshot, [], now.valueOf());

  expect(presentation.navigatorPills[0]).toMatchObject({
    title: "Work", source: "Paseo", owner: "Paseo", phase: "history",
    inspector: {
      runtimeItems: ["Claude Code · Paseo"],
      detailRows: [
        { label: "Profile", value: "claude-copilot" },
      ],
    },
  });
  expect(nativeHelperRequestSchema.safeParse({
    version: 1, id: "hover-source", method: "present_pills", params: presentation,
  }).success).toBe(true);
  expect(f.requests).toEqual(["hello", "fetch_agents_request"]);
});

it("rejects a replaced daemon instead of publishing links for a different server", async () => {
  const f = await fixture(); f.setServerId("srv_replacement");
  expect(await new PaseoClient(f.home).read()).toBeUndefined();
  expect(f.requests).toEqual(["hello"]);
});

it("reads every directory page rather than silently omitting later conversations", async () => {
  const f = await fixture(); f.useTwoPages();
  expect((await new PaseoClient(f.home).read())?.agents.map(agent => agent.id))
    .toEqual(["agent_one", "agent_two"]);
});

it.each([
  { id: "agent/other" }, { cwd: "relative" }, { updatedAt: "invalid" },
])("rejects an invalid directory snapshot (%j)", async invalid => {
  const f = await fixture();
  f.setRows([{ id: "agent_one", provider: "claude-copilot", title: "Work",
    cwd: "/Users/me/Codes", status: "idle", updatedAt: "2026-10-12T21:00:00.000Z",
    pendingPermissions: [], archivedAt: null, ...invalid }]);
  expect(await new PaseoClient(f.home).read()).toBeUndefined();
});

it("uses a short ambient cache but rechecks clicks and discards unavailable daemon state", async () => {
  const f = await fixture(); const client = new PaseoClient(f.home);
  expect((await client.read())?.agents).toHaveLength(1);
  expect((await client.read())?.agents).toHaveLength(1);
  expect(f.requests).toEqual(["hello", "fetch_agents_request"]);
  await unlink(path.join(f.root, "paseo.pid"));
  expect(await client.read(true)).toBeUndefined();
  expect(await client.read()).toBeUndefined();
  // A ready daemon can be read again after it recovers; the failure is not permanent.
  await writeFile(path.join(f.root, "paseo.pid"), JSON.stringify(f.instance));
  expect((await client.read(true))?.agents).toHaveLength(1);
});

it("includes the Paseo adapter in normal live discovery", async () => {
  const f = await fixture();
  const provider = liveProviders(f.home).find(provider => provider.id === "paseo");
  expect(await provider?.discover()).toMatchObject([{ title: "Work", owner: "Paseo" }]);
});
