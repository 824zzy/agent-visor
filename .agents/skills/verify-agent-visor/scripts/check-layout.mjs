import { test } from "node:test";
import assert from "node:assert/strict";
import { assess } from "./layout.mjs";

function fixture() {
  const normal = { count: 12, controls: 12, sessions: 10, outside: 0, overlap: false,
    left: 240, right: 1800, menuEnd: 130, icons: 8, trayStart: 1812 };
  const stages = ["short","wide","restore", ...Array(6).fill("switch"), "remoteFull","remoteExit",
    "rest","edge","away","exit"].map(name => {
    if (["rest","away"].includes(name)) return {name,count:0};
    if (name === "wide") return {name,...normal,menuEnd:440,left:500};
    return {name,...normal};
  });
  const moves = Array.from({length:6}, (_,i) => ({local:Boolean(i%2),confirmed:true,
    samples:Array.from({length:20}, (_,j) => ({...normal,ms:j*90}))}));
  return { stages, moves, remoteEntrySamples: structuredClone(moves[0].samples),
    remoteExitSamples: structuredClone(moves[1].samples), width:2560, cleanup:{focus:true,windows:true,pointer:true},
    overflow:{count:8,rows:8,label:true,search:true,closed:true,frozen:true} };
}
function run(edit) {
  const r = fixture();
  edit(r);
  return assess(r,"onDemand");
}

test("real menu reflow, repeated focus changes, tray clearance and fullscreen cycle", () => {
  const result = run(() => {});
  assert.equal(result.status,"PASS");
  assert.equal(result.checks.tray.minimumGap,12);
  assert.equal(result.checks.switching.samples,160);
});
test("a single bad transition sample fails even after full recovery", () => {
  for (const bad of [{left:1282},{outside:1},{overlap:true},{count:0}]) {
    const result = run(r => Object.assign(r.moves[1].samples[3],bad));
    assert.equal(result.status,"FAIL");
    assert.equal(result.checks.switching.firstUnsafeMs,270);
  }
});
test("an interrupted or undersampled switch cannot establish a pass", () => {
  for (const edit of [r => r.moves.splice(0,2), r => r.moves[2].confirmed = false,
    r => r.moves[0].samples.splice(2), r => r.moves[2].local = true,
    r => r.cleanup.focus = false, r => r.blocked = "Interrupted"]) {
    assert.equal(run(edit).status,"INCONCLUSIVE");
  }
});
test("distinguishes tray and app collisions from unavailable measurements", () => {
  assert.equal(run(r => r.stages[1].trayStart = 1799).checks.tray.status,"FAIL");
  assert.equal(run(r => r.stages[1].left = 439).checks.menu.status,"FAIL");
  assert.equal(run(r => delete r.stages[1].menuEnd).status,"INCONCLUSIVE");
  assert.equal(run(r => r.stages[0].icons = 0).status,"INCONCLUSIVE");
  assert.equal(run(r => r.stages[0].controls--).status,"INCONCLUSIVE");
});
test("fullscreen must be display-specific and honor reveal, retreat and exit", () => {
  for (const name of ["remoteFull","remoteExit","rest","edge","away","exit"]) {
    const result = run(r => {
      const s = r.stages.find(s => s.name === name);
      s.count = s.count ? 0 : 1;
    });
    assert.equal(result.checks.fullscreen.status,"FAIL");
  }
  assert.equal(run(r => r.stages.pop()).status,"INCONCLUSIVE");
});
test("verifies the overflow announcement, exact rows, search, freeze and dismissal", () => {
  for (const change of [{rows:9},{label:false},{search:false},{closed:false},{frozen:false}]) {
    assert.equal(run(r => Object.assign(r.overflow,change)).checks.overflow.status,"FAIL");
  }
  assert.equal(run(r => delete r.overflow).status,"INCONCLUSIVE");
});
test("a confirmed failure survives unrelated missing evidence", () => {
  assert.equal(run(r => { r.moves = []; r.overflow.rows = 0; }).status,"FAIL");
  assert.equal(assess({blocked:"No Accessibility",stages:[],moves:[]},"onDemand").status,"INCONCLUSIVE");
});

test("remote Space change can lose the left lane even when all ordinary focus switches pass", () => {
  const result = run(r => {
    for (const s of r.stages.filter(s => ["remoteFull","remoteExit"].includes(s.name))) {
      Object.assign(s,{left:1282,right:1919,count:6,controls:6,sessions:4,trayStart:2013});
    }
  });
  assert.equal(result.status,"FAIL");
  assert.equal(result.checks.fullscreen.status,"PASS");
  assert.equal(result.checks.switching.status,"FAIL");
  assert.deepEqual(result.checks.switching.rightStages,["remoteFull","remoteExit"]);
  assert.equal(result.checks.switching.rightOnlySamples,0);
});

test("a cached tray position alone cannot prove a collision during a switch", () => {
  function crossing(extra) {
    return run(r => Object.assign(r.moves[5].samples[1], {pastPreviousEdge:true}, extra)).checks.tray;
  }
  assert.equal(crossing({}).status,"INCONCLUSIVE");
  assert.equal(crossing({liveGap:-1}).status,"FAIL");
  assert.equal(crossing({liveGap:0}).status,"PASS");
});

test("remote fullscreen cannot briefly collapse the lane and then recover before settling", () => {
  for (const key of ["remoteEntrySamples", "remoteExitSamples"]) {
    const result = run(r => Object.assign(r[key][3], {left:1282, count:6}));
    assert.equal(result.checks.switching.rightOnlySamples, 1);
    assert.equal(result.status, "FAIL");
    assert.equal(run(r => delete r[key]).status, "INCONCLUSIVE");
  }
});
