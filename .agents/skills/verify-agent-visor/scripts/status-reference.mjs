// Provider-owned lifecycle evidence only. No app parser, hook or Agent Visor state.
import { closeSync, globSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { query } from "./providers.mjs";

const home = homedir();
const recent = ms => ms > Date.now() - 30 * 60_000 && ms <= Date.now() + 1000;
const asking = /^(?:functions\.)?request_user_input(_async)?$/;

export function codexEvents(events) {
  const questions = new Map();
  let state;
  for (const { type, payload: p, timestamp } of events) {
    if (!p || !Number.isFinite(Date.parse(timestamp))) continue;
    if (type === "event_msg" && p.type === "task_started") {
      questions.clear();
      state = p.turn_id ? { turn: p.turn_id, phase: "Working", at: Date.parse(timestamp) } : undefined;
    } else if (type === "event_msg" && ["task_complete","turn_aborted"].includes(p.type)) {
      if (state && p.turn_id && state.turn !== p.turn_id) continue;
      questions.clear();
      state = p.type === "task_complete" && p.turn_id
        ? { turn: p.turn_id, phase: "Ready", at: Date.parse(timestamp) } : undefined;
    } else if (state?.phase === "Working" && type === "response_item") {
      if (p.type === "function_call" && asking.test(p.name) && p.call_id) {
        if (p.name.endsWith("_async")) {
          const list = JSON.parse(p.arguments).questions;
          if (!Array.isArray(list) || !list.length) return;
          questions.set(p.call_id, new Set(list.keys()));
        } else questions.set(p.call_id, null);
      } else if (p.type === "function_call_output" && questions.get(p.call_id) === null) {
        questions.delete(p.call_id);
      } else if (p.type === "message" && p.role === "user" && questions.size) {
        for (const block of p.content ?? []) {
          const reply = block.text?.trim().match(/^<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>$/);
          if (!reply) continue;
          for (const item of [JSON.parse(reply[1])].flat()) {
            const [name, call, index] = JSON.parse(item.questionItemId);
            const pending = questions.get(call);
            if (asking.test(name) && typeof item.answer === "string" && pending?.delete(index) && !pending.size)
              questions.delete(call);
          }
        }
      }
    }
  }
  return questions.size ? { ...state, phase: "Needs you" } : state;
}

export function claudeEvents(events, id) {
  let state;
  for (const e of events) {
    if (e.sessionId !== id || e.isSidechain || !Number.isFinite(Date.parse(e.timestamp))) continue;
    const at = Date.parse(e.timestamp);
    if (e.type === "user" && !e.isMeta && !e.toolUseResult && e.uuid &&
        (typeof e.message?.content === "string" || e.message?.content?.some(b => b.type === "text"))) {
      state = { turn: e.uuid, phase: "Working", at };
    } else if (e.type === "assistant" && state) {
      if (e.isApiErrorMessage) { state = undefined; continue; }
      const question = e.message?.content?.some(b => b.type === "tool_use" && b.name === "AskUserQuestion");
      if (question) state = { ...state, phase: "Needs you", at };
      else if (e.message?.stop_reason === "end_turn") state = { ...state, phase: "Ready", at };
    } else if (e.type === "user" && e.toolUseResult && state?.phase === "Needs you") {
      state = { ...state, phase: "Working", at };
    }
  }
  return state;
}

export function cascade(row, rows) {
  const busy = r => !r.killed && /^CASCADE_RUN_STATUS_(RUNNING|BUSY|CANCELING)$/.test(r.status);
  if (row.killed || !row.last_user_input_time) return;
  const descendants = new Set([row.conversation_id]);
  for (let n = 0; n !== descendants.size;) {
    n = descendants.size;
    for (const child of rows) if (descendants.has(child.parent_conversation_id)) descendants.add(child.conversation_id);
  }
  const working = rows.some(child => descendants.has(child.conversation_id) && busy(child));
  if (!working && row.status !== "CASCADE_RUN_STATUS_IDLE") return;
  return { turn: row.last_user_input_time, phase: working ? "Working" : "Ready", at: Date.parse(row.last_modified_time) };
}

// Read complete JSONL records from a bounded tail. Never persist prompts, answers,
// file paths, session IDs or turn IDs. A missing boundary cannot prove a transition.
function* tail(file, size, provider) {
  const bytes = Buffer.alloc(Math.min(size, 32 * 1024 * 1024));
  const fd = openSync(file, "r");
  try {
    if (readSync(fd, bytes, 0, bytes.length, size - bytes.length) !== bytes.length) throw Error();
  } finally { closeSync(fd); }
  let start = size > bytes.length ? bytes.indexOf(10) + 1 : 0;
  for (let end; (end = bytes.indexOf(10, start)) >= 0; start = end + 1) {
    const line = bytes.subarray(start, end);
    if (provider === "codex") {
      const head = line.subarray(0,200).toString();
      if (!/task_started|task_complete|turn_aborted|function_call|message/.test(head)) continue;
      if (head.includes('"function_call_output"')) {
        // Tool output can be large. A synchronous question needs only its call ID.
        const id = head.match(/"call_id":"([a-zA-Z0-9_-]+)"/)?.[1];
        if (id) yield { type: "response_item", timestamp: head.match(/"timestamp":"([^"]+)"/)?.[1],
          payload: { type: "function_call_output", call_id: id } };
        continue;
      }
    }
    if (line.length) yield JSON.parse(line.toString());
  }
}

export function reader() {
  const cache = new Map();
  return (key, rows, rollouts) => {
    const states = new Map();
    const eligible = new Set(rows.filter(r => !r.exclude).map(r => r.id));
    if (key === "antigravity") {
      const db = query(join(home, ".gemini/antigravity/conversation_summaries.db"),
        "SELECT conversation_id,parent_conversation_id,status,killed,last_user_input_time,last_modified_time FROM conversation_summaries");
      for (const row of db) if (eligible.has(row.conversation_id)) {
        const value = cascade(row, db);
        if (value && Number.isFinite(value.at)) {
          if (value.phase === "Ready" && !recent(value.at)) value.phase = "Idle";
          states.set(row.conversation_id, value);
        }
      }
      return states;
    }
    if (key === "claude") {
      for (const row of rows) if (!row.exclude && row.edge && !recent(row.edge)) {
        states.set(row.id, { turn: row.edge, phase: "Idle", at: row.edge });
      }
    }
    const dir = join(home, key === "codex" ? ".codex" : ".claude/projects");
    const files = key === "codex" ? query(join(dir, "state_5.sqlite"),
      "SELECT id, rollout_path AS file FROM threads WHERE source='vscode' AND archived=0")
      : [...eligible].map(id => {
          const paths = globSync("*/" + id + ".jsonl", { cwd: dir });
          return { id, file: paths.length === 1 ? join(dir, paths[0]) : null };
        });
    for (const { id, file } of files) {
      if (!eligible.has(id) || !file || !normalize(file).startsWith(dir + "/")) continue;
      if (key === "codex" && !rollouts.has(file)) continue;
      try {
        const stamp = statSync(file);
        if (!stamp.isFile() || !recent(stamp.mtimeMs)) continue;
        states.delete(id);
        const token = [stamp.ino,stamp.size,stamp.mtimeMs].join("/");
        if (cache.get(file)?.token !== token) {
          const events = tail(file, stamp.size, key);
          const state = key === "codex" ? codexEvents(events) : claudeEvents(events, id);
          cache.set(file, { token, state });
        }
        const state = cache.get(file).state;
        if (state && (state.phase !== "Ready" || recent(state.at))) states.set(id, state);
      } catch { /* Unsupported, partial or disappearing data cannot establish a phase. */ }
    }
    return states;
  };
}
