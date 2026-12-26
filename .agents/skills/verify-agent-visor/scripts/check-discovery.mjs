#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { compare } from "./discovery.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { annotation, displayTitle, providers, query } from "./providers.mjs";

const session = { id: "private-id", title: "Private title", cwd: "/private/project", project: "project" };
const item = (key, row = session) => ({
  uid: row.id, arg: row.id, title: row.title,
  subtitle: ["Recent", providers[key].source, row.project, "Open " + providers[key].owner, row.cwd].filter(Boolean).join(" · "),
});
const pill = { index: 0, titleMatches: true, descriptionMatches: true, visible: true };
for (const key of Object.keys(providers)) {
  test(key + " exact match, redacted evidence", () => {
    const result = compare(key, [session], { items: [item(key)] }, [pill]);
    assert.equal(result.status, "PASS");
    assert.equal(result.matched, 1);
    assert.doesNotMatch(JSON.stringify(result), /private/i);
  });
}

const codex = item("codex");
const second = { ...session, id: "different-id" };
const rules = [
  ["missing", [], "missing"],
  ["duplicate", [codex, codex], "duplicate"],
  ["wrong provider", [item("claude")], "sourceOrOwner"],
  ["wrong owner", [{ ...codex, subtitle: codex.subtitle.replace("Open Codex", "Open Claude") }], "sourceOrOwner"],
  ["wrong navigation ID", [{ ...codex, arg: "other" }], "sourceOrOwner"],
  ["wrong project", [item("codex", { ...session, project: "other" })], "projectOrFolder"],
  ["wrong folder", [item("codex", { ...session, cwd: "/elsewhere/project" })], "projectOrFolder"],
  ["phantom", [codex, item("codex", second)], "unexpected"],
  ["stale visible label", [codex], "pillLabel", [{ ...pill, titleMatches: false }]],
  ["stale spoken label", [codex], "pillLabel", [{ ...pill, descriptionMatches: false }]],
  ["duplicate control", [codex], "duplicatePill", [pill, pill]],
  ["unmatched geometry", [codex], "unmatchedPanel", [{ ...pill, visible: false }]],
];
for (const [name, items, issue, pills = []] of rules) {
  test(name, () => {
    const result = compare("codex", [session], { items }, pills);
    assert.equal(result.status, "FAIL");
    assert.equal(result.issues[issue], 1);
  });
}
test("same titles and count cannot mask a missing session", () => {
  const rows = [session, second];
  const check = items => compare("claude", rows, { items }, []);
  assert.equal(check(rows.map(row => item("claude", row))).status, "PASS");
  assert.deepEqual(check([item("claude"), item("claude")]).issues, { duplicate: 1, missing: 1 });
});
test("untitled Antigravity regression even when the result set is capped", () => {
  const rows = [session, { id: "cli", exclude: "cli" }, { id: "child", exclude: "child" }];
  const items = rows.map(row => item("antigravity", { ...row, title: "Antigravity session" }));
  const result = compare("antigravity", rows, { items, capped: true }, []);
  assert.equal(result.status, "FAIL");
  assert.deepEqual(result.issues, { title: 1, leaked_cli: 1, leaked_child: 1 });
});
test("a workspace-less Antigravity conversation is valid", () => {
  const row = { ...session, project: "", cwd: "" };
  assert.equal(compare("antigravity", [row], { items: [item("antigravity", row)] }, []).status, "PASS");
});
test("archived Claude session is excluded even from visible pills", () => {
  const rows = [session, { ...second, exclude: "archived" }];
  const result = compare("claude", rows, { items: rows.map(row => item("claude", row)) }, [{ ...pill, index: 1 }]);
  assert.deepEqual(result.issues, { leaked_archived: 1, excludedPill: 1 });
});
test("incomplete and empty samples cannot pass", () => {
  assert.equal(compare("codex", [session], { items: [], capped: true }, []).status, "INCONCLUSIVE");
  assert.equal(compare("codex", [], { items: [] }, []).status, "INCONCLUSIVE");
});
test("Antigravity archive flag must come from a field, never quoted text", () => {
  assert.deepEqual(annotation('title:"archived:true" archived:false'), { title: "archived:true", archived: false });
  assert.deepEqual(annotation('title: "test" archived: true archival_status_timestamp:{seconds:1}'),
    { title: "test", archived: true });
  assert.throws(() => annotation('title:"broken'));
  assert.throws(() => annotation("archived:unknown"));
});

test("checkpointed DB fallback never skips a WAL or a concurrent change", t => {
  const dir = mkdtempSync(join(tmpdir(), "av-discovery-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "test.db");
  writeFileSync(file, "");
  const open = (bin, args) => {
    assert.ok(args.includes("-readonly"));
    if (args.at(-2) === file) throw new Error("missing sidecar");
    assert.match(args.at(-2), /mode=ro&immutable=1$/);
    return '[{"count":1}]';
  };
  assert.deepEqual(query(file, "select 1", open), [{ count: 1 }]);
  assert.throws(() => query(file, "select 1", (...args) => {
    const rows = open(...args);
    writeFileSync(file, "changed");
    return rows;
  }));
  writeFileSync(file + "-wal", "pending");
  assert.throws(() => query(file, "select 1", open));
});

test("multiline fallback titles use the first meaningful line and still reject stale titles", () => {
  for (const separator of ["\n", "\r\n", "\r", "\v", "\f", "\u0085", "\u2028", "\u2029"]) {
    const title = displayTitle(` ${separator} first\t line ${separator}private continuation`);
    assert.equal(title, "first line");
    const row = { ...session, title };
    assert.equal(compare("codex", [row], { items: [item("codex", row)] }, []).status, "PASS");
    assert.equal(compare("codex", [row], { items: [codex] }, []).issues.title, 1);
  }
});
