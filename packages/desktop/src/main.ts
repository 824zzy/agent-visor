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
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import {
  daemonUrlFromReadyMessage,
  electronDataName,
  integrationResourcesPath,
  nativeActionFromDaemonMessage,
  nativeEffectFromDaemonMessage,
  ownerApplication,
  productName,
  rendererLocation,
  rendererURLAllowed,
  safeExternalURL,
  windowCloseAction,
  type NativeEffect,
} from "./desktop-contract.js";
import { migrateElectronDataDirectory } from "./electron-data-migration.js";
import { readImageFileURL } from "./image-file-reader.js";
import { runIfSingleInstance } from "./single-instance.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const rendererBase = process.env.AGENT_VISOR_RENDERER_URL
  ?? path.resolve(directory, "../../app/dist/index.html");
const rendererTrust = rendererLocation(rendererBase);
let daemon: ChildProcess | undefined;
let mainWindow: BrowserWindow | undefined;
let secondInstancePending = false;
let nativeActionQueue = Promise.resolve();
let sessionFocusErrorDialog: AbortController | undefined;
let deferredSessionFocusError: SessionFocusError | undefined;
let quitting = false;

type SessionFocusError = Extract<NativeEffect, { action: "session_focus_failed" }>;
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
app.on("activate", () => navigateRenderer({ page: "sessions" }));
ipcMain.on("session:open-owner", (event, owner: unknown) => {
  if (event.sender !== mainWindow?.webContents || typeof owner !== "string") return;
  const application = ownerApplication(owner);
  if (!application) return;
  void openApplication(application);
});
ipcMain.handle("chat:read-image-file", (event, value: unknown) => {
  if (event.sender !== mainWindow?.webContents
    || !rendererTrust
    || !event.senderFrame
    || !rendererURLAllowed(rendererTrust, event.senderFrame.url)) return undefined;
  return readImageFileURL(value);
});
ipcMain.handle("history:pick-repair-path", async (event, value: unknown) => {
  if (event.sender !== mainWindow?.webContents
    || !rendererTrust
    || !event.senderFrame
    || !rendererURLAllowed(rendererTrust, event.senderFrame.url)
    || !isRepairPathKind(value)) return undefined;
  const properties: Array<"openDirectory" | "openFile"> = [
    value === "configRoot" || value === "workingDirectory" ? "openDirectory" : "openFile",
  ];
  const options = { properties };
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? undefined : result.filePaths[0];
});
ipcMain.handle("chat:open-external", async (event, value: unknown) => {
  if (event.sender !== mainWindow?.webContents
    || !rendererTrust
    || !event.senderFrame
    || !rendererURLAllowed(rendererTrust, event.senderFrame.url)) return false;
  const url = safeExternalURL(value);
  if (!url) return false;
  try {
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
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
      app.on("second-instance", () => {
        if (!mainWindow) {
          secondInstancePending = true;
          return;
        }
        focusMainWindow();
      });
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
    mainWindow = await createMainWindow(daemonResult.url);
    if (deferredSessionFocusError) {
      const effect = deferredSessionFocusError;
      deferredSessionFocusError = undefined;
      showSessionFocusError(effect);
    }
    if (secondInstancePending) focusMainWindow();
    configureApplicationMenu();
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

async function createMainWindow(daemonUrl: string): Promise<BrowserWindow> {
  const window = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 960,
    minHeight: 680,
    backgroundColor: "#eff1f5",
    title: productName,
    titleBarStyle: "hiddenInset",
    webPreferences: {
      additionalArguments: [`--agent-visor-daemon=${daemonUrl}`],
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.resolve(directory, "preload.cjs"),
      sandbox: true,
    },
  });

  window.on("close", (event) => {
    if (windowCloseAction(quitting) === "close") return;
    event.preventDefault();
    window.hide();
  });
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
  return window;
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
        showSessionFocusError(effect);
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
        if (action.action === "open_sessions") {
          navigateRenderer({ page: "sessions" });
          return;
        }
        if (action.action === "toggle_sessions") {
          if (mainWindow?.isVisible() && mainWindow.isFocused()) mainWindow.hide();
          else navigateRenderer({ page: "sessions" });
          return;
        }
        if (action.action === "open_settings") {
          navigateRenderer({ page: "settings" });
          return;
        }
        if (action.action === "open_chat") {
          // Chat shares the window with the warning sheet. A new navigation
          // should reveal the requested conversation immediately.
          sessionFocusErrorDialog?.abort();
          navigateRenderer({ page: "chat", sessionId: action.sessionId });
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

function showSessionFocusError(effect: SessionFocusError): void {
  if (sessionFocusErrorDialog || quitting) return;
  // On macOS a parentless message box runs an application-wide modal loop,
  // which can prevent the main process from receiving the next navigation IPC.
  if (!mainWindow || mainWindow.isDestroyed()) {
    deferredSessionFocusError ??= effect;
    return;
  }
  focusMainWindow();
  const controller = new AbortController();
  sessionFocusErrorDialog = controller;
  void dialog.showMessageBox(mainWindow, {
    type: "warning", message: effect.message,
    buttons: effect.chatSessionId ? ["OK", "Open in Agent Visor"] : ["OK"],
    defaultId: 0, cancelId: 0, signal: controller.signal,
  }).then(({ response }) => {
    if (!controller.signal.aborted && response === 1 && effect.chatSessionId) {
      navigateRenderer({ page: "chat", sessionId: effect.chatSessionId });
    }
  }).catch((error: unknown) => console.error(error))
    .finally(() => { sessionFocusErrorDialog = undefined; });
}

type RendererNavigation =
  | { page: "sessions" }
  | { page: "settings"; checkUpdates?: boolean }
  | { page: "chat"; sessionId: string }
  | { page: "scale"; delta: -0.1 | 0 | 0.1 };

function navigateRenderer(action: RendererNavigation): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  focusMainWindow();
  mainWindow.webContents.send("app:navigate", action);
}

function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function configureApplicationMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: productName,
      submenu: [
        { role: "about" },
        { label: "Check for Updates…", click: () => navigateRenderer({ page: "settings", checkUpdates: true }) },
        { type: "separator" },
        { label: "Settings…", accelerator: "CommandOrControl+,", click: () => navigateRenderer({ page: "settings" }) },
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
        { label: "Zoom In", accelerator: "CommandOrControl+Plus", click: () => navigateRenderer({ page: "scale", delta: 0.1 }) },
        { label: "Zoom Out", accelerator: "CommandOrControl+-", click: () => navigateRenderer({ page: "scale", delta: -0.1 }) },
        { label: "Actual Size", accelerator: "CommandOrControl+0", click: () => navigateRenderer({ page: "scale", delta: 0 }) },
        { type: "separator" },
        { role: "togglefullscreen" },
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

async function openApplication(application: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/open", ["-a", application], { stdio: "ignore" });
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
