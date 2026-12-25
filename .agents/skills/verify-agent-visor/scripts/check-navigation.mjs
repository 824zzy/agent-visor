#!/usr/bin/env node
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assess, aggregate } from "./navigation.mjs";

const id = "private-target";
const trace = (origin, clickId = 1) => ["received", "completed"].map(stage => ({
  clickId, stage, origin, sessionHash: createHash("sha256").update(id).digest("hex").slice(0,16),
}));
const check = (provider, readback, events = trace("sessions"), frontmost = true) =>
  assess(provider, "switcher", id, { readback, frontmost }, events);

for (const [provider, readback] of [
  ["antigravity","conversationURL"], ["claude","localSessionURL"], ["codex","uniqueWebAreaTitle"],
]) {
  test(provider + " matches live destination", () => {
    assert.equal(check(provider,readback).status, "PASS");
    assert.equal(check(provider,readback,trace("sessions"),false).status,"FAIL");
    assert.equal(check(provider,"otherConversation").status, "FAIL");
  });
}
test("Claude launching a new chat is a failed open despite completed dispatch", () => {
  assert.equal(check("claude","newChat").status,"FAIL");
});
test("never certify acceptance, a stale trace, wrong provider evidence or duplicate title", () => {
  assert.equal(check("antigravity","unavailable").status,"INCONCLUSIVE");
  assert.equal(check("antigravity","conversationURL",trace("pill")).status,"INCONCLUSIVE");
  assert.equal(check("antigravity","conversationURL",[...trace("sessions"),...trace("sessions",2)]).status,"INCONCLUSIVE");
  assert.equal(check("codex","conversationURL").status,"FAIL");
  assert.notEqual(check("codex","sharedTab").status,"PASS");
});
test("overflow cannot stand in for a direct menu bar click", () => {
  const proof = assess("antigravity","overflow",id,{readback:"conversationURL",frontmost:true},trace("pill"));
  assert.equal(proof.status,"PASS");
  assert.equal(aggregate([proof,{status:"INCONCLUSIVE"}]),"INCONCLUSIVE");
  assert.equal(aggregate([proof,{status:"INCONCLUSIVE"},{status:"FAIL"}]),"FAIL");
  assert.doesNotMatch(JSON.stringify(proof),/private-target|sessionHash/);
});
test("rejected dispatch fails even with a plausible active title", () => {
  const events = trace("sessions");
  events[1].stage = "failed";
  assert.equal(check("codex","uniqueWebAreaTitle",events).status,"FAIL");
});
test("another target's completion cannot be reused", () => {
  const events = trace("sessions").map(e => ({ ...e, sessionHash:"wrong" }));
  assert.equal(check("antigravity","conversationURL",events).status,"INCONCLUSIVE");
});
