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
    width: 720,
    height: 640,
    frame: false,
    webPreferences: {
      additionalArguments: [`--agent-visor-daemon=${server.url}`, "--agent-visor-view=switcher"],
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.resolve(directory, "../dist/preload.cjs"),
      sandbox: true,
    },
  });
  const js = (source) => window.webContents.executeJavaScript(source);
  const row = (title) => `document.querySelector('[role="option"][aria-label^=${JSON.stringify(`${title},`)}]')`;

  try {
    await window.loadFile(path.resolve(directory, "../../app/dist/index.html"));
    await waitFor(window, `Boolean(${row("Current owner")})`);
    await waitFor(window, `Boolean(${row("Saved Ghostty resume")}) && !${row("Saved Herdr read-only")} && !${row("Saved Locate folder")}`);
    const ownerLabel = await js(`${row("Current owner")}.getAttribute('aria-label')`);
    assert(ownerLabel.includes("Open in Codex") && ownerLabel.includes(fixtureRoot),
      "real repository rows keep the owner route and the full working directory");

    await js(`(() => {
      const input = document.querySelector('[aria-label="Search sessions"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'row-ui');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="3 search results"]'))`);
    // Real key gestures reach the switcher through the focused search field.
    for (let step = 0; step < 3 && !(await state(window)).cursor?.startsWith("Saved Ghostty resume,"); step += 1) {
      await sendKeyGesture(window, "Down");
    }
    const beforeMenu = await state(window);
    assert(beforeMenu.cursor?.startsWith("Saved Ghostty resume,"), `↓ reaches the Saved row (${beforeMenu.cursor})`);
    assert(beforeMenu.footer.includes("⇧↩Resume") && !beforeMenu.footer.includes("Open in"),
      `a Saved row offers Resume, not a dead Open target (${beforeMenu.footer})`);

    await sendKeyGesture(window, "K", ["meta"]);
    await waitFor(window, `Boolean(document.querySelector('[role="menu"]'))`);
    const menu = await js(`[...document.querySelectorAll('[role="menuitem"]')].map((item) => item.getAttribute('aria-label'))`);
    assert(JSON.stringify(menu) === JSON.stringify(["Resume in Ghostty", "Remove from Agent Visor"]),
      `⌘K lists only the real row's eligible actions (${menu})`);
    await sendKeyGesture(window, "Down");
    const inMenu = await state(window);
    assert(inMenu.cursor === beforeMenu.cursor && inMenu.query === beforeMenu.query,
      "arrows move within the open menu, not the result list");

    currentOwnerTitle = "Current owner updated";
    await repository.refresh();
    await waitFor(window, `Boolean(${row("Current owner updated")})`);
    assert(await js(`document.querySelector('[role="menu"]')?.getAttribute('aria-label')`) === "Actions for Saved Ghostty resume",
      "a background refresh keeps the open menu on its session");
    await sendKeyGesture(window, "Escape");
    await waitFor(window, `!document.querySelector('[role="menu"]')`);
    const afterMenu = await state(window);
    assert(afterMenu.query === "row-ui" && afterMenu.cursor === beforeMenu.cursor,
      "Esc closes the menu and keeps the query and cursor");

    // A temporary route loss hides the Current row; the cursor stays on its session.
    currentOwnerOpen = false;
    await repository.refresh();
    await waitUntil(() => repository.current().sessions.find(({ id }) => id === "current-owner")?.canOpenOwner === false);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="2 search results"]'))`);
    assert(!await js(`Boolean(${row("Current owner updated")})`), "route loss removes the ordinary Current row");
    assert((await state(window)).cursor === beforeMenu.cursor, "route loss keeps the cursor on its session");
    currentOwnerOpen = true;
    await repository.refresh();
    await waitFor(window, `Boolean(document.querySelector('[aria-label="3 search results"]'))`);
    assert(repository.current().sessions.some(({ id, canOpenOwner }) => id === "current-owner" && canOpenOwner),
      "background discovery restores the exact owner route without a replacement record");

    // High content scale keeps rows readable and the menu inside the switcher.
    for (let index = 0; index < 15; index += 1) await sendKeyGesture(window, "Plus", ["meta"], 0);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await sendKeyGesture(window, "K", ["meta"]);
    await waitFor(window, `Boolean(document.querySelector('[role="menu"]'))`);
    const scaled = await js(`(() => {
      const root = document.getElementById('switcher-root').getBoundingClientRect();
      const menu = document.querySelector('[role="menu"]').getBoundingClientRect();
      return {
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        rowHeight: ${row("Saved Ghostty resume")}.getBoundingClientRect().height,
        menuInside: menu.top >= root.top - 1 && menu.bottom <= root.bottom + 1 && menu.left >= root.left - 1,
      };
    })()`);
    assert(!scaled.horizontalOverflow && scaled.rowHeight >= 100 && scaled.menuInside,
      `rows and the action menu stay readable and contained at high scale (${JSON.stringify(scaled)})`);
    await sendKeyGesture(window, "Escape");
    await sendKeyGesture(window, "0", ["meta"]);

    // ⌘K → Remove changes only Agent Visor's retained history.
    await sendKeyGesture(window, "K", ["meta"]);
    await waitFor(window, `Boolean(document.querySelector('[role="menu"]'))`);
    await sendKeyGesture(window, "Down");
    await sendKeyGesture(window, "Return");
    await waitFor(window, `!${row("Saved Ghostty resume")}`);
    assert(!repository.historyPage().sessions.some(({ id }) => id === "saved-ghostty"),
      "repository readback confirms Remove affects only Agent Visor retained history");
    assert(!repository.historyPage().sessions.some(({ id }) => id === "saved-herdr" || id === "saved-repair"),
      "transcript-only and explanation-only rows stay excluded from retained pages");

    console.log("Session-row repository PASS: real repository rows, ⌘K actions, background refresh, route loss and high scale.");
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

async function sendKeyGesture(window, keyCode, modifiers = [], settle = 75) {
  // Input events reach a hidden window only once its contents have focus.
  if (!window.webContents.isFocused()) window.webContents.focus();
  await window.webContents.executeJavaScript(`document.activeElement === document.body && document.querySelector('[aria-label="Search sessions"]')?.focus(); true`);
  window.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  if (settle) await new Promise((resolve) => setTimeout(resolve, settle));
}

async function waitUntil(predicate, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for the fixture state.");
}

async function state(window) {
  return window.webContents.executeJavaScript(`(() => ({
    query: document.querySelector('[aria-label="Search sessions"]')?.value,
    cursor: document.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('aria-label'),
    footer: document.querySelector('[aria-label="Settings"]')?.parentElement?.textContent ?? '',
  }))()`);
}

async function waitFor(window, expression, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${expression}`);
}
