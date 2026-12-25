import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { search } from "./discovery.mjs";
import { reference, providers } from "./providers.mjs";
import { reader } from "./status-reference.mjs";

function attention() {
  try {
    const path = join(homedir(), "Library/Application Support/Agent Visor/completion-attention.json");
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (data.version === 1) return new Map(data.entries);
  } catch { /* Review evidence is optional. */ }
  return new Map();
}

export async function sample(instance, keys, read) {
  const inputs = {}, refs = {};
  for (const key of keys) {
    const rollouts = new Set();
    const { pid, rows, blocked } = reference(key, rollouts);
    refs[key] = { pid, blocked };
    if (!rows) continue;
    try { refs[key].states = read(key, rows, rollouts); }
    catch { refs[key].blocked = "Lifecycle evidence unavailable"; continue; }
    inputs[key] = { pid, source: providers[key].source,
      rows: rows.filter(r => refs[key].states.has(r.id)).map(({id,title,project}) => ({id,title,project})) };
  }
  const { items, capped } = await search(instance.daemon);
  const ui = JSON.parse(execFileSync(join(import.meta.dirname, "pill.swift"), [instance.helper, "--status"],
    { encoding: "utf8", input: JSON.stringify(inputs), timeout: 6000, stdio: ["pipe","pipe","ignore"] }));
  if (capped || ui.blocked || !ui.panelCount) throw Error("No complete snapshot");
  const db = attention();
  for (const [key, { rows, source }] of Object.entries(inputs)) {
    refs[key].samples = rows.map(({id}, index) => {
      const matches = items.filter(i => i.uid === id && i.arg === id);
      const fields = matches.length === 1 ? matches[0].subtitle.split(" · ") : [];
      const section = fields[1] === source && fields.includes("Open " + providers[key].owner) &&
        ["Working","Ready","Needs you","Recent"].includes(fields[0]) ? fields[0] : null;
      const pills = ui.pills.filter(p => p.provider === key && p.index === index);
      const pill = pills.length === 1 && pills[0].visible ? pills[0].phase : null;
      const entry = db.get((key === "claude" ? "claude_code" : key) + ":" + id);
      return { id, ...refs[key].states.get(id), section, pill, entry };
    });
  }
  return refs;
}

// Search sections, accessible lifecycle labels and completion review are different
// signals. A reviewed completion can still have a steady Ready label.
export function track() {
  const turns = new Map();
  const problems = new Set();
  const reviewed = new Map();
  let samples = 0, gaps = 0;
  function observe(rows, now) {
    if (!rows) gaps++;
    else samples++;
    const present = new Set();
    for (const {id, turn, phase, at, section, pill, entry} of rows ?? []) {
      const key = JSON.stringify([id,turn]);
      const same = (phase === "Ready" || phase === "Idle") && entry && typeof entry.identity === "string" && Math.abs(Date.parse(entry.activityAt) - at) <= 2000;
      if (phase === "Idle" && (!same || !entry.seen) && !turns.has(key)) continue;
      present.add(key);
      if (!turns.has(key)) turns.set(key, { events: [], idle: phase === "Idle" });
      const t = turns.get(key);
      const old = t.events.at(-1);
      const review = same && typeof entry.seen === "boolean" ? (entry.seen ? "reviewed" : "unopened") : null;
      if (!old || old.phase !== phase || old.section !== section || old.pill !== pill || old.review !== review) {
        t.events.push({ ms: now, phase, section, pill, review });
      }
      if (phase === "Idle") {
        if (review === "reviewed" && section === "Recent" && (!pill || pill === "Saved")) {
          t.idleSince ??= now;
          if (now - t.idleSince >= 7000) t.stillIdle = true;
        } else {
          t.idleSince = undefined;
          t.stillIdle = false;
        }
      }
      const expected = phase === "Idle" ? "Recent" : phase;
      const mismatch = (section && section !== expected) ||
        (pill && pill !== "unknown" && pill !== (phase === "Idle" ? "Saved" : expected));
      if (mismatch) {
        if (old?.phase !== phase) t.wrongSince = undefined;
        t.wrongSince ??= now;
        if (now - t.wrongSince >= 9000) problems.add("Persistent " + phase + " mismatch");
      } else t.wrongSince = undefined;
      if (review === "reviewed") {
        if (t.reviewID !== entry.identity || t.reviewSince == null) t.reviewSince = now;
        t.reviewID = entry.identity;
        if (t.unopenedID === entry.identity && now - t.reviewSince >= 7000) {
          t.reviewed = true;
          reviewed.set(id, { turn, identity: entry.identity });
        }
      } else {
        if (review === "unopened") {
          if (entry.identity === t.reviewID) problems.add("Reviewed completion became unopened again");
          const prior = reviewed.get(id);
          if (prior && prior.turn !== turn && prior.identity !== entry.identity && t.working) t.renewed = true;
          t.unopenedID = entry.identity;
        }
        t.reviewSince = undefined;
      }
      if (phase === "Idle") continue;
      const match = section === phase && pill === phase;
      if (match && phase === "Working" && !t.sawReady) t.working = true;
      if (phase === "Ready") t.sawReady = true;
      if (match && phase === "Needs you") t.question = true;
      if (match && phase === "Working" && t.question) t.resumed = true;
      if (match && phase === "Ready" && t.working) {
        t.readySince ??= now;
        if (now - t.readySince >= 7000) t.completed = true;
      } else t.readySince = undefined;
    }
    for (const [key,t] of turns) if (!present.has(key)) {
      t.readySince = t.wrongSince = t.reviewSince = t.idleSince = undefined;
    }
  }
  function report() {
    const all = [...turns.values()];
    const completed = all.filter(t => t.completed).length;
    const status = problems.size ? "FAIL" : completed ? "PASS" : "INCONCLUSIVE";
    return { status, samples, gaps, completed,
      renewedAttention: all.filter(t => t.renewed && t.completed).length,
      reviewedStable: all.filter(t => t.reviewed).length,
      oldReviewsStable: all.filter(t => t.stillIdle).length,
      questionsResumed: all.filter(t => t.resumed).length,
      problems: [...problems],
      turns: all.filter(t => !t.idle || t.wrongSince != null).map(t => t.events),
      reason: problems.size ? "Status or review regression" : completed ? "Working to stable Ready on the same turn"
        : "No verified Working to stable Ready transition" };
  }
  return { observe, report };
}

export async function watchStatus(instance, keys, doctor, seconds) {
  const read = reader();
  const trackers = Object.fromEntries(keys.map(k => [k, track()]));
  const start = performance.now();
  const owners = {}, results = {};
  do {
    let snapshot;
    try { snapshot = await sample(instance, keys, read); } catch { /* visibility or provider gap */ }
    const elapsed = Math.round(performance.now() - start);
    for (const key of keys) {
      const ref = snapshot?.[key];
      if (ref?.pid) owners[key] ??= ref.pid;
      if (owners[key] && ref?.pid && owners[key] !== ref.pid) {
        results[key] = { status: "INCONCLUSIVE", reason: "Provider restarted during observation" };
      }
      if (doctor) {
        results[key] = ref?.samples ? { pid: ref.pid, status: "READY", reason: "Provider and status surfaces available" }
          : { status: "INCONCLUSIVE", reason: ref?.blocked ?? "Status surfaces unavailable" };
      } else trackers[key].observe(ref?.samples, elapsed);
    }
    if (doctor || elapsed >= seconds * 1000) break;
    await delay(500);
  } while (true);
  for (const key of keys) results[key] ??= { pid: owners[key], ...trackers[key].report() };
  const statuses = Object.values(results).map(v => v.status);
  const success = doctor ? "READY" : "PASS";
  const status = statuses.includes("FAIL") ? "FAIL" : statuses.every(s => s === success) ? success : "INCONCLUSIVE";
  return { status, reason: keys.map(k => k + " " + results[k].status).join(", "), providers: results };
}
