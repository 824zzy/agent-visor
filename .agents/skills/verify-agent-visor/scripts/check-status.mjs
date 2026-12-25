#!/usr/bin/env node
import { test } from "node:test";
import assert from "node:assert/strict";
import { track } from "./status.mjs";
import { writableRollouts } from "./providers.mjs";
import { cascade, claudeEvents, codexEvents } from "./status-reference.mjs";

const timestamp = "2026-01-01T00:00:00Z";
const at = Date.parse(timestamp);
const row = (phase, extra) => ({ id:"private-session", turn:"private-turn", at, phase, section:phase, pill:phase, ...extra });
const review = (seen, identity = "private-completion") => ({ entry:{ seen, identity, activityAt:timestamp } });
const working = row("Working"), ready = row("Ready", review(false)), seen = row("Ready", review(true));
const run = (...steps) => {
  const t = track();
  for (const [ms, r] of steps) t.observe(r && [r], ms);
  return t.report();
};

test("matches an open writable rollout from the desktop backend only", () => {
  const files = ["p1","f2","ar","n/other.jsonl","f3","au","n/a.jsonl","f4","n/b.jsonl","p2","f5","aw","n/c.jsonl"];
  assert.deepEqual([...writableRollouts(files)], ["/a.jsonl","/c.jsonl"]);
});

test("a status snapshot, different turns, or a missing native pill cannot pass", () => {
  for (const first of [ready, {...working, turn:"other"}, {...working,id:"other"}, {...working,pill:null},
    {...working,section:null}, {...working,pill:"unknown"}]) {
    assert.equal(run([0,first],[1000,ready],[9000,ready]).status,"INCONCLUSIVE");
  }
});

test("waits through refresh lag and restarts the stability clock across a gap", () => {
  const steps = [[0,working],[1000,{...ready,section:"Working"}],[3000,ready],[5000,null],[11000,ready]];
  assert.equal(run(...steps).status,"INCONCLUSIVE");
  assert.equal(run(...steps,[19000,ready]).status,"PASS");
});

test("does not hide a stuck pill or search section after eventual recovery", () => {
  for (const bad of [{...ready,pill:"Working"},{...ready,section:"Working"}]) {
    const result = run([0,working],[1000,bad],[11000,bad],[12000,ready],[20000,ready]);
    assert.equal(result.status,"FAIL");
    assert.equal(result.completed,1);
  }
});

test("counts review, then fresh attention for a second turn without exposing identities", () => {
  const next = row("Ready",{turn:"next", ...review(false,"second")});
  const report = run([0,working],[2000,ready],[10000,ready],[11000,seen],[19000,seen],
    [20000,{...working,turn:"next"}],[22000,next],[30000,next]);
  assert.equal(report.completed,2);
  assert.equal(report.reviewedStable,1);
  assert.equal(report.renewedAttention,1);
  assert.doesNotMatch(JSON.stringify(report),/private|second|next/);
});

test("the same completion must stay reviewed after refresh", () => {
  assert.equal(run([0,working],[1000,ready],[2000,seen],[10000,seen],[13000,ready]).status,"FAIL");
  const stale = {...seen, entry:{...seen.entry, activityAt:"2020-01-01T00:00:00Z"}};
  assert.equal(run([0,ready],[1000,stale],[9000,stale]).reviewedStable,0);
});

test("old reviewed sessions provide independent retention evidence only", () => {
  const idle = row("Idle",{section:"Recent",pill:null,...review(true)});
  const r = run([0,idle],[8000,idle]);
  assert.equal(r.oldReviewsStable,1);
  assert.equal(r.status,"INCONCLUSIVE");
  assert.equal(run([0,idle],[8000,idle],[9000,{...idle,...review(false)}]).status,"FAIL");
});

test("an async question is pending until its structured answer arrives", () => {
  const event = (type,payload) => ({ type,timestamp,payload });
  const start = event("event_msg",{type:"task_started",turn_id:"turn"});
  const call = event("response_item",{type:"function_call",call_id:"a",name:"request_user_input_async",
    arguments:JSON.stringify({questions:[{},{}]})});
  const answer = index => event("response_item",{type:"message",role:"user",content:[{type:"input_text",
    text:"<send_user_message_question_reply>" + JSON.stringify([{answer:"a",
      questionItemId:JSON.stringify(["request_user_input_async","a",index])}]) + "</send_user_message_question_reply>"}]});
  const events = [start,call,event("response_item",{type:"function_call_output",call_id:"a"}),answer(0)];
  assert.equal(codexEvents(events).phase,"Needs you");
  events.push(answer(1));
  assert.equal(codexEvents(events).phase,"Working");
  events.push(event("event_msg",{type:"task_complete",turn_id:"turn"}));
  assert.equal(codexEvents(events).phase,"Ready");
  assert.equal(run([0,row("Needs you")],[1000,working]).questionsResumed,1);
});

test("Codex interim answers and aborted turns are not completions", () => {
  const event = type => ({type:"event_msg",timestamp,payload:{type,turn_id:"turn"}});
  const records = [event("task_started"),event("agent_message"),event("token_count")];
  assert.equal(codexEvents(records).phase,"Working");
  assert.equal(codexEvents([...records,event("turn_aborted")]),undefined);
});

test("Claude tool calls, sidechains, account errors and questions are distinct from end_turn", () => {
  const user = { type:"user",timestamp,sessionId:"a",uuid:"turn",message:{content:"check"} };
  const reply = { type:"assistant",timestamp,sessionId:"a",message:{stop_reason:"end_turn"} };
  const ask = {...reply,message:{stop_reason:"tool_use",content:[{type:"tool_use",name:"AskUserQuestion"}]}};
  assert.equal(claudeEvents([user,{...reply,isSidechain:true}], "a").phase,"Working");
  assert.equal(claudeEvents([user,ask],"a").phase,"Needs you");
  assert.equal(claudeEvents([user,{...reply,isApiErrorMessage:true}],"a"),undefined);
  assert.equal(claudeEvents([user,reply],"a").phase,"Ready");
  assert.equal(claudeEvents([user,reply],"b"),undefined);
});

test("an idle Antigravity parent waits for active descendants and ignores a stale idle flag", () => {
  const root = {conversation_id:"a",last_modified_time:timestamp,last_user_input_time:timestamp,
    status:"CASCADE_RUN_STATUS_IDLE",not_fully_idle:1};
  const child = {...root,conversation_id:"b",parent_conversation_id:"a"};
  const agent = {...child,conversation_id:"c",parent_conversation_id:"b",status:"CASCADE_RUN_STATUS_BUSY"};
  assert.equal(cascade(root,[root,child,agent]).phase,"Working");
  assert.equal(cascade(root,[root,child,{...agent,killed:1}]).phase,"Ready");
  assert.equal(cascade({...root,killed:1},[root]),undefined);
});
