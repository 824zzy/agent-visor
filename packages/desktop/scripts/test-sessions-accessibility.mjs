import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, nativeTheme } from "electron";
import {
  rankSessionResults,
  sessionHasUsableSessionResult,
  sessionPresenceProjection,
} from "../../protocol/dist/index.js";
import { startServer } from "../../server/dist/server.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const profileRoot = mkdtempSync(path.join(os.tmpdir(), "agent-visor-sessions-profile-"));
app.setPath("userData", profileRoot);
const token = "sessions-accessibility-test-token-00000000000000000000";
const now = Date.now();
const observedAt = new Date(now).toISOString();
const baseSessionCount = 159;
const sessions = [
  ...Array.from({ length: baseSessionCount }, (_, index) => ({
    id: `session-${index}`,
    title: `Agent session ${index}`,
    subtitle: index === 0 ? "Managed by Agent Room · Agent is working" : "Accessibility test row",
    managedBy: index === 0 ? "Agent Room" : undefined,
    source: index % 2 ? "Codex" : "Pi",
    sourceProfile: index === 0 ? "fixture-profile" : undefined,
    project: "agent-visor",
    owner: index % 2 ? "Codex" : "Ghostty",
    cwd: "/tmp/agent-visor",
    section: ["needs_you", "ready", "working", "history"][index % 4],
    presence: index === 3
      ? { state: "unknown", evidence: "unavailable", observedAt }
      : index % 4 === 3
        ? { state: "closed", evidence: "authoritative_inventory", observedAt }
        : { state: "open", evidence: index % 4 === 2 ? "runtime" : "frontend", observedAt },
    sessionState: {
      conversation: "open",
      turn: index === 3 || index === 158 ? "unknown" : index % 4 === 0 ? "needs_you" : index % 4 === 1 ? "ready" : "working",
    },
    attentionTier: index % 8 === 1 ? "acknowledged_ready" : undefined,
    updatedAt: new Date(now - index * 60_000).toISOString(),
    canOpenOwner: true,
  })),
  {
    id: "saved-pi-owner", title: "Saved Pi owner route", subtitle: "Transcript preview from Pi",
    source: "Pi", project: "agent-visor", owner: "Ghostty", cwd: "/tmp/agent-visor", section: "history",
    presence: { state: "unknown", evidence: "catalog", observedAt },
    sessionState: { conversation: "unknown", turn: "ready" },
    updatedAt: new Date(now - 2 * 60_000).toISOString(), canOpenOwner: true, ambientEligible: false,
  },
  {
    id: "saved-pi-ownerless", title: "Saved Pi ownerless", subtitle: "Saved transcript from Pi",
    source: "Pi", project: "agent-visor", owner: "Pi", cwd: "/tmp/agent-visor", section: "history",
    presence: { state: "unknown", evidence: "catalog", observedAt },
    sessionState: { conversation: "unknown", turn: "unknown" },
    updatedAt: new Date(now - 3 * 60_000).toISOString(), canOpenOwner: false, ambientEligible: false,
  },
  {
    id: "saved-pi-no-action", title: "Saved Pi no action", subtitle: "Saved transcript without a supported action",
    source: "Pi", project: "agent-visor", owner: "Pi", cwd: "/tmp/agent-visor", section: "history",
    presence: { state: "unknown", evidence: "catalog", observedAt },
    sessionState: { conversation: "unknown", turn: "unknown" },
    updatedAt: new Date(now - 4 * 60_000).toISOString(), canOpenOwner: false, ambientEligible: false,
  },
  {
    id: "unavailable-resume-only", title: "Agent unverified", subtitle: "Detection could not be verified",
    source: "Claude Code", project: "agent-visor", owner: "Ghostty", cwd: "/tmp/agent-visor", section: "history",
    presence: { state: "unknown", evidence: "unavailable", observedAt },
    sessionState: { conversation: "unknown", turn: "ready" },
    resumeState: "uncertain",
    updatedAt: new Date(now - 31 * 60_000).toISOString(), canOpenOwner: false, ambientEligible: true,
  },
];

void app.whenReady()
  .then(run)
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });

async function run() {
  nativeTheme.themeSource = "light";
  const expectedCount = baseSessionCount + 2;
  let snapshot = { type: "session_snapshot", revision: 1, sessions };
  const subscribers = new Set();
  const publish = (next) => {
    snapshot = { ...snapshot, revision: snapshot.revision + 1, ...next };
    for (const subscriber of subscribers) subscriber(snapshot);
  };
  const focused = [];
  const historyCursors = [];
  let acknowledgements = 0;
  const source = {
    current: () => structuredClone(snapshot),
    subscribe: (listener) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    focusSession: async (sessionId) => {
      focused.push(sessionId);
      return "Exact session focus is unavailable.";
    },
    acknowledgeReady: () => { acknowledgements += 1; },
    historyPage: (_query, cursor) => {
      historyCursors.push(cursor);
      return {
        type: "session_history_page", sessions: [], total: 0,
        ...(cursor ? {} : { nextCursor: "100" }),
      };
    },
    resumeSession: async (sessionId) => {
      const reason = "Automatic resume for Herdr isn’t supported yet. Resume this session manually in Herdr.";
      if (sessionId === "eligible-resume") {
        publish({
          sessions: snapshot.sessions.map((session) => session.id === sessionId
            ? { ...session, resumeState: "unavailable", resumeReason: reason }
            : session),
        });
      }
      return { state: "unavailable", sessionId, reason };
    },
  };
  const server = await startServer({ port: 0, token, source });
  const ipc = { hides: [], reveals: 0, settings: 0, heights: [] };
  ipcMain.on("switcher:hide", (_event, reason) => ipc.hides.push(reason));
  ipcMain.on("switcher:reveal", () => { ipc.reveals += 1; });
  ipcMain.on("switcher:resize", (_event, height) => ipc.heights.push(height));
  ipcMain.on("app:open-settings", () => { ipc.settings += 1; });

  const window = new BrowserWindow({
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
  const key = (init) => js(`window.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ bubbles: true, ...init })}))`);
  const type = (value) => js(`(() => {
    const input = document.querySelector('[aria-label="Search sessions"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const selected = () => js(`document.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('aria-label')?.split(',')[0]`);
  const labels = () => js(`[...document.querySelectorAll('[role="option"]')].map((row) => row.getAttribute('aria-label'))`);

  try {
    await window.loadFile(path.resolve(directory, "../../app/dist/index.html"));
    await waitFor(window, `document.querySelectorAll('[role="option"]').length === ${expectedCount}`);

    // Semantics: a labelled combobox controls a listbox of options.
    const semantics = await js(`(() => {
      const input = document.querySelector('[aria-label="Search sessions"]');
      const list = document.querySelector('[role="listbox"]');
      const active = document.querySelector('[role="option"][aria-selected="true"]');
      return {
        role: input?.getAttribute('role'),
        controls: input?.getAttribute('aria-controls'),
        listId: list?.id,
        activeDescendant: input?.getAttribute('aria-activedescendant'),
        activeId: active?.id,
        selectedCount: document.querySelectorAll('[role="option"][aria-selected="true"]').length,
        focusableRows: document.querySelectorAll('[role="option"][tabindex="0"]').length,
      };
    })()`);
    assert(semantics.role === "combobox" && semantics.controls === semantics.listId && semantics.listId,
      `the search field is a combobox controlling the result listbox (${JSON.stringify(semantics)})`);
    assert(semantics.selectedCount === 1 && semantics.activeDescendant === semantics.activeId,
      "exactly one option is selected and announced as the active descendant");
    assert(semantics.focusableRows === 0, "rows stay out of the tab order; the search field keeps focus");

    // Order: the shared ranker decides; the switcher keeps every usable result.
    const expectedOrder = rankSessionResults(
      sessionPresenceProjection(sessions).sessions.filter(sessionHasUsableSessionResult), "",
    ).map(({ title }) => title);
    const renderedOrder = (await labels()).map((label) => label.split(",")[0]);
    assert(JSON.stringify(renderedOrder) === JSON.stringify(expectedOrder),
      "the empty-query order is the shared attention-tier ranking");
    assert(renderedOrder[0] === "Agent session 0" && await selected() === "Agent session 0",
      "the newest Needs you session leads and holds the cursor");
    for (const hidden of ["Saved Pi no action", "Saved Pi ownerless"]) {
      assert(!renderedOrder.includes(hidden), `${hidden} has no supported action and stays hidden`);
    }
    assert(!await js(`document.body.textContent.includes('Retry detection')`), "detection Retry is gone");

    const rowLabel = (title) => js(`document.querySelector('[role="option"][aria-label^=${JSON.stringify(`${title},`)}]')?.getAttribute('aria-label')`);
    const profileLabel = await rowLabel("Agent session 0");
    assert(profileLabel.includes("Pi · fixture-profile") && profileLabel.includes("Open in Ghostty")
      && profileLabel.includes("/tmp/agent-visor") && profileLabel.includes("Managed by Agent Room"),
    "rows expose the source profile, full path, manager and owner action");
    const savedLabel = await rowLabel("Saved Pi owner route");
    assert(savedLabel.includes("Saved") && savedLabel.includes("Open in Ghostty"), "Saved rows keep their exact owner route");
    const dimmed = await js(`(() => {
      const row = document.querySelector('[role="option"][aria-label^="Agent unverified,"]');
      return { disabled: row?.getAttribute('aria-disabled'), label: row?.getAttribute('aria-label'), text: row?.textContent };
    })()`);
    assert(dimmed.disabled === "true" && dimmed.label.includes("Can’t open until Agent Visor can check it")
      && dimmed.text.includes("Can’t open until Agent Visor can check it"),
    `an unavailable row without an owner route is dimmed with an explanation (${JSON.stringify(dimmed)})`);
    const ownerRouted = await js(`document.querySelector('[role="option"][aria-label^="Agent session 3,"]')?.getAttribute('aria-disabled')`);
    assert(ownerRouted !== "true", "an unavailable row with an owner route stays openable");

    // Footer hints follow the selection.
    assert(await js(`document.body.textContent.includes('Open in Ghostty')`), "the footer names the selected owner");

    // A failed open is reported inline and keeps the switcher up.
    await js(`window.alert = () => { window.__alerted = true; }; true`);
    await key({ key: "Enter" });
    await waitFor(window, `[...document.querySelectorAll('[role="alert"]')].some((item) => item.textContent.includes('Exact session focus is unavailable.'))`);
    assert(focused.at(-1) === "session-0", "Enter opens the selected session");
    assert(ipc.hides.length === 0 && ipc.reveals >= 1, "a failed open keeps the switcher visible");
    assert(!await js(`Boolean(window.__alerted)`), "focus errors never use window.alert");
    await key({ key: "2", metaKey: true });
    await waitUntil(() => focused.length === 2);
    assert(focused[1] === sessions.find(({ title }) => title === expectedOrder[1]).id, "⌘2 opens the second visible row");

    // Enter does nothing on a dimmed row.
    await type("unverified");
    await waitFor(window, `document.querySelectorAll('[role="option"]').length === 1`);
    assert(await selected() === "Agent unverified", "a query resets the cursor to the first result");
    await key({ key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert(focused.length === 2 && ipc.hides.length === 0, "Enter does nothing on a row that cannot open");
    assert(await js(`document.body.textContent.includes('⇧↩')`), "a resumable row advertises ⇧↩ Resume");

    // Search ranks title prefixes first and announces its count.
    await type("Agent");
    await waitFor(window, `Boolean(document.querySelector('[aria-label="${expectedCount} search results"]'))`);
    const searched = (await labels()).map((label) => label.split(",")[0]);
    assert(searched.at(-1) === "Saved Pi owner route", "a project-only match ranks after title matches");
    await type("no such session anywhere");
    await waitFor(window, `document.body.textContent.includes('No matching sessions')`);
    await type("Agent");
    await waitFor(window, `document.querySelectorAll('[role="option"]').length === ${expectedCount}`);

    // Keyboard movement, background updates and hover.
    await key({ key: "ArrowDown" });
    await key({ key: "n", ctrlKey: true });
    await key({ key: "p", ctrlKey: true });
    const cursor = await selected();
    assert(cursor === searched[1], `↓, ⌃N and ⌃P move the cursor (${cursor})`);
    publish({ sessions: snapshot.sessions.map((session) => session.id === "session-0" ? { ...session, title: "Agent session updated" } : session) });
    await waitFor(window, `document.body.textContent.includes('Agent session updated')`);
    assert(await selected() === cursor, "background updates keep the cursor on its session");
    await js(`document.querySelector('[role="option"]')?.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }))`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert(await selected() === cursor, "a row sliding under a still pointer does not steal the cursor");
    await js(`window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      document.querySelectorAll('[role="option"]')[2].dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
      true`);
    const hoverTarget = (await labels())[2].split(",")[0];
    await waitFor(window, `document.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('aria-label').startsWith(${JSON.stringify(`${hoverTarget},`)})`);

    // ⌘K opens only the applicable actions; Esc unwinds menu, query, then window.
    await type("unverified");
    await waitFor(window, `document.querySelectorAll('[role="option"]').length === 1`);
    await key({ key: "k", metaKey: true });
    await waitFor(window, `Boolean(document.querySelector('[role="menu"]'))`);
    const menu = await js(`[...document.querySelectorAll('[role="menuitem"]')].map((item) => item.getAttribute('aria-label'))`);
    assert(JSON.stringify(menu) === JSON.stringify(["Retry resume in Ghostty"]), `⌘K lists only Resume here (${menu})`);
    assert(await js(`document.querySelector('[role="menu"]').getAttribute('aria-label') === 'Actions for Agent unverified'`),
      "the action menu names its session");
    await key({ key: "Escape" });
    await waitFor(window, `!document.querySelector('[role="menu"]')`);
    assert(await js(`document.querySelector('[aria-label="Search sessions"]').value`) === "unverified", "Esc first closes the menu");
    await key({ key: "Escape" });
    await waitFor(window, `document.querySelector('[aria-label="Search sessions"]').value === ''`);
    await key({ key: "Escape" });
    await waitUntil(() => ipc.hides.length === 1);
    assert(ipc.hides[0] === "dismiss", "Esc on an empty query dismisses the switcher");

    // Each show selects the previous query and resets the cursor.
    await type("Agent");
    await waitFor(window, `document.querySelectorAll('[role="option"]').length === ${expectedCount}`);
    await key({ key: "ArrowDown" });
    window.webContents.send("app:navigate", { page: "sessions", notice: "The tab opened in Cursor." });
    await waitFor(window, `[...document.querySelectorAll('[role="alert"]')].some((item) => item.textContent === 'The tab opened in Cursor.')`);
    await waitFor(window, `(() => {
      const input = document.querySelector('[aria-label="Search sessions"]');
      return document.activeElement === input && input.selectionStart === 0 && input.selectionEnd === input.value.length;
    })()`);
    const firstRow = (await labels())[0].split(",")[0];
    assert(await selected() === firstRow, `showing the switcher resets the cursor to the first row (${firstRow})`);

    // ⌘, opens Settings; the switcher reports its content height.
    await key({ key: ",", metaKey: true });
    await waitUntil(() => ipc.settings === 1);
    const listHeight = await js(`document.querySelector('[role="listbox"]').getBoundingClientRect().height`);
    assert(listHeight <= 46 * 9 + 12 + 1, `the list scrolls after nine rows (${listHeight})`);
    const rootHeight = await js(`document.getElementById('switcher-root').getBoundingClientRect().height`);
    assert(ipc.heights.length && Math.abs(ipc.heights.at(-1) - rootHeight) <= 1,
      `the switcher sizes its window to its content (${ipc.heights.at(-1)} vs ${rootHeight})`);

    // Saved paging continues from the end of the list.
    await type("");
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Show more Saved"]'))`);
    await js(`document.querySelector('[aria-label="Show more Saved"]').click()`);
    await waitUntil(() => historyCursors.includes("100"));
    await waitFor(window, `!document.querySelector('[aria-label="Show more Saved"]')`);

    // Content scale keeps the query and cursor and never scrolls sideways.
    await type("Agent");
    await waitFor(window, `document.querySelectorAll('[role="option"]').length === ${expectedCount}`);
    const beforeScale = await selected();
    for (let index = 0; index < 15; index += 1) await key({ key: "+", metaKey: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const scaled = await js(`(() => ({
      horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
      query: document.querySelector('[aria-label="Search sessions"]').value,
      rowHeight: document.querySelector('[role="option"]').getBoundingClientRect().height,
    }))()`);
    assert(await selected() === beforeScale && scaled.query === "Agent", "scaling keeps the cursor and query");
    assert(!scaled.horizontalOverflow && scaled.rowHeight >= 100, `250% scaling grows rows without sideways scrolling (${JSON.stringify(scaled)})`);
    await key({ key: "0", metaKey: true });

    // Appearance follows the semantic palette.
    assert(await js(`getComputedStyle(document.getElementById('switcher-root')).backgroundColor === 'rgb(239, 241, 245)'`),
      "light appearance uses the light canvas");
    nativeTheme.themeSource = "dark";
    await waitFor(window, `getComputedStyle(document.getElementById('switcher-root')).backgroundColor === 'rgb(30, 30, 46)'`);

    // Unsupported Resume stays hidden; a rejected Resume does not linger.
    publish({ sessions: [{
      ...sessions[0], id: "unavailable-resume", title: "Agent unavailable resume", source: "Claude Code",
      owner: "Herdr", section: "history", managedBy: undefined,
      presence: { state: "closed", evidence: "authoritative_inventory", observedAt },
      sessionState: { conversation: "archived", turn: "unknown" }, lifecycleStatus: "closed",
      canOpenOwner: false, canRemoveHistory: true, resumeState: "unavailable",
      resumeReason: "Automatic resume for Herdr isn’t supported yet. Resume this session manually in Herdr.",
    }] });
    await type("");
    await waitFor(window, `document.body.textContent.includes('No agent sessions yet')`);
    publish({ sessions: [{
      ...sessions[0], id: "eligible-resume", title: "Agent eligible resume", source: "Claude Code",
      owner: "Herdr", section: "history", managedBy: undefined,
      presence: { state: "closed", evidence: "authoritative_inventory", observedAt },
      sessionState: { conversation: "archived", turn: "unknown" }, lifecycleStatus: "closed",
      canOpenOwner: false, canRemoveHistory: true, resumeState: "eligible",
    }] });
    await waitFor(window, `Boolean(document.querySelector('[role="option"][aria-label^="Agent eligible resume,"]'))`);
    await key({ key: "Enter", shiftKey: true });
    await waitFor(window, `!document.querySelector('[role="option"][aria-label^="Agent eligible resume,"]')`);
    await waitFor(window, `[...document.querySelectorAll('[role="alert"]')].some((item) => item.textContent.includes('Automatic resume for Herdr'))`);
    assert(ipc.hides.length === 1, "a rejected Resume keeps the switcher open with its reason inline");
    assert(acknowledgements === 0, "the switcher never acknowledges Ready by itself");

    console.log("Sessions accessibility PASS: switcher semantics, ranking, keyboard, inline errors, paging, scale and theme.");
  } finally {
    nativeTheme.themeSource = "system";
    window.destroy();
    await server.close();
    rmSync(profileRoot, { recursive: true, force: true });
  }
}

function assert(value, message) {
  if (!value) throw new Error(`Sessions accessibility failed: ${message}`);
}

async function waitFor(window, expression) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await window.webContents.executeJavaScript(`Boolean(${expression})`)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

async function waitUntil(condition) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for Electron IPC action.");
}
