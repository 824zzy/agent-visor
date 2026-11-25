import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, nativeTheme } from "electron";
import { RetainedHistoryStore } from "../../server/dist/retained-history.js";
import { SessionRepository } from "../../server/dist/sessions.js";
import { startServer } from "../../server/dist/server.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const token = "session-row-repository-test-token-000000000000000000";
const profileRoot = mkdtempSync(path.join(os.tmpdir(), "agent-visor-session-row-profile-"));
const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "agent-visor-session-row-data-"));
const observedAt = "2026-10-26T22:00:00.000Z";
const historyPath = path.join(fixtureRoot, "retained-history.json");
const herdrTranscript = path.join(fixtureRoot, "herdr.jsonl");
const ghosttyTranscript = path.join(fixtureRoot, "ghostty.jsonl");
const repairTranscript = path.join(fixtureRoot, "repair.jsonl");
writeFileSync(herdrTranscript, "{\"kind\":\"assistant\",\"text\":\"Herdr transcript fixture\"}\n");
writeFileSync(ghosttyTranscript, "{\"kind\":\"assistant\",\"text\":\"Ghostty transcript fixture\"}\n");
writeFileSync(repairTranscript, "{\"kind\":\"assistant\",\"text\":\"Repair transcript fixture\"}\n");
app.setPath("userData", profileRoot);

void app.whenReady()
  .then(run)
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });

async function run() {
  nativeTheme.themeSource = "light";
  let server;
  let window;
  const history = new RetainedHistoryStore({ path: historyPath, now: () => new Date(observedAt) });
  history.observeMany([
    {
      id: "saved-herdr",
      provider: "codex",
      title: "Saved Herdr read-only",
      subtitle: "Closed terminal conversation",
      project: "row-ui",
      owner: "Herdr",
      host: "Herdr",
      cwd: fixtureRoot,
      transcriptPath: herdrTranscript,
      resumeUnavailableReason: "host_not_supported",
      updatedAt: observedAt,
      observedAt,
      current: false,
    },
    {
      id: "saved-ghostty",
      provider: "codex",
      title: "Saved Ghostty resume",
      subtitle: "Closed terminal conversation",
      project: "row-ui",
      owner: "Ghostty",
      host: "Ghostty",
      cwd: fixtureRoot,
      configHome: fixtureRoot,
      transcriptPath: ghosttyTranscript,
      resume: {
        version: 1,
        provider: "codex_cli",
        host: "Ghostty",
        executableRef: "/bin/sh",
        configRootRef: fixtureRoot,
        profileState: "verified_absent",
        overrideNames: [],
        provenanceObservedAt: observedAt,
      },
      updatedAt: "2026-10-26T21:59:00.000Z",
      observedAt,
      current: false,
    },
    {
      id: "saved-repair",
      provider: "codex",
      title: "Saved Locate folder",
      subtitle: "Closed terminal conversation",
      project: "row-ui",
      owner: "Ghostty",
      host: "Ghostty",
      cwd: path.join(fixtureRoot, "missing-project"),
      transcriptPath: repairTranscript,
      resumeUnavailableReason: "missing_working_directory",
      updatedAt: "2026-10-26T21:58:00.000Z",
      observedAt,
      current: false,
    },
  ]);
  history.closeMissing(new Set(), "codex");

  let currentOwnerTitle = "Current owner";
  let currentOwnerOpen = true;
  const discoveredSessions = () => [
    {
      id: "current-owner",
      provider: "codex",
      title: currentOwnerTitle,
      subtitle: "Provider is ready",
      project: "row-ui",
      cwd: fixtureRoot,
      owner: "Codex",
      section: "ready",
      updatedAt: "2026-10-26T22:01:00.000Z",
      canOpenOwner: currentOwnerOpen,
      transcriptPath: ghosttyTranscript,
      presence: {
        state: currentOwnerOpen ? "open" : "unknown",
        evidence: currentOwnerOpen ? "frontend" : "unavailable",
        observedAt,
      },
      conversationState: currentOwnerOpen ? "open" : "unknown",
      turnState: "ready",
    },
    {
      id: "current-owner-only",
      provider: "codex",
      title: "Current owner only",
      subtitle: "Source route only",
      project: "row-ui",
      cwd: fixtureRoot,
      owner: "Codex",
      section: "working",
      updatedAt: "2026-10-26T22:00:30.000Z",
      canOpenOwner: true,
      presence: { state: "open", evidence: "frontend", observedAt },
      conversationState: "open",
      turnState: "working",
    },
  ];
  const provider = {
    id: "codex",
    discover: async () => discoveredSessions(),
    resolve: async (sessionID) => discoveredSessions().find(({ id }) => id === sessionID),
    historyLifetime: async () => "open",
    validateWorkingDirectory: async (_record, cwd) => ({ state: "valid", cwd }),
  };
  const repository = new SessionRepository([provider], {
    retainedHistoryPath: historyPath,
    now: () => new Date(observedAt),
  });
  await repository.refresh();
  server = await startServer({ port: 0, token, source: repository });
  window = new BrowserWindow({
    show: false,
    width: 1_040,
    height: 760,
    titleBarStyle: "hiddenInset",
    webPreferences: {
      additionalArguments: [`--agent-visor-daemon=${server.url}`],
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.resolve(directory, "../dist/preload.cjs"),
      sandbox: true,
    },
  });

  try {
    await window.loadFile(path.resolve(directory, "../../app/dist/index.html"));
    await waitFor(window, `Boolean(document.querySelector('[aria-label^="Current owner,"]'))`);
    await waitFor(window, `Boolean(document.querySelector('[aria-label^="Saved Ghostty resume,"]')) && !document.querySelector('[aria-label^="Saved Herdr read-only,"]') && !document.querySelector('[aria-label^="Saved Locate folder,"]')`);

    const initial = await window.webContents.executeJavaScript(`(() => {
      const herdr = document.querySelector('[aria-label^="Saved Herdr read-only,"]');
      const ghostty = document.querySelector('[aria-label^="Saved Ghostty resume,"]');
      const repair = document.querySelector('[aria-label^="Saved Locate folder,"]');
      const owner = document.querySelector('[aria-label^="Current owner,"]');
      const ghosttyRow = ghostty?.closest('[id^="session-row-"]');
      const repairRow = repair?.closest('[id^="session-row-"]');
      const ownerRow = owner?.closest('[id^="session-row-"]');
      return {
        herdrPrimary: herdr?.getAttribute('aria-label'),
        ghosttyResume: ghosttyRow?.querySelector('[aria-label^="Resume Saved Ghostty resume in Ghostty"]')?.getAttribute('aria-label'),
        repairMore: repairRow?.querySelector('[aria-label="More actions for Saved Locate folder"]')?.getAttribute('aria-label'),
        ownerMore: ownerRow?.querySelector('[aria-label^="More actions for Current owner"]')?.getAttribute('aria-label'),
        ownerSource: owner?.getAttribute('aria-label'),
        moreCount: document.querySelectorAll('[aria-label^="More actions for"]').length,
      };
    })()`);
    assert(!initial.herdrPrimary && !initial.repairMore,
      "real retained rows without Open, Resume or current attention stay hidden");
    assert(initial.ghosttyResume,
      "real retained Ghostty rows keep explicit Resume in the source slot");
    assert(!initial.ownerMore,
      "real repository rows reserve More only for secondary work");
    assert(initial.ownerSource?.includes("Open in Codex") && initial.ownerSource?.includes(fixtureRoot)
      && initial.moreCount === 1,
      "real repository rows preserve source identity, full cwd context and More for eligible retained actions");

    await window.webContents.sendInputEvent({ type: "mouseMove", x: 2, y: 2 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const resumeBounds = await window.webContents.executeJavaScript(`(() => {
      const row = document.querySelector('[aria-label^="Saved Ghostty resume,"]')?.closest('[id^="session-row-"]');
      const resume = row?.querySelector('[aria-label^="Resume Saved Ghostty resume in Ghostty"]');
      const rect = resume?.getBoundingClientRect();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
    })()`);
    const resumeBefore = await window.webContents.executeJavaScript(`(() => {
      const primary = document.querySelector('[aria-label^="Saved Ghostty resume,"]');
      return primary ? getComputedStyle(primary).backgroundColor : undefined;
    })()`);
    if (resumeBounds) {
      await window.webContents.sendInputEvent({ type: "mouseMove", x: Math.round(resumeBounds.x), y: Math.round(resumeBounds.y) });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const resumeAfter = await window.webContents.executeJavaScript(`(() => {
      const primary = document.querySelector('[aria-label^="Saved Ghostty resume,"]');
      return primary ? getComputedStyle(primary).backgroundColor : undefined;
    })()`);
    const resumeHover = { before: resumeBefore, after: resumeAfter };
    assert(resumeHover.before === resumeHover.after,
      `Resume hover stays source-local instead of highlighting the primary target (${JSON.stringify(resumeHover)})`);

    await window.webContents.executeJavaScript(`(() => {
      const input = document.querySelector('[aria-label="Search sessions"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'row-ui');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="3 search results"]'))`);
    await sendKeyGesture(window, "ARROWDOWN");
    const beforeMore = await browserState(window);

    await window.webContents.executeJavaScript(
      `document.querySelector('[aria-label="More actions for Saved Ghostty resume"]')?.focus()`,
    );
    await sendKeyGesture(window, "ENTER");
    await waitFor(window, `Boolean(document.querySelector('[role="menu"]'))`);
    assert(await window.webContents.executeJavaScript(
      `document.querySelector('[aria-label="More actions for Saved Ghostty resume"]')?.getAttribute('aria-expanded') === 'true'`,
    ), "a real Enter keydown/keyup gesture opens More exactly once");
    await sendKeyGesture(window, "ARROWDOWN");
    const afterArrow = await browserState(window);
    assert(afterArrow.cursor === beforeMore.cursor
      && afterArrow.query === beforeMore.query
      && afterArrow.scrollTop === beforeMore.scrollTop
      && afterArrow.rowLabel === beforeMore.rowLabel,
    `More interaction keys do not move the browser state (${JSON.stringify({ beforeMore, afterArrow })})`);
    const ghosttyMenu = await window.webContents.executeJavaScript(`(() => {
      const row = document.querySelector('[aria-label^="Saved Ghostty resume,"]')?.closest('[id^="session-row-"]');
      const menu = row?.querySelector('[role="menu"]');
      return {
        remove: Boolean(menu?.querySelector('[aria-label="Remove Saved Ghostty resume from Agent Visor"]')),
        source: row?.querySelector('[aria-label^="Open in"]') === null,
      };
    })()`);
    assert(ghosttyMenu.remove && ghosttyMenu.source,
      "real retained More keeps the exact eligible Remove action without a dead Open target");
    const defaultMenuGeometry = await window.webContents.executeJavaScript(`(() => {
      const menu = document.querySelector('[aria-label="More actions for Saved Ghostty resume menu"]');
      const button = document.querySelector('[aria-label="More actions for Saved Ghostty resume"]');
      const scroller = [...document.querySelectorAll('*')].find((item) => {
        const style = getComputedStyle(item);
        return style.overflowY === 'auto' || style.overflowY === 'scroll';
      });
      const menuRect = menu?.getBoundingClientRect();
      const menuStyle = menu ? getComputedStyle(menu) : undefined;
      const buttonRect = button?.getBoundingClientRect();
      const clipRect = scroller?.getBoundingClientRect();
      return {
        menuTop: menuRect?.top,
        menuBottom: menuRect?.bottom,
        clipTop: clipRect?.top,
        clipBottom: clipRect?.bottom,
        buttonTop: buttonRect?.top,
        buttonBottom: buttonRect?.bottom,
        cssTop: menuStyle?.top,
        cssBottom: menuStyle?.bottom,
        cssPosition: menuStyle?.position,
        cssMaxHeight: menuStyle?.maxHeight,
        remove: Boolean(menu?.querySelector('[aria-label="Remove Saved Ghostty resume from Agent Visor"]')),
      };
    })()`);
    assert(defaultMenuGeometry.remove
      && defaultMenuGeometry.menuTop >= defaultMenuGeometry.clipTop - 1
      && defaultMenuGeometry.menuBottom <= defaultMenuGeometry.clipBottom + 1,
    `default More placement stays within the Sessions viewport (${JSON.stringify(defaultMenuGeometry)})`);
    currentOwnerTitle = "Current owner updated";
    await repository.refresh();
    await waitFor(window, `Boolean(document.querySelector('[aria-label^="Current owner updated,"]'))`);
    const afterBackground = await window.webContents.executeJavaScript(`(() => {
      const row = document.querySelector('[aria-label^="Saved Ghostty resume,"]')?.closest('[id^="session-row-"]');
      return {
        rowID: row?.id,
        menu: row?.querySelector('[role="menu"]')?.getAttribute('aria-label'),
      };
    })()`);
    assert(afterBackground.rowID === "session-row-saved-ghostty"
      && afterBackground.menu === "More actions for Saved Ghostty resume menu"
      && repository.current().sessions.some(({ id, title }) => id === "current-owner" && title === "Current owner updated"),
    "background refresh preserves the open More identity and does not retarget its conversation");
    await sendKeyGesture(window, "ESCAPE");
    await waitFor(window, `!document.querySelector('[role="menu"]')`);
    const afterMore = await browserState(window);
    assert(afterMore.query === beforeMore.query
      && afterMore.cursor === beforeMore.cursor
      && afterMore.scrollTop === beforeMore.scrollTop
      && afterMore.rowLabel === beforeMore.rowLabel,
    `opening and dismissing More preserves query, cursor, viewport and attention identity (${JSON.stringify({ beforeMore, afterMore })})`);
    const beforeRouteLoss = await browserState(window);

    // A temporary route loss hides the ordinary Current row while the
    // repository keeps its canonical record. All interaction stays in the
    // isolated fixture webContents; the BrowserWindow remains hidden.
    currentOwnerOpen = false;
    await repository.refresh();
    await waitUntil(() => repository.current().sessions.find(({ id }) => id === "current-owner")?.canOpenOwner === false);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="2 search results"]'))`);
    const afterRouteLoss = await browserState(window);
    assert(!await window.webContents.executeJavaScript(`Boolean(document.querySelector('[aria-label^="Current owner updated,"]'))`),
      "route loss removes the ordinary Current row while preserving the canonical repository record");
    assert(afterRouteLoss.query === beforeRouteLoss.query
      && afterRouteLoss.cursor === beforeRouteLoss.cursor
      && afterRouteLoss.scrollTop === beforeRouteLoss.scrollTop,
    `route loss preserves search, cursor and viewport (${JSON.stringify({ beforeRouteLoss, afterRouteLoss })})`);

    currentOwnerOpen = true;
    await repository.refresh();
    await waitFor(window, `Boolean(document.querySelector('[aria-label^="Current owner updated,"]'))`);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="3 search results"]'))`);
    assert(repository.current().sessions.some(({ id, canOpenOwner }) => id === "current-owner" && canOpenOwner),
      "background discovery restores the exact owner route without creating a replacement record");

    await window.webContents.executeJavaScript(`{
      for (let index = 0; index < 15; index += 1) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', metaKey: true, bubbles: true }));
      }
    }`);
    window.setSize(960, 680);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const scaled = await window.webContents.executeJavaScript(`(() => {
      const row = document.querySelector('[aria-label^="Saved Ghostty resume,"]')?.closest('[id^="session-row-"]');
      const action = row?.querySelector('[aria-label^="Resume Saved Ghostty resume in Ghostty"]');
      return {
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        rowHeight: row?.getBoundingClientRect().height ?? 0,
        actionHeight: action?.getBoundingClientRect().height ?? 0,
        visibleActionText: action?.firstElementChild?.textContent,
      };
    })()`);
    assert(!scaled.horizontalOverflow && scaled.rowHeight >= 58 && scaled.actionHeight >= 32,
      "real repository rows stay readable and aligned at constrained high content scale");
    assert(scaled.visibleActionText === "Resume Ghostty",
      `high-scale Resume keeps its visible destination: ${JSON.stringify(scaled)}`);
    await window.webContents.executeJavaScript(
      `document.querySelector('[aria-label^="Saved Ghostty resume,"]')?.closest('[id^="session-row-"]')?.scrollIntoView({ block: "end" })`,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const beforeBottomMore = await browserState(window);
    await window.webContents.executeJavaScript(
      `document.querySelector('[aria-label="More actions for Saved Ghostty resume"]')?.focus()`,
    );
    await sendKeyGesture(window, "ENTER");
    await waitFor(window, `Boolean(document.querySelector('[aria-label="More actions for Saved Ghostty resume menu"]'))`);
    const bottomMenuGeometry = await window.webContents.executeJavaScript(`(() => {
      const menu = document.querySelector('[aria-label="More actions for Saved Ghostty resume menu"]');
      const button = document.querySelector('[aria-label="More actions for Saved Ghostty resume"]');
      const row = button?.closest('[id^="session-row-"]');
      const scroller = [...document.querySelectorAll('*')].find((item) => {
        const style = getComputedStyle(item);
        return style.overflowY === 'auto' || style.overflowY === 'scroll';
      });
      const menuRect = menu?.getBoundingClientRect();
      const menuStyle = menu ? getComputedStyle(menu) : undefined;
      const removeAction = menu?.querySelector('[aria-label="Remove Saved Ghostty resume from Agent Visor"]');
      const buttonRect = button?.getBoundingClientRect();
      const rowRect = row?.getBoundingClientRect();
      const clipRect = scroller?.getBoundingClientRect();
      return {
        menuTop: menuRect?.top,
        menuBottom: menuRect?.bottom,
        menuHeight: menuRect?.height,
        buttonTop: buttonRect?.top,
        buttonBottom: buttonRect?.bottom,
        rowTop: rowRect?.top,
        rowBottom: rowRect?.bottom,
        clipTop: clipRect?.top,
        clipBottom: clipRect?.bottom,
        scrollHeight: menu?.scrollHeight,
        clientHeight: menu?.clientHeight,
        cssTop: menuStyle?.top,
        cssBottom: menuStyle?.bottom,
        cssPosition: menuStyle?.position,
        remove: Boolean(removeAction),
      };
    })()`);
    assert(bottomMenuGeometry.remove
      && bottomMenuGeometry.menuTop >= bottomMenuGeometry.clipTop - 1
      && bottomMenuGeometry.menuBottom <= bottomMenuGeometry.clipBottom + 1,
    `high-scale bottom More placement stays within the Sessions viewport (${JSON.stringify(bottomMenuGeometry)})`);
    const afterBottomMore = await browserState(window);
    assert(afterBottomMore.query === beforeBottomMore.query
      && afterBottomMore.cursor === beforeBottomMore.cursor
      && afterBottomMore.scrollTop === beforeBottomMore.scrollTop
      && afterBottomMore.rowLabel === beforeBottomMore.rowLabel,
    `opening bottom More preserves query, cursor, viewport and attention identity (${JSON.stringify({ beforeBottomMore, afterBottomMore })})`);
    await sendKeyGesture(window, "ESCAPE");
    await waitFor(window, `!document.querySelector('[aria-label="More actions for Saved Ghostty resume menu"]')`);

    await window.webContents.executeJavaScript(`{
      for (let index = 0; index < 15; index += 1) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', metaKey: true, bubbles: true }));
      }
    }`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await window.webContents.executeJavaScript(
      `document.querySelector('[aria-label="More actions for Saved Ghostty resume"]')?.focus()`,
    );
    await sendKeyGesture(window, "ENTER");
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Remove Saved Ghostty resume from Agent Visor"]'))`);
    await window.webContents.executeJavaScript(
      `document.querySelector('[aria-label="Remove Saved Ghostty resume from Agent Visor"]')?.focus()`,
    );
    await sendKeyGesture(window, "ENTER");
    await waitFor(window, `!document.querySelector('[aria-label^="Saved Ghostty resume,"]')`);
    assert(!repository.historyPage().sessions.some(({ id }) => id === "saved-ghostty"),
      "real repository readback confirms More Remove affects only Agent Visor retained history");
    assert(!repository.historyPage().sessions.some(({ id }) => id === "saved-herdr")
      && !repository.historyPage().sessions.some(({ id }) => id === "saved-repair"),
    "hidden transcript-only and explanation-only rows remain excluded from visible retained pages");

    console.log("Session-row repository PASS: real repository projection, fixed slots, More effects, and high-scale geometry.");
  } finally {
    nativeTheme.themeSource = "system";
    window.destroy();
    await server.close();
    rmSync(fixtureRoot, { recursive: true, force: true });
    rmSync(profileRoot, { recursive: true, force: true });
  }
}

function assert(value, message) {
  if (!value) throw new Error(`Session-row repository failed: ${message}`);
}

async function sendKeyGesture(window, keyCode) {
  window.webContents.sendInputEvent({ type: "keyDown", keyCode });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode });
  await new Promise((resolve) => setTimeout(resolve, 75));
}

async function waitUntil(predicate, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for the fixture state.");
}

async function browserState(window) {
  return window.webContents.executeJavaScript(`(() => {
    const scroller = [...document.querySelectorAll('*')].find((item) => {
      const style = getComputedStyle(item);
      return style.overflowY === 'auto' || style.overflowY === 'scroll';
    });
    return {
      query: document.querySelector('[aria-label="Search sessions"]')?.value,
      cursor: document.querySelector('[aria-selected="true"]')?.getAttribute('aria-label'),
      scrollTop: scroller?.scrollTop ?? 0,
      rowLabel: document.querySelector('[aria-selected="true"]')?.getAttribute('aria-label'),
    };
  })()`);
}

async function waitFor(window, expression, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${expression}`);
}
