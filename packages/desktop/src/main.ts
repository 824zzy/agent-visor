import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  screen,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import {
  daemonUrlFromReadyMessage,
  electronDataName,
  integrationResourcesPath,
  launchableApplicationBundleId,
  nativeActionFromDaemonMessage,
  nativeEffectFromDaemonMessage,
  ownerApplication,
  productName,
  rendererLocation,
  rendererURLAllowed,
  windowCloseAction,
  type NativeEffect,
} from "./desktop-contract.js";
import { migrateElectronDataDirectory } from "./electron-data-migration.js";
import { runIfSingleInstance } from "./single-instance.js";
import {
  appearanceFromRenderer,
  rendererArguments,
  settingsWindowSize,
  settingsWindowTitle,
  SWITCHER_INITIAL_HEIGHT,
  SWITCHER_WIDTH,
  switcherBounds,
  switcherContentHeight,
  switcherDismissFocus,
  switcherHideReason,
  switcherOpenerAction,
  type RendererView,
} from "./windows.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const rendererBase = process.env.AGENT_VISOR_RENDERER_URL
  ?? path.resolve(directory, "../../app/dist/index.html");
const rendererTrust = rendererLocation(rendererBase);
let daemon: ChildProcess | undefined;
let daemonUrl: string | undefined;
let switcherWindow: BrowserWindow | undefined;
let settingsWindow: Promise<BrowserWindow> | undefined;
let settingsWindowValue: BrowserWindow | undefined;
let switcherHeight = SWITCHER_INITIAL_HEIGHT;
let dismissFocus: ReturnType<typeof switcherDismissFocus> = "none";
/** While a picker the switcher opened is up, its blur must not hide it. */
let switcherPickers = 0;
/** An opener that arrived before the switcher existed. */
let pendingSwitcherShow: { notice?: string } | undefined;
let nativeActionQueue = Promise.resolve();
let quitting = false;

const vibrancy = process.platform === "darwin";
type RepairPathKind = "executable" | "configRoot" | "profile" | "settingsFile" | "workingDirectory";

function isRepairPathKind(value: unknown): value is RepairPathKind {
  return value === "executable" || value === "configRoot"
    || value === "profile" || value === "settingsFile" || value === "workingDirectory";
}

app.setName(productName);
const appDataPath = app.getPath("appData");
const userDataPath = path.join(appDataPath, electronDataName);
const singleInstanceDataPath = path.join(appDataPath, ".agent-visor-single-instance");

app.on("before-quit", () => {
  quitting = true;
  daemon?.kill("SIGTERM");
});
app.on("activate", () => showSwitcher());

/** Accept IPC only from the given window's approved renderer page. */
function trustedSender(event: IpcMainEvent | IpcMainInvokeEvent, window: BrowserWindow | undefined): boolean {
  return Boolean(window && !window.isDestroyed()
    && event.sender === window.webContents
    && rendererTrust
    && event.senderFrame
    && rendererURLAllowed(rendererTrust, event.senderFrame.url));
}
function fromEitherWindow(event: IpcMainEvent): boolean {
  return trustedSender(event, switcherWindow) || trustedSender(event, settingsWindowNow());
}
ipcMain.on("switcher:hide", (event, value: unknown) => {
  const reason = switcherHideReason(value);
  if (reason && trustedSender(event, switcherWindow)) hideSwitcher(reason);
});
ipcMain.on("switcher:reveal", (event) => {
  if (trustedSender(event, switcherWindow) && !switcherWindow!.isVisible()) presentSwitcher();
});
ipcMain.on("switcher:resize", (event, value: unknown) => {
  const height = switcherContentHeight(value);
  if (height === undefined || !trustedSender(event, switcherWindow)) return;
  switcherHeight = height;
  placeSwitcher(screen.getDisplayMatching(switcherWindow!.getBounds()).workArea);
});
ipcMain.on("app:open-settings", (event) => {
  if (fromEitherWindow(event)) openSettings();
});
ipcMain.on("app:appearance", (event, value: unknown) => {
  const appearance = appearanceFromRenderer(value);
  if (appearance && fromEitherWindow(event)) nativeTheme.themeSource = appearance;
});
ipcMain.handle("history:pick-repair-path", async (event, value: unknown) => {
  if (!trustedSender(event, switcherWindow) || !isRepairPathKind(value)) return undefined;
  const properties: Array<"openDirectory" | "openFile"> = [
    value === "configRoot" || value === "workingDirectory" ? "openDirectory" : "openFile",
  ];
  // A sheet would be clipped by the short switcher, so the picker is its own
  // window; the switcher stays up behind it.
  switcherPickers += 1;
  try {
    const result = await dialog.showOpenDialog({ properties });
    return result.canceled ? undefined : result.filePaths[0];
  } finally {
    switcherPickers -= 1;
    if (switcherWindow?.isVisible()) switcherWindow.focus();
  }
});
void runIfSingleInstance(
  async () => {
    // Keep Electron's lock separate from both the stable and staging profile.
    // The directory is fixed across launches, and it is created before the
    // lock request so Electron cannot fall back to its default profile path.
    await mkdir(singleInstanceDataPath, { recursive: true, mode: 0o700 });
    await chmod(singleInstanceDataPath, 0o700);
    app.setPath("userData", singleInstanceDataPath);
    const acquired = app.requestSingleInstanceLock();
    if (acquired) {
      app.on("second-instance", () => showSwitcher());
    }
    return acquired;
  },
  async () => {
    // Electron requires an overridden path to exist. Wait for migration before
    // creating the clean stable directory so a live staging profile can defer
    // safely without leaving an empty stable marker behind.
    const migration = await migrateElectronDataDirectory(appDataPath);
    if (migration.status === "source_live") {
      throw new Error("Agent Visor staging profile is currently in use.");
    }
    await mkdir(userDataPath, { recursive: true, mode: 0o700 });
    await chmod(userDataPath, 0o700);
    app.setPath("userData", userDataPath);
    await app.whenReady();
    // Clear badges left by older builds before waiting for session discovery.
    app.dock?.setBadge("");
    if (migration.status === "migrated") {
      console.info(`Agent Visor data migration completed (${migration.entryCount} entries).`);
    }
    const daemonResult = await startDaemon();
    daemon = daemonResult.process;
    daemonUrl = daemonResult.url;
    const openedAtLogin = app.getLoginItemSettings?.().wasOpenedAtLogin === true;
    switcherWindow = await createSwitcherWindow(daemonResult.url);
    configureApplicationMenu();
    const pending = pendingSwitcherShow;
    pendingSwitcherShow = undefined;
    if (pending || !openedAtLogin) showSwitcher(pending?.notice);
  },
  () => app.quit(),
)
  .catch((error: unknown) => {
    if (error instanceof Error && error.message === "Agent Visor staging profile is currently in use.") {
      console.warn("Agent Visor data migration deferred; quit the older Agent Visor and retry.");
    } else {
      console.warn("Agent Visor data migration failed; staging data was left untouched.");
    }
    console.error(error);
    app.quit();
  });

function windowPreferences(view: RendererView, url: string): Electron.WebPreferences {
  return {
    additionalArguments: rendererArguments(view, url, view === "switcher" && vibrancy),
    backgroundThrottling: view !== "switcher",
    contextIsolation: true,
    nodeIntegration: false,
    preload: path.resolve(directory, "preload.cjs"),
    sandbox: true,
  };
}

async function loadRenderer(window: BrowserWindow): Promise<void> {
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  if (!rendererTrust) throw new Error("The renderer URL is not an approved local location.");
  const location = rendererTrust;
  const blockUnexpectedNavigation = (event: Electron.Event, url: string) => {
    if (!rendererURLAllowed(location, url)) event.preventDefault();
  };
  window.webContents.on("will-navigate", blockUnexpectedNavigation);
  window.webContents.on("will-redirect", blockUnexpectedNavigation);
  if (location.kind === "url") {
    await window.webContents.session.clearCache();
    await window.loadURL(location.value);
  } else {
    await window.loadFile(location.path);
  }
}

/** The quick switcher: a frameless floating panel that is hidden, never closed. */
async function createSwitcherWindow(url: string): Promise<BrowserWindow> {
  const window = new BrowserWindow({
    width: SWITCHER_WIDTH,
    height: switcherHeight,
    show: false,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hiddenInMissionControl: true,
    hasShadow: true,
    roundedCorners: true,
    title: productName,
    ...(vibrancy
      ? { type: "panel", vibrancy: "popover" as const, visualEffectState: "active" as const, backgroundColor: "#00000000" }
      : { backgroundColor: nativeTheme.shouldUseDarkColors ? "#1e1e2e" : "#eff1f5" }),
    webPreferences: windowPreferences("switcher", url),
  });
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  window.setAlwaysOnTop(true, "floating");
  window.on("close", (event) => {
    if (windowCloseAction(quitting) === "close") return;
    event.preventDefault();
    hideSwitcher("dismiss");
  });
  // Like Spotlight, clicking anywhere else puts the switcher away.
  window.on("blur", () => {
    if (switcherPickers === 0 && window.isVisible()) window.hide();
  });
  await loadRenderer(window);
  return window;
}

function placeSwitcher(workArea: Electron.Rectangle): void {
  if (!switcherWindow || switcherWindow.isDestroyed()) return;
  switcherWindow.setBounds(switcherBounds(workArea, switcherHeight));
}

/** Every opener lands here: center on the cursor's display and reset the switcher. */
function showSwitcher(notice?: string): void {
  if (quitting) return;
  if (!switcherWindow || switcherWindow.isDestroyed()) {
    pendingSwitcherShow = { notice: notice ?? pendingSwitcherShow?.notice };
    return;
  }
  if (!switcherWindow.isVisible() || !switcherWindow.isFocused()) {
    const focused = BrowserWindow.getFocusedWindow();
    const settings = settingsWindowNow();
    dismissFocus = switcherDismissFocus({
      platform: process.platform,
      previousFocus: focused && focused === settings ? "settings" : focused ? "other_window" : "other_app",
    });
  }
  placeSwitcher(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea);
  switcherWindow.webContents.send("app:navigate", { page: "sessions", ...(notice ? { notice } : {}) });
  presentSwitcher();
}

function presentSwitcher(): void {
  if (!switcherWindow || switcherWindow.isDestroyed()) return;
  // The panel does not activate the app by itself; typing needs it active.
  if (process.platform === "darwin") app.focus({ steal: true });
  switcherWindow.show();
  switcherWindow.focus();
}

function hideSwitcher(reason: "dismiss" | "opened"): void {
  if (!switcherWindow || switcherWindow.isDestroyed() || !switcherWindow.isVisible()) return;
  switcherWindow.hide();
  if (reason !== "dismiss") return;
  const settings = settingsWindowNow();
  if (dismissFocus === "focus_settings" && settings?.isVisible()) settings.focus();
  else if (dismissFocus === "hide_app") app.hide();
}

function settingsWindowNow(): BrowserWindow | undefined {
  return settingsWindowValue && !settingsWindowValue.isDestroyed() ? settingsWindowValue : undefined;
}

/** Settings is an ordinary titled window, created on first use and hidden on close. */
async function createSettingsWindow(url: string): Promise<BrowserWindow> {
  const window = new BrowserWindow({
    ...settingsWindowSize,
    show: false,
    title: settingsWindowTitle,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1e1e2e" : "#eff1f5",
    fullscreenable: false,
    webPreferences: windowPreferences("settings", url),
  });
  settingsWindowValue = window;
  window.on("page-title-updated", (event) => event.preventDefault());
  window.on("close", (event) => {
    if (windowCloseAction(quitting) === "close") return;
    event.preventDefault();
    window.hide();
  });
  await loadRenderer(window);
  return window;
}

function openSettings(checkUpdates = false): void {
  void showSettings(checkUpdates).catch((error: unknown) => console.error(error));
}

async function showSettings(checkUpdates = false): Promise<void> {
  if (quitting || !daemonUrl) return;
  if (switcherWindow?.isVisible()) switcherWindow.hide();
  settingsWindow ??= createSettingsWindow(daemonUrl);
  let window: BrowserWindow;
  try {
    window = await settingsWindow;
  } catch (error) {
    settingsWindow = undefined;
    throw error;
  }
  if (window.isDestroyed()) {
    settingsWindow = undefined;
    return showSettings(checkUpdates);
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  window.webContents.send("app:navigate", { page: "settings", checkUpdates });
}

async function startDaemon(): Promise<{ process: ChildProcess; url: string }> {
  const entry = path.resolve(directory, "../../server/dist/bin.js");
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      AGENT_VISOR_PORT: "0",
      AGENT_VISOR_TOKEN: randomBytes(32).toString("base64url"),
      ELECTRON_RUN_AS_NODE: "1",
      AGENT_VISOR_NATIVE_HELPER: process.env.AGENT_VISOR_NATIVE_HELPER
        ?? path.join(
          path.dirname(process.resourcesPath),
          "Helpers/Agent Visor Native Helper.app/Contents/MacOS/AgentVisorNativeHelper",
        ),
      AGENT_VISOR_DATA_DIR: app.getPath("userData"),
      AGENT_VISOR_INTEGRATIONS_DIR: process.env.AGENT_VISOR_INTEGRATIONS_DIR
        ?? integrationResourcesPath(
          process.resourcesPath,
          path.resolve(directory, "../../../AgentVisor/Resources"),
        ),
      AGENT_VISOR_SETTINGS_DOMAIN: app.isPackaged
        ? "com.824zzy.AgentVisor"
        : "com.824zzy.AgentVisor.Dev",
      AGENT_VISOR_VERSION: productVersion(),
      ...(app.isPackaged
        ? { AGENT_VISOR_LAUNCH_AT_LOGIN: String(app.getLoginItemSettings().openAtLogin) }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child.stdout?.on("data", (data) => process.stdout.write(data));
  child.stderr?.on("data", (data) => process.stderr.write(data));
  child.on("message", (message) => {
    const effect = nativeEffectFromDaemonMessage(message);
    if (effect) {
      if (effect.action === "session_focus_failed") {
        // The switcher explains the failure inline instead of an app-modal alert,
        // which would also block the next pill's navigation IPC.
        showSwitcher(effect.message);
      } else if (effect.action === "set_login_item") {
        if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: effect.enabled });
      } else if (effect.action === "open_update") {
        void shell.openExternal(effect.url);
      } else if (effect.action === "request_notifications") {
        void shell.openExternal(
          "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
        );
      }
      return;
    }
    const action = nativeActionFromDaemonMessage(message);
    if (!action) return;
    nativeActionQueue = nativeActionQueue
      .then(async () => {
        if (action.action === "open_sessions" || action.action === "toggle_sessions") {
          const visible = Boolean(switcherWindow?.isVisible());
          const route = switcherOpenerAction(action.action, {
            visible, focused: visible && Boolean(switcherWindow?.isFocused()),
          });
          if (route === "hide") hideSwitcher("dismiss");
          else showSwitcher();
          return;
        }
        if (action.action === "open_settings") {
          await showSettings();
          return;
        }
        if (action.action === "open_application") {
          let ok = false;
          try {
            const bundleId = launchableApplicationBundleId(action.application);
            if (!bundleId) throw new Error(`Unsupported application launch target: ${action.application}`);
            await openApplicationByBundleId(bundleId, action.application);
            ok = true;
          } finally {
            if (action.requestId && child.connected) {
              child.send({ type: "session_application_result", requestId: action.requestId, ok }, () => {});
            }
          }
          return;
        }
        if (action.action === "open_session_url") {
          let ok = false;
          try {
            await shell.openExternal(action.url);
            ok = true;
          } finally {
            if (action.requestId && child.connected) {
              child.send({ type: "session_url_result", requestId: action.requestId, ok }, () => {});
            }
          }
          return;
        }
        const application = ownerApplication(action.owner);
        if (application) await openApplication(application);
      })
      .catch((error: unknown) => console.error(error));
  });

  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("The Agent Visor daemon did not start within 10 seconds."));
    }, 10_000);

    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`The Agent Visor daemon exited before startup (${code ?? "signal"}).`));
    });
    child.on("message", (message) => {
      const url = daemonUrlFromReadyMessage(message);
      if (!url) return;
      clearTimeout(timeout);
      resolve({ process: child, url });
    });
  });
}

/** Zoom applies to the switcher, the window whose content scale is adjustable. */
function scaleSwitcher(delta: -0.1 | 0 | 0.1): void {
  if (!switcherWindow || switcherWindow.isDestroyed() || !switcherWindow.isVisible()) return;
  switcherWindow.webContents.send("app:navigate", { page: "scale", delta });
}

function configureApplicationMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: productName,
      submenu: [
        { role: "about" },
        { label: "Check for Updates…", click: () => openSettings(true) },
        { type: "separator" },
        { label: "Settings…", accelerator: "CommandOrControl+,", click: () => openSettings() },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Zoom In", accelerator: "CommandOrControl+Plus", click: () => scaleSwitcher(0.1) },
        { label: "Zoom Out", accelerator: "CommandOrControl+-", click: () => scaleSwitcher(-0.1) },
        { label: "Actual Size", accelerator: "CommandOrControl+0", click: () => scaleSwitcher(0) },
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [{
        label: "Agent Visor Help",
        click: () => void shell.openExternal("https://github.com/824zzy/agent-visor"),
      }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function productVersion(): string {
  if (app.isPackaged) return app.getVersion();
  try {
    const value = JSON.parse(readFileSync(path.resolve(directory, "../../../package.json"), "utf8"));
    return typeof value.version === "string" ? value.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

async function openApplicationByBundleId(bundleId: string, application: string): Promise<void> {
  await runOpen(["-b", bundleId], application);
}

async function openApplication(application: string): Promise<void> {
  await runOpen(["-a", application], application);
}

async function runOpen(args: string[], application: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/open", args, { stdio: "ignore" });
    const deadline = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Opening ${application} timed out.`));
    }, 5_000);
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(deadline);
      code === 0 ? resolve() : reject(new Error(`Opening ${application} failed.`));
    });
  });
}
