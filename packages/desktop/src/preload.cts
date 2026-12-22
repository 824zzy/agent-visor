const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");

const argumentValue = (prefix: string) =>
  process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
const daemonUrl = argumentValue("--agent-visor-daemon=");
if (daemonUrl === undefined) throw new Error("The Electron renderer did not receive its daemon connection.");
const view = argumentValue("--agent-visor-view=") === "settings" ? "settings" : "switcher";

type Navigation = Readonly<Record<string, unknown>>;

function navigation(value: unknown): Navigation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const action = value as Record<string, unknown>;
  if (action.page === "sessions") {
    const notice = typeof action.notice === "string" && action.notice.trim() && action.notice.length <= 1_000
      ? action.notice
      : undefined;
    return Object.freeze({ page: "sessions", ...(notice ? { notice } : {}) });
  }
  if (action.page === "settings") return Object.freeze({ page: "settings", checkUpdates: action.checkUpdates === true });
  if (action.page === "scale" && [-0.1, 0, 0.1].includes(action.delta as number)) {
    return Object.freeze({ page: "scale", delta: action.delta });
  }
  return undefined;
}

// The window can be shown before React subscribes; keep what arrived until then.
const listeners = new Set<(action: Navigation) => void>();
const pending: Navigation[] = [];
ipcRenderer.on("app:navigate", (_event, value: unknown) => {
  const action = navigation(value);
  if (!action) return;
  if (!listeners.size) pending.splice(0, pending.length, ...pending.slice(-4), action);
  for (const listener of listeners) listener(action);
});

contextBridge.exposeInMainWorld("agentVisor", Object.freeze({
  daemonUrl,
  view,
  vibrancy: process.argv.includes("--agent-visor-vibrancy"),
  pickRepairPath: (kind: "executable" | "configRoot" | "profile" | "settingsFile" | "workingDirectory") =>
    ipcRenderer.invoke("history:pick-repair-path", kind),
  hideSwitcher: (reason: "dismiss" | "opened") => ipcRenderer.send("switcher:hide", reason),
  revealSwitcher: () => ipcRenderer.send("switcher:reveal"),
  resizeSwitcher: (height: number) => ipcRenderer.send("switcher:resize", height),
  openSettings: () => ipcRenderer.send("app:open-settings"),
  setAppearance: (appearance: "system" | "light" | "dark") => ipcRenderer.send("app:appearance", appearance),
  onNavigate: (listener: (action: Navigation) => void) => {
    listeners.add(listener);
    for (const action of pending.splice(0)) listener(action);
    return () => { listeners.delete(listener); };
  },
}));
