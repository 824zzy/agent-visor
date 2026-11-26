import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain } from "electron";
import { startServer } from "../../server/dist/server.js";
import { fixtureSnapshot } from "../../server/dist/fixture.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const token = "native-services-test-token-000000000000000000000";
const profileRoot = mkdtempSync(path.join(os.tmpdir(), "agent-visor-clean-profile-"));
app.setPath("userData", profileRoot);

void app.whenReady().then(run).then(() => {
  rmSync(profileRoot, { recursive: true, force: true });
  app.exit(0);
}).catch((error) => {
  console.error(error);
  rmSync(profileRoot, { recursive: true, force: true });
  app.exit(1);
});

async function run() {
  let state = {
    type: "native_services_state",
    revision: 1,
    settings: {
      appearance: "dark", contentScale: 1, pillsEnabled: true, menuBarIconEnabled: true,
      pillScreen: { mode: "specific", displayId: 5, name: "DELL P3424WEB" },
      fullScreenPolicy: "onDemand",
      codexUsageGlanceEnabled: true, claudeUsageGlanceEnabled: false,
      copilotUsageGlanceEnabled: true,
      codexHomes: [], ignoredCodexHomes: [],
      notificationSound: "Pop", hotkeyTrigger: "shift", customHotkeyCombo: null,
      sessionShortcutModifierFamily: "optionCommand", editorPreference: "auto",
      observedWindowHours: 42, launchAtLogin: false,
    },
    permissions: { accessibility: "needed", notifications: "not_determined" },
    agents: [
      { id: "claude", name: "Claude Code", available: true, installed: false, control: "toggle" },
      { id: "pi", name: "Pi", available: true, installed: true, control: "automatic" },
    ],
    codexHomes: [{ path: "/Users/test/.codex", status: "running" }],
    pillScreens: [
      { displayId: 1, name: "Built-in Retina Display", isBuiltIn: true, isMain: true },
      { displayId: 7, name: "XZ322QU V3", isBuiltIn: false, isMain: false },
    ],
    update: { status: "idle", currentVersion: "2.7.0" },
  };
  const subscribers = new Set();
  const actions = [];
  const nativeServices = {
    current: () => structuredClone(state),
    subscribe: (listener) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    action: async (message) => {
      actions.push(message);
      if (message.type === "update_settings") {
        state = {
          ...state,
          revision: state.revision + 1,
          settings: { ...state.settings, ...message.patch },
        };
        for (const subscriber of subscribers) subscriber(state);
      } else if (message.type === "set_agent_connection") {
        state = {
          ...state,
          revision: state.revision + 1,
          agents: state.agents.map((agent) => agent.id === message.agent
            ? { ...agent, installed: message.enabled } : agent),
        };
        for (const subscriber of subscribers) subscriber(state);
      }
      return undefined;
    },
  };
  const server = await startServer({ port: 0, token, snapshot: fixtureSnapshot, nativeServices });
  const appearances = [];
  ipcMain.on("app:appearance", (_event, value) => appearances.push(value));
  // The Settings window: same renderer bundle, selected by a preload argument.
  const window = new BrowserWindow({
    show: false,
    width: 640,
    height: 640,
    title: "Agent Visor Settings",
    webPreferences: {
      additionalArguments: [`--agent-visor-daemon=${server.url}`, "--agent-visor-view=settings"],
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.resolve(directory, "../dist/preload.cjs"),
      sandbox: true,
    },
  });

  try {
    await window.loadFile(path.resolve(directory, "../../app/dist/index.html"));
    await waitFor(window, `document.body.textContent.includes('Launch at login')`);
    assert(!await window.webContents.executeJavaScript(`Boolean(document.querySelector('[aria-label="Back to Sessions"]')
      || document.querySelector('[aria-label="Search sessions"]'))`),
    "the Settings window has no Sessions route or Back button");
    await waitUntil(() => appearances.includes("dark"));

    const labels = await window.webContents.executeJavaScript(`[
      'Launch at login, Off', 'Enable for Accessibility',
      'Enable for Notifications', 'Check now for Updates', 'General', 'Appearance',
      'Pills', 'Notifications', 'Agents'
    ].every((label) => Boolean(document.querySelector('[aria-label="' + label + '"]'))
      || document.body.textContent.includes(label))`);
    assert(labels, "settings expose native categories, permissions, and updates");

    assert(await window.webContents.executeJavaScript(`Boolean(document.querySelector('[aria-label="Show menu-bar icon, On"]'))`),
      "General settings expose a menu-bar icon toggle");
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Show menu-bar icon, On"]').click()`);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Show menu-bar icon, Off"]'))`);
    assert(state.settings.menuBarIconEnabled === false && state.settings.pillsEnabled === true
      && state.settings.hotkeyTrigger === "shift", "hiding the launcher preserves pills and the app shortcut");
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Show menu-bar icon, Off"]').click()`);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Show menu-bar icon, On"]'))`);

    await clickButton(window, "Appearance");
    await waitFor(window, `document.body.textContent.includes('Content size')`);
    await clickButton(window, "Light");
    await waitUntil(() => actions.some((message) =>
      message.type === "update_settings" && message.patch.appearance === "light"));
    await waitFor(window, `[...document.querySelectorAll('*')].some((item) =>
      getComputedStyle(item).backgroundColor === 'rgb(239, 241, 245)')`);
    await waitUntil(() => appearances.at(-1) === "light");

    await clickButton(window, "Pills");
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Show session pills, On"]'))`);
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Show Copilot usage (CP), On"]').click()`);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Show Copilot usage (CP), Off"]'))`);
    assert(actions.some((message) => message.type === "update_settings"
      && message.patch.copilotUsageGlanceEnabled === false), "CP has an independent settings toggle");
    assert(state.settings.codexUsageGlanceEnabled === true, "disabling CP preserves Codex usage");
    assert(
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Show session pills, On"]')?.getAttribute('aria-checked') === 'true'`),
      "enabled settings expose the correct accessibility value",
    );
    await waitFor(window, `document.body.textContent.includes('Pill screen')
      && document.body.textContent.includes('Full-screen visibility')`);
    const screenSelection = await window.webContents.executeJavaScript(`Object.fromEntries(
      [...document.querySelectorAll('[role="button"]')]
        .filter((item) => ['XZ322QU V3 (Fallback)', 'DELL P3424WEB (Unavailable)']
          .includes(item.textContent?.trim()))
        .map((item) => [item.textContent.trim(), {
          borderColor: item.style.borderColor, disabled: item.disabled,
        }])
    )`);
    assert(Boolean(screenSelection['XZ322QU V3 (Fallback)']?.borderColor)
      && screenSelection['DELL P3424WEB (Unavailable)']?.disabled === true,
    `disconnected saved screen selects the active external fallback: ${JSON.stringify(screenSelection)}`);
    await clickButton(window, "XZ322QU V3 (Fallback)");
    await waitUntil(() => actions.some((message) => message.type === "update_settings"
      && message.patch.pillScreen?.displayId === 7));
    await clickButton(window, "Always hide");
    await waitUntil(() => actions.some((message) => message.type === "update_settings"
      && message.patch.fullScreenPolicy === "alwaysHide"));
    await clickButton(window, "Notifications");
    await waitFor(window, `document.body.textContent.includes('Sound')`);
    await clickButton(window, "Agents");
    await waitFor(window, `document.body.textContent.includes('Observed session window')`);
    await waitFor(window, `document.body.textContent.includes('Codex Desktop homes')`);
    await fillInput(window, "Codex home path", "/tmp/agent-visor-copilot-fixture");
    await fillInput(window, "Codex home label", "Codex · Copilot");
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Add Codex home"]').click()`);
    await waitUntil(() => actions.some((message) => message.type === "update_settings"
      && message.patch.codexHomes?.[0]?.label === "Codex · Copilot"));
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Rename Codex · Copilot"]'))`);
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Rename Codex · Copilot"]').click()`);
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Label for /tmp/agent-visor-copilot-fixture"]'))`);
    await fillInput(window, "Label for /tmp/agent-visor-copilot-fixture", "Work Copilot");
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Save label for Codex · Copilot"]'))`);
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Save label for Codex · Copilot"]').click()`);
    await waitUntil(() => actions.some((message) => message.type === "update_settings"
      && message.patch.codexHomes?.[0]?.label === "Work Copilot"));
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Remove Work Copilot"]'))`);
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Remove Work Copilot"]').click()`);
    await waitUntil(() => actions.some((message) => message.type === "update_settings"
      && message.patch.ignoredCodexHomes?.includes("/tmp/agent-visor-copilot-fixture")));
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Connect for Claude Code"]').click()`);
    await waitUntil(() => actions.some((message) => message.type === "set_agent_connection"
      && message.agent === "claude" && message.enabled));
    await waitFor(window, `Boolean(document.querySelector('[aria-label="Disconnect for Claude Code"]'))`);
    await clickButton(window, "General");
    await window.webContents.executeJavaScript(`document.querySelector('[aria-label="Enable for Accessibility"]').click()`);
    await waitUntil(() => actions.some((message) =>
      message.type === "native_service_action" && message.action === "request_accessibility"));

    // The minimum window width keeps every category readable without sideways scrolling.
    window.setSize(560, 480);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert(!await window.webContents.executeJavaScript(`document.documentElement.scrollWidth > window.innerWidth`),
      "Settings fits its minimum window width");

    // Navigation: retired and switcher pages are dropped; Check for Updates runs.
    window.webContents.send("app:navigate", { page: "chat", sessionId: fixtureSnapshot.sessions[0]?.id });
    window.webContents.send("app:navigate", { page: "sessions" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert(await window.webContents.executeJavaScript(`document.body.textContent.includes('Launch at login')
      && !document.querySelector('[aria-label="Search sessions"]')`),
    "other navigations leave the Settings window in place");
    window.webContents.send("app:navigate", { page: "settings", checkUpdates: true });
    await waitUntil(() => actions.some((message) =>
      message.type === "native_service_action" && message.action === "check_updates"));

    console.log("Native services accessibility PASS: Settings window, agent connections, navigation, permissions, updates and theme.");
  } finally {
    window.destroy();
    await server.close();
  }
}

function assert(value, message) {
  if (!value) throw new Error(`Native services accessibility failed: ${message}`);
}

async function clickButton(window, label) {
  await window.webContents.executeJavaScript(`[...document.querySelectorAll('[role="button"]')]
    .find((item) => item.textContent?.trim() === ${JSON.stringify(label)})?.click()`);
}

async function fillInput(window, label, value) {
  await window.webContents.executeJavaScript(`(() => {
    const input = document.querySelector('[aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}

async function waitFor(window, expression) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await window.webContents.executeJavaScript(`Boolean(${expression})`)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

async function waitUntil(condition) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for native service action.");
}
