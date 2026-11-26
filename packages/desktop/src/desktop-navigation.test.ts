import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("electron");
  vi.doUnmock("node:child_process");
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("explains a failed pill in the switcher and still opens the next pill", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-navigation-"));
  const desktopReady = Promise.withResolvers<void>();
  const spawned = Promise.withResolvers<void>();
  const url = "claude://claude.ai/epitaxy/local_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const requestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const send = vi.fn();
  const openExternal = vi.fn(async () => undefined);
  const showMessageBox = vi.fn();
  const windows: Window[] = [];
  const paths = new Map([["appData", root], ["userData", root]]);
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    setName: () => {},
    getPath: (name: string) => paths.get(name),
    setPath: (name: string, value: string) => paths.set(name, value),
    getLoginItemSettings: () => ({ openAtLogin: false, wasOpenedAtLogin: true }),
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    focus: () => {},
    hide: vi.fn(),
    quit: () => desktopReady.reject(new Error("Desktop quit during fixture startup.")),
  });
  const child = Object.assign(new EventEmitter(), { connected: true, send });
  class Window extends EventEmitter {
    static getFocusedWindow = () => windows.find((window) => window.focused);
    visible = false;
    focused = false;
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    navigation = vi.fn();
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: () => {}, send: this.navigation });
    constructor(readonly options: Record<string, unknown>) { super(); windows.push(this); }
    loadFile = async () => {};
    isDestroyed = () => false;
    isVisible = () => this.visible;
    isFocused = () => this.focused;
    isMinimized = () => false;
    getBounds = () => this.bounds;
    setBounds = (bounds: typeof this.bounds) => { this.bounds = bounds; };
    setVisibleOnAllWorkspaces = () => {};
    setAlwaysOnTop = () => {};
    show = () => { this.visible = true; };
    hide = () => { this.visible = false; this.focused = false; };
    focus = () => { this.focused = true; };
  }
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  vi.stubEnv("AGENT_VISOR_RENDERER_URL", path.join(root, "index.html"));
  vi.stubEnv("AGENT_VISOR_NATIVE_HELPER", path.join(root, "helper"));
  vi.stubEnv("AGENT_VISOR_INTEGRATIONS_DIR", path.join(root, "integrations"));
  vi.doMock("electron", () => ({
    app, BrowserWindow: Window, ipcMain: { on: () => {}, handle: () => {} },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => desktopReady.resolve() },
    nativeTheme: { shouldUseDarkColors: false },
    screen: {
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      getDisplayNearestPoint: () => ({ workArea }),
      getDisplayMatching: () => ({ workArea }),
    },
    shell: { openExternal },
    dialog: { showMessageBox },
  }));
  vi.doMock("node:child_process", async () => ({
    ...await vi.importActual<typeof import("node:child_process")>("node:child_process"),
    spawn: () => { spawned.resolve(); return child; },
  }));

  try {
    await import("./main.js");
    await spawned.promise;
    child.emit("message", { type: "ready", url: "ws://127.0.0.1:1234/?token=fixture" });
    await desktopReady.promise;
    const [switcher] = windows;
    // A login launch leaves the switcher hidden until an opener asks for it.
    expect(windows).toHaveLength(1);
    expect(switcher!.options).toMatchObject({ frame: false, resizable: false, skipTaskbar: true, width: 720 });
    expect(switcher!.visible).toBe(false);

    const message = "The tab opened in Cursor. Click the message field to type.";
    child.emit("message", { type: "native_effect", action: "session_focus_failed", message });
    // No modal alert: the switcher shows the failure inline, centered at 20%.
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(switcher!.visible).toBe(true);
    expect(switcher!.focused).toBe(true);
    expect(switcher!.bounds).toMatchObject({ x: 360, y: 200, width: 720 });
    expect(switcher!.navigation).toHaveBeenLastCalledWith("app:navigate", { page: "sessions", notice: message });

    child.emit("message", { type: "native_action", action: "open_session_url", url, requestId });
    await setImmediate();
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
    expect(send.mock.calls.map(([sent]) => sent)).toEqual([{ type: "session_url_result", ok: true, requestId }]);

    // The toggle hotkey puts a focused switcher away and returns to the previous app.
    child.emit("message", { type: "native_action", action: "toggle_sessions" });
    await setImmediate();
    expect(switcher!.visible).toBe(false);
    expect(app.hide).toHaveBeenCalledOnce();
    child.emit("message", { type: "native_action", action: "toggle_sessions" });
    await setImmediate();
    expect(switcher!.visible).toBe(true);
  } finally {
    child.removeAllListeners();
    await rm(root, { recursive: true, force: true });
  }
});
