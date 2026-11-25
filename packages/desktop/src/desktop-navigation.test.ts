import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { MessageBoxOptions } from "electron";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("electron");
  vi.doUnmock("node:child_process");
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("opens the next pill in Claude Desktop with an earlier navigation warning open", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-navigation-"));
  const desktopReady = Promise.withResolvers<void>();
  const spawned = Promise.withResolvers<void>();
  const dismissed = Promise.withResolvers<{ response: number }>();
  const url = "claude://claude.ai/epitaxy/local_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const requestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  let warning: MessageBoxOptions | undefined;
  let warningVisible = false;
  let appModal = false;
  const send = vi.fn();
  const openExternal = vi.fn(async () => undefined);
  const renderNavigation = vi.fn();
  const paths = new Map([["appData", root], ["userData", root]]);
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    setName: () => {},
    getPath: (name: string) => paths.get(name),
    setPath: (name: string, value: string) => paths.set(name, value),
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    quit: () => desktopReady.reject(new Error("Desktop quit during fixture startup.")),
  });
  const child = Object.assign(new EventEmitter(), { connected: true, send });
  class Window extends EventEmitter {
    visible = false;
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: () => {}, send: renderNavigation });
    loadFile = async () => {};
    isDestroyed = () => false;
    isVisible = () => this.visible;
    isMinimized = () => false;
    show = () => { this.visible = true; };
    focus = () => {};
  }
  vi.stubEnv("AGENT_VISOR_RENDERER_URL", path.join(root, "index.html"));
  vi.stubEnv("AGENT_VISOR_NATIVE_HELPER", path.join(root, "helper"));
  vi.stubEnv("AGENT_VISOR_INTEGRATIONS_DIR", path.join(root, "integrations"));
  vi.doMock("electron", () => ({
    app, BrowserWindow: Window, ipcMain: { on: () => {}, handle: () => {} },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => desktopReady.resolve() },
    shell: { openExternal },
    dialog: {
      showMessageBox: (windowOrOptions: Window | MessageBoxOptions, options?: MessageBoxOptions) => {
        warning = options ?? windowOrOptions as MessageBoxOptions;
        warningVisible = true;
        warning.signal?.addEventListener("abort", () => {
          warningVisible = false;
          dismissed.resolve({ response: 0 });
        }, { once: true });
        // On macOS a windowless alert blocks the Electron main-process IPC loop.
        appModal = !(windowOrOptions instanceof Window);
        if (!appModal) expect((windowOrOptions as Window).isVisible()).toBe(true);
        return dismissed.promise;
      },
    },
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
    const message = "The tab opened in Cursor. Click the message field to type.";
    child.emit("message", { type: "native_effect", action: "session_focus_failed", message });
    expect(warning?.message).toBe(message);
    // The focus warning only acknowledges the failure; it offers no in-app route.
    expect(warning?.buttons).toEqual(["OK"]);

    const open = { type: "native_action", action: "open_session_url", url, requestId };
    if (!appModal) child.emit("message", open);
    await setImmediate();

    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
    expect(send.mock.calls.map(([message]) => message)).toEqual([{ type: "session_url_result", ok: true, requestId }]);
    expect(warningVisible).toBe(true);
  } finally {
    dismissed.resolve({ response: 0 });
    child.removeAllListeners();
    await rm(root, { recursive: true, force: true });
  }
});
