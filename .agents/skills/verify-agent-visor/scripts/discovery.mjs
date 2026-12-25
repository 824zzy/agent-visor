import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { lstatSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { providers, reference } from "./providers.mjs";

// The local Alfred search is an existing projection of the running repository.
// It has no authentication token to extract and search cannot acknowledge a completion.
export async function search(daemon) {
  const path = join(homedir(), "Library/Application Support/Agent Visor/alfred/s.sock");
  const socket = lstatSync(path);
  const names = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", daemon, "-U", "-Fn"],
    { encoding: "utf8", timeout: 4000 });
  if (!socket.isSocket() || socket.uid !== process.getuid() || (socket.mode & 0o077) ||
      !names.split("\n").includes("n" + path)) throw new Error("Unexpected socket");
  const client = connect(path);
  const timer = setTimeout(() => client.destroy(new Error("Timeout")), 3000);
  try {
    client.setEncoding("utf8");
    client.write('{"action":"search","query":""}\n');
    let raw = "";
    for await (const chunk of client) {
      raw += chunk;
      if (raw.length > 2_000_000) throw new Error("Oversized response");
    }
    const { items } = JSON.parse(raw);
    if (!Array.isArray(items) || !items.length || items.some(item => typeof item.title !== "string" ||
        typeof item.subtitle !== "string" || (item.valid && typeof item.uid !== "string"))) {
      throw new Error("Invalid search response");
    }
    return { items: items.filter(item => item.valid), capped: items.length > 100 };
  } finally {
    client.destroy();
    clearTimeout(timer);
  }
}

const blocked = reason => ({ status: "INCONCLUSIVE", reason });
export function compare(key, rows, { items, capped }, pills) {
  const { source, owner } = providers[key];
  const byId = new Map(rows.map(row => [row.id, row]));
  const excluded = {}, issues = {};
  const issue = name => { issues[name] = (issues[name] ?? 0) + 1; };
  const found = new Set();
  let expected = 0, matched = 0;
  for (const row of rows) {
    if (row.exclude) excluded[row.exclude] = (excluded[row.exclude] ?? 0) + 1;
    else expected++;
  }
  for (const item of items) {
    const fields = item.subtitle.split(" · ");
    const row = byId.get(item.uid);
    if (!row) {
      if (fields[1] === source && fields.includes("Open " + owner)) issue("unexpected");
      continue;
    }
    if (found.has(item.uid)) { issue("duplicate"); continue; }
    found.add(item.uid);
    if (row.exclude) { issue("leaked_" + row.exclude); continue; }
    const identity = fields[1] === source && item.arg === row.id && fields.includes("Open " + owner);
    const location = [row.project, "Open " + owner, row.cwd].filter(Boolean).join(" · ");
    const locationMatches = fields.slice(2).join(" · ") === location;
    if (!identity) issue("sourceOrOwner");
    if (item.title !== row.title) issue("title");
    if (!locationMatches) issue("projectOrFolder");
    if (identity && locationMatches && item.title === row.title) matched++;
  }
  if (!capped) for (const row of rows) {
    if (!row.exclude && !found.has(row.id)) issue("missing");
  }
  const visible = new Set();
  for (const pill of pills) {
    if (visible.has(pill.index)) issue("duplicatePill");
    visible.add(pill.index);
    if (rows[pill.index].exclude) issue("excludedPill");
    else if (!pill.titleMatches || !pill.descriptionMatches) issue("pillLabel");
    if (!pill.visible) issue("unmatchedPanel");
  }
  const details = { expected, matched, excluded, pillsChecked: pills.length, issues };
  if (Object.keys(issues).length) return { ...details, status: "FAIL", reason: "Discovery or pill mismatch" };
  if (capped) return { ...details, ...blocked("Search reached its 100-result limit") };
  if (!expected) return { ...details, ...blocked("No eligible provider sessions to verify") };
  return { ...details, status: "PASS", reason: "Openable catalogue matches provider metadata" };
}

export async function discover(instance, keys, doctor) {
  const read = () => Object.fromEntries(keys.map(key => [key, reference(key)]));
  const before = read();
  const results = {};
  const snapshot = await search(instance.daemon);
  const input = {};
  for (const key of keys) {
    const { pid, rows } = before[key];
    if (rows) input[key] = {
      pid, source: providers[key].source, rows: rows.map(({ id, title, project }) => ({ id, title, project })),
    };
  }
  const ui = JSON.parse(execFileSync(join(import.meta.dirname, "pill.swift"), [instance.helper, "--sessions"],
    { encoding: "utf8", input: JSON.stringify(input), timeout: 16000, stdio: ["pipe", "pipe", "ignore"] }));
  if (ui.blocked || !ui.panelCount) throw new Error("No visible native panels");
  const after = read();
  for (const key of keys) {
    const { pid, app, rows, blocked: error } = before[key];
    const window = ui.apps[key];
    const info = { app, pid, window };
    let verdict;
    if (error) verdict = blocked(error);
    else if (!isDeepStrictEqual(before[key], after[key])) verdict = blocked("Provider changed during sample. Retry");
    else if (!window?.windows) verdict = blocked("No provider window available");
    else if (doctor) {
      if (snapshot.capped) verdict = blocked("Search reached its 100-result limit");
      else if (!rows.some(row => !row.exclude)) verdict = blocked("No eligible provider sessions");
      else verdict = { status: "READY", reason: "Provider app, metadata and search available" };
    } else {
      verdict = compare(key, rows, snapshot, ui.pills.filter(pill => pill.provider === key));
    }
    results[key] = { ...info, ...verdict };
  }
  const statuses = Object.values(results).map(r => r.status);
  const status = statuses.includes("FAIL") ? "FAIL" : statuses.includes("INCONCLUSIVE") ? "INCONCLUSIVE"
    : doctor ? "READY" : "PASS";
  return { status, reason: keys.map(key => key + " " + results[key].status).join(", "),
    panelCount: ui.panelCount, searchResults: snapshot.items.length, capped: snapshot.capped, providers: results };
}
