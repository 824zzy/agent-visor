// Independent provider-owned catalogues. No Agent Visor parsers, hooks or transcripts.
import { execFileSync } from "node:child_process";
import { globSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const home = homedir();
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function check(ok) { if (!ok) throw new Error("Unsupported provider metadata"); }

// A checkpointed WAL database can reject read-only opens when the sidecars
// disappear. Only fall back if no journal has data and the file stays unchanged.
function stableStamp(file) {
  for (const suffix of ["-wal", "-journal"]) {
    check(!statSync(file + suffix, { throwIfNoEntry: false })?.size);
  }
  const { ino, size, ctimeNs, mtimeNs } = statSync(file, { bigint: true });
  return [ino, size, ctimeNs, mtimeNs].join("/");
}

export function query(file, sql, run = execFileSync) {
  const read = path => run("/usr/bin/sqlite3",
    ["-init", "/dev/null", "-readonly", "-cmd", ".timeout 500", "-json", path, sql],
    { encoding: "utf8", timeout: 4000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  let output;
  try { output = read(file); }
  catch {
    const before = stableStamp(file);
    output = read(pathToFileURL(file).href + "?mode=ro&immutable=1");
    check(stableStamp(file) === before);
  }
  return JSON.parse(output.trim() || "[]");
}

// Search and native pills expose one line, even if a provider stores a whole prompt.
export function displayTitle(text) {
  for (const line of text.split(/[\r\n\v\f\u0085\u2028\u2029]/u)) {
    if (line.trim()) return line.trim().split(/\s+/u).join(" ");
  }
  throw new Error("Missing display title");
}

function active(id, title, cwd, folders = 1) {
  check(typeof title === "string" && title.trim() && (!cwd || isAbsolute(cwd)));
  const project = cwd ? (basename(cwd) || cwd) + (folders > 1 ? " +" + (folders - 1) : "") : "";
  return { id, title: displayTitle(title), cwd: cwd || "", project };
}

function codex() {
  const root = join(home, ".codex");
  const rows = query(join(root, "state_5.sqlite"), `
    SELECT id, archived, attached_thread_parent_id AS parent, name, CASE WHEN coalesce(name, '') = '' THEN substr(title,1,500) END AS fallback,
           cwd, rollout_path FROM threads WHERE source='vscode' ORDER BY id`);
  return rows.map(row => {
    const { id, archived, name, fallback, cwd, rollout_path: path } = row;
    if (archived === 1) return { id, exclude: "archived" };
    check(archived === 0 && normalize(path).startsWith(root + "/sessions/"));
    // A catalogue entry without an on-disk rollout isn't openable. Never read its contents.
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return { id, exclude: "missingRollout" };
    return { ...active(id, name || fallback, cwd), parent: row.parent ?? undefined };
  });
}

function claude() {
  const root = join(home, "Library/Application Support/Claude/claude-code-sessions");
  const files = globSync("*/*/local_*.json", { cwd: root }).sort();
  return files.map(relative => {
    const file = join(root, relative);
    check(statSync(file).size <= 1024 * 1024);
    const { sessionId, cliSessionId: id, isArchived, title, cwd, lastTurnEdgeAt, latestUserFrameAt } = JSON.parse(readFileSync(file, "utf8"));
    check(basename(file) === sessionId + ".json" && typeof isArchived === "boolean");
    return isArchived ? { id, exclude: "archived" } : { ...active(id, title, cwd), local: sessionId,
      ...(Number.isFinite(lastTurnEdgeAt) && lastTurnEdgeAt >= latestUserFrameAt ? { edge: lastTurnEdgeAt } : {}) };
  });
}

// Accept a single ordinary quoted title. Do not guess when a pbtxt variant changes.
export function annotation(text) {
  const fields = text.match(/"(?:[^"\\]|\\.)*"|\b(?:archived|title)\s*:|[a-zA-Z0-9_]+|\S/g) ?? [];
  const result = {};
  for (let i = 0; i < fields.length; i++) {
    const key = fields[i].match(/^(archived|title)\s*:$/)?.[1];
    if (!key) continue;
    check(!(key in result));
    const value = JSON.parse(fields[++i]);
    check(typeof value === (key === "title" ? "string" : "boolean"));
    result[key] = value;
  }
  return result;
}

function antigravity() {
  const root = join(home, ".gemini/antigravity");
  const rows = query(join(root, "conversation_summaries.db"), `
    SELECT conversation_id AS id, title, source, nesting_depth, parent_conversation_id,
           workspace_uris, (SELECT max(archived) FROM conversations_fts f
           WHERE f.conversation_id=c.conversation_id AND chunk_index=-1) AS archived
    FROM conversation_summaries c ORDER BY conversation_id`);
  return rows.map(({ id, source, nesting_depth, parent_conversation_id, title, workspace_uris, archived }) => {
    check(uuid.test(id));
    if (nesting_depth > 0 || parent_conversation_id) return { id, exclude: "child" };
    if (source === "CORTEX_TRAJECTORY_SOURCE_CLI") return { id, exclude: "cli" };
    check(!source);
    const file = join(root, "annotations", id + ".pbtxt");
    const stamp = statSync(file, { throwIfNoEntry: false });
    check(!stamp || stamp.size <= 65536);
    const note = stamp ? annotation(readFileSync(file, "utf8")) : {};
    if (note.archived ?? archived === 1) return { id, exclude: "archived" };
    const folders = [...new Set(JSON.parse(workspace_uris || "[]").map(uri =>
      normalize(uri.startsWith("file:") ? fileURLToPath(uri) : uri).replace(/(.)\/$/, "$1")))];
    return active(id, note.title || title, folders[0], folders.length);
  });
}

export const providers = {
  codex: { apps: ["ChatGPT", "Codex"], source: "Codex", owner: "Codex", read: codex },
  claude: { apps: ["Claude"], source: "Claude Code", owner: "Claude", read: claude },
  antigravity: { apps: ["Antigravity"], source: "Antigravity", owner: "Antigravity", read: antigravity },
};

// Pin the catalogue to the live app or its bundled backend, including the
// nested Codex helper in ChatGPT.app. Never read arguments or environments.
function ownsProfile(key, { app, pid }, processes, rollouts) {
  const bundle = "/Applications/" + app + ".app/Contents/";
  const ids = new Set([pid]);
  for (let depth = 0; depth < 2; depth++) {
    const parents = new Set(ids);
    for (const proc of processes) {
      if (parents.has(proc.parent) && proc.path.startsWith(bundle)) ids.add(proc.pid);
    }
  }
  const targets = processes.filter(p => ids.has(p.pid) &&
    (key === "claude" ? p.pid === pid : basename(p.path) === (key === "codex" ? "codex" : "language_server")));
  if (!targets.length) return false;
  const files = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", targets.map(p => p.pid).join(","), "-Ffan"],
    { encoding: "utf8", timeout: 4000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\n");
  // Other editors can write to the same default catalogue. Only the app's
  // writable rollouts can prove an active desktop turn in the status check.
  if (key === "codex" && rollouts) {
    for (const file of writableRollouts(files)) rollouts.add(file);
  }
  if (key === "claude") return files.some(file => file.startsWith("n" + home + "/Library/Application Support/Claude/"));
  return files.includes("n" + home + (key === "codex" ? "/.codex/state_5.sqlite" : "/.gemini/antigravity/conversation_summaries.db"));
}

export function writableRollouts(files) {
  const paths = new Set();
  let writable = false;
  for (const field of files) {
    if (/^[pf]/.test(field)) writable = false;
    if (field.startsWith("a")) writable = field === "au" || field === "aw";
    if (writable && field.startsWith("n/") && field.endsWith(".jsonl")) paths.add(field.slice(1));
  }
  return paths;
}

export function reference(key, rollouts) {
  const provider = providers[key];
  const processes = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 3000 })
    .split("\n").flatMap(line => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
      return match ? [{ pid: Number(match[1]), parent: Number(match[2]), path: match[3] }] : [];
    });
  const apps = processes.flatMap(({ pid, path }) => {
    const app = provider.apps.find(name => path === `/Applications/${name}.app/Contents/MacOS/${name}`);
    return app ? [{ pid, app }] : [];
  });
  if (apps.length !== 1) return { blocked: "Need exactly one supported desktop app running from /Applications" };
  try {
    if (!ownsProfile(key, apps[0], processes, rollouts)) return { ...apps[0], blocked: "Cannot link live app to default profile" };
    const rows = provider.read();
    check(rows.every(row => uuid.test(row.id)) && new Set(rows.map(row => row.id)).size === rows.length);
    return { ...apps[0], rows };
  } catch {
    return { ...apps[0], blocked: "Provider catalogue unreadable, ambiguous or unsupported" };
  }
}
