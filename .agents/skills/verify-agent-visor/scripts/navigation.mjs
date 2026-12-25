import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compare, search } from "./discovery.mjs";
import { reference } from "./providers.mjs";

const profile = join(homedir(), "Library/Application Support/Agent Visor");
const log = join(profile, "diagnostics/pill-navigation.jsonl");
const hash = id => createHash("sha256").update(id).digest("hex").slice(0, 16);
const evidence = { codex: "uniqueWebAreaTitle", claude: "localSessionURL", antigravity: "conversationURL" };
const blocked = reason => ({ status: "INCONCLUSIVE", reason });

function traces(since) {
  const events = [];
  for (const file of [log + ".previous", log]) {
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (Date.parse(event.observedAt) >= since) events.push(event);
      }
    } catch { /* Missing or partial evidence cannot produce a pass. */ }
  }
  return events;
}

export function assess(key, route, id, result, events) {
  const origin = route === "switcher" ? "sessions" : "pill";
  const requests = events.filter(e => e.stage === "received" && e.origin === origin && e.sessionHash === hash(id));
  const stages = events.filter(e => requests.length === 1 && e.clickId === requests[0].clickId);
  const completed = stages.some(e => e.stage === "completed");
  const proof = { route, completed, frontmost: result.frontmost, readback: result.readback };
  if (stages.some(e => e.stage === "failed")) return { ...proof, status: "FAIL", reason: "Navigation rejected" };
  if (!completed) return { ...proof, ...blocked("No unique completed dispatch for this route and target") };
  if (!result.frontmost) return { ...proof, status: "FAIL", reason: "Provider did not take focus" };
  if (result.readback === "unavailable") return { ...proof, ...blocked("Active document could not be identified") };
  if (result.readback !== evidence[key]) return { ...proof, status: "FAIL", reason: "Different destination opened" };
  return { ...proof, status: "PASS" };
}

export function aggregate(results, success = "PASS") {
  return results.some(r => r.status === "FAIL") ? "FAIL" :
    results.every(r => r.status === success) ? success : "INCONCLUSIVE";
}

async function exercise(instance, key, doctor) {
  const ref = reference(key);
  if (ref.blocked) return blocked(ref.blocked);
  const snapshot = await search(instance.daemon);
  if (compare(key, ref.rows, snapshot, []).status !== "PASS") return blocked("Run passive discovery first");
  const active = ref.rows.filter(r => !r.exclude);
  const rows = snapshot.items.flatMap(item => {
    const row = active.find(r => r.id === item.uid);
    if (!row) return [];
    const { id, title, local, parent } = row;
    return [{ id, title, local, parent, eligible: item.subtitle.startsWith("Recent · ") &&
      snapshot.items.filter(other => other.title === title).length === 1 }];
  });
  if (!rows.some(row => row.eligible)) return blocked("No uniquely titled recent session");
  if (doctor) return { status: "READY", pid: ref.pid, candidates: rows.filter(row => row.eligible).length };
  const request = { key, rows, pid: ref.pid, helper: Number(instance.helper), electron: Number(instance.electron) };
  const since = Date.now();
  const raw = execFileSync(join(import.meta.dirname,"navigation.swift"), [], {
    input: JSON.stringify(request), encoding: "utf8", timeout: 60000, stdio: ["pipe","pipe","ignore"],
  });
  const observed = JSON.parse(raw);
  if (observed.blocked) return blocked(observed.blocked);
  await delay(300);
  const events = traces(since);
  const results = { pid: ref.pid, startingPage: observed.startingPage, selectionRestored: observed.selectionRestored === true,
    focusRestored: observed.focusRestored === true };
  for (const route of ["pill", "pillAXPress", "overflow", "overflowSearch", "switcher"]) {
    const sample = observed[route];
    if (sample) results[route] = assess(key, route, rows[sample.index].id, sample, events);
  }
  results.pill ??= blocked("No direct physical pill click verified");
  results.switcher ??= blocked("Could not safely select a different result by ID");
  const actions = Object.values(results).filter(v => v?.status);
  results.status = aggregate(actions);
  if ((!results.selectionRestored || !results.focusRestored) && results.status === "PASS") {
    Object.assign(results, blocked("Check original selection and focus"));
  }
  return results;
}

export async function navigate(instance, keys, doctor) {
  const settings = JSON.parse(readFileSync(join(profile,"settings.json"),"utf8")).settings;
  if (settings.hotkeyTrigger !== "shift") return blocked("Driver requires the existing double Shift binding");
  const providers = {};
  for (const key of keys) {
    try { providers[key] = await exercise(instance, key, doctor); }
    catch { providers[key] = blocked("Driver stopped. Inspect focus and the live app before retrying"); break; }
    if (providers[key].focusRestored === false) break;
  }
  for (const key of keys) providers[key] ??= blocked("Stopped after earlier focus or driver error");
  return { providers, status: aggregate(Object.values(providers), doctor ? "READY" : "PASS"),
    reason: keys.map(key => key + " " + providers[key].status).join(", ") };
}
