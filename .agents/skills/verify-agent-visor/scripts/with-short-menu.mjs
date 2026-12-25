#!/usr/bin/env node
// Optional interactive launcher for crowded displays. Keep all real apps unchanged.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
const root = mkdtempSync(join(tmpdir(), "visor-menu-"));
const contents = join(root, "AV.app/Contents");
const bin = join(contents, "MacOS/AV");
const here = import.meta.dirname;
let app;
try {
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  writeFileSync(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleName</key><string>AV</string>
<key>CFBundleExecutable</key><string>AV</string><key>CFBundleIdentifier</key>
<string>local.agentvisor.verification.menu</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  execFileSync("/usr/bin/swiftc", [join(here,"short-menu.swift"), "-o", bin]);
  app = spawn(bin, [], { stdio: ["pipe","ignore","inherit"] });
  await delay(1600);
  if (app.exitCode !== null) throw new Error("Could not start the temporary menu");
  const check = spawn(process.execPath, [join(here,"verify.mjs"),"navigation",...process.argv.slice(2)], {stdio:"inherit"});
  const [code] = await once(check, "exit");
  process.exitCode = code ?? 2;
} finally {
  if (app && app.exitCode === null && !app.signalCode) {
    const done = once(app,"exit");
    app.stdin.end();
    const timer = setTimeout(() => app.kill(), 3000);
    await done;
    clearTimeout(timer);
  }
  rmSync(root, { recursive: true });
}
