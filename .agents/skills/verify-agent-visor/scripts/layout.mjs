import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export function probe(helper, doctor, target) {
  const temp = mkdtempSync(join(tmpdir(), "visor-layout-"));
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90000 };
  try {
    const args = [join(import.meta.dirname, "layout.swift"), String(helper), doctor ? "doctor" : "drive", String(target)];
    if (!doctor) {
      for (const name of ["AV", "BV"]) {
        const contents = join(temp, name + ".app/Contents");
        mkdirSync(join(contents, "MacOS"), { recursive: true });
        writeFileSync(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleName</key><string>${name}</string>
<key>CFBundleExecutable</key><string>${name}</string><key>CFBundleIdentifier</key>
<string>local.agentvisor.layout.${name}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
        const bin = join(contents, "MacOS", name);
        if (name === "AV") execFileSync("/usr/bin/swiftc", [join(import.meta.dirname, "layout-window.swift"), "-o", bin], options);
        else copyFileSync(args.at(-1), bin);
        args.push(bin);
      }
    }
    return JSON.parse(execFileSync("/usr/bin/swift", args, options));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Explicitly retain negative samples, even if the next half-second refresh recovers.
function check(failure, missing, evidence = {}) {
  return { status: failure ? "FAIL" : missing ? "INCONCLUSIVE" : "PASS",
    ...(failure || missing ? { reason: failure || missing } : {}), ...evidence };
}

export function assess(observation, policy) {
  const { stages, moves, width, overflow, cleanup } = observation;
  const at = name => stages.find(s => s.name === name);
  const short = at("short"), wide = at("wide"), restore = at("restore");
  const menus = [short, wide, restore].filter(Boolean);
  const unsafe = s => s.outside || s.overlap;
  const rightOnly = s => s.count && s.left >= width / 2;
  const visible = stages.filter(s => s.count);
  const gaps = visible.filter(s => Number.isFinite(s.trayStart)).map(s => s.trayStart - s.right);
  const measured = menus.filter(s => Number.isFinite(s.menuEnd));
  const checks = {};
  checks.menu = check(
    stages.some(unsafe) ? "Panel outside the selected bar or intersecting another panel" :
    menus.some(s => !s.count) ? "Pills disappeared during a menu change" :
    measured.some(s => s.left < s.menuEnd) ? "Pills overlap the app menu" :
    short?.sessions && rightOnly(short) && short.menuEnd + 180 < width / 2 ? "Short menu lost the left lane" : null,
    measured.length !== 3 || wide.menuEnd <= short.menuEnd || restore.menuEnd !== short.menuEnd ?
      "Need confirmed short, wider and restored menu bounds" :
    visible.some(s => s.controls !== s.count || !s.sessions) ? "Could not match session controls to panels" : null,
    { gaps: measured.map(s => s.left - s.menuEnd) });
  const { remoteEntrySamples = [], remoteExitSamples = [] } = observation;
  const samples = moves.filter(m => m.confirmed).flatMap(m => m.samples)
    .concat(remoteEntrySamples, remoteExitSamples);
  const crossings = samples.filter(s => s.pastPreviousEdge);
  const live = crossings.map(s => s.liveGap).filter(Number.isFinite);
  checks.tray = check(
    [...gaps, ...live].some(g => g < 0) && "Pills overlap a tray icon",
    !gaps.length || menus.length !== 3 || menus.some(s => !s.icons) ? "Tray boundary missing on the selected display" :
    live.length < crossings.length && "Transient crossing without simultaneous tray measurement",
    { measured: gaps.length, visible: visible.length, minimumGap: gaps.length ? Math.min(...gaps) : null,
      crossings: crossings.length, liveReadings: live.length, minimumLiveGap: live.length ? Math.min(...live) : null });

  const settled = stages.filter(s => ["switch", "remoteFull", "remoteExit"].includes(s.name));
  const all = [...samples, ...settled];
  const bad = all.filter(s => unsafe(s) || !s.count || rightOnly(s));
  const rightStages = settled.filter(rightOnly).map(s => s.name);
  checks.switching = check(
    rightStages.length ? "Left lane lost during " + rightStages.join(", ") :
    bad.length && "Pills disappeared, crossed bounds, overlapped or shifted entirely right",
    moves.length < 6 || moves.length % 2 || moves.some((m, i) =>
      !m.confirmed || m.local !== Boolean(i % 2) || m.samples.length < 10 ||
      m.samples.at(-1).ms - m.samples[0].ms < 1500) || settled.length < moves.length ?
      "Need at least three complete focus round trips on two displays" :
    remoteEntrySamples.length < 10 || remoteExitSamples.length < 10 ? "Missing remote fullscreen samples" : null,
    { confirmed: moves.filter(m => m.confirmed).length, samples: samples.length,
      remoteEntry: remoteEntrySamples.length, remoteExit: remoteExitSamples.length,
      rightStages, rightOnlySamples: samples.filter(rightOnly).length,
      intersectingSamples: samples.filter(s => s.overlap).length,
      unsafeSamples: bad.length, firstUnsafeMs: bad.length ? Math.min(...bad.map(s => s.ms)) : undefined });
  checks.overflow = check(overflow?.count != null && (
    !overflow.label || overflow.count <= 0 ? "Invalid +N announcement" :
    !overflow.search || !overflow.closed ? "Overflow failed to open or close" :
    overflow.rows !== overflow.count ? "Overflow rows disagree with +N" :
    !overflow.frozen ? "Layout changed while overflow was open" : null),
    overflow?.count == null && "Need a visible +N control");
  const expected = { remoteFull: true, remoteExit: true, rest: policy === "alwaysShow",
    edge: policy !== "alwaysHide", away: policy === "alwaysShow", exit: true };
  const mismatches = Object.entries(expected).filter(([name, show]) => at(name) && Boolean(at(name).count) !== show);
  checks.fullscreen = check(mismatches.length && "Unexpected visibility at " + mismatches.map(([name]) => name).join(", "),
    Object.keys(expected).some(name => !at(name)) && "Need confirmed fullscreen entry and exit on each screen");
  checks.cleanup = check(null, (!cleanup?.focus || !cleanup.windows || !cleanup.pointer) && "Check focus, test windows and pointer");
  const failed = Object.keys(checks).filter(key => checks[key].status === "FAIL");
  const missing = Object.keys(checks).filter(key => checks[key].status === "INCONCLUSIVE");
  const status = failed.length ? "FAIL" : observation.blocked || missing.length ? "INCONCLUSIVE" : "PASS";
  const reason = failed.length ? "Mismatch in " + failed.join(", ") :
    observation.blocked || (missing.length ? "Missing evidence for " + missing.join(", ") : "Verified menu, switching, tray, fullscreen and overflow");
  return { status, reason, checks, observation };
}

export function layout({helper, target, policy}, doctor) {
  if (!Number.isInteger(target) || !["onDemand","alwaysShow","alwaysHide"].includes(policy)) {
    return {status: "INCONCLUSIVE", reason: "Need a specific display and known fullscreen policy"};
  }
  const observation = probe(helper, doctor, target);
  if (!doctor) return assess(observation, policy);
  const reason = observation.blocked || (observation.displays < 2 && "Need two independent displays") ||
    (!observation.stages[0]?.icons && "Need readable tray icons on selected display");
  return {status: reason ? "INCONCLUSIVE" : "READY", reason: reason || "Visible pills, two displays and tray available", observation};
}
