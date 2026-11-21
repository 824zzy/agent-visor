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

it.each(["Claude Desktop", "Agent Visor Chat"])("opens the next pill in %s with an earlier navigation warning open", async owner => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-navigation-"));
  const desktopReady = Promise.withResolvers<void>();
  const spawned = Promise.withResolvers<void>();
  const dismissed = Promise.withResolvers<{ response: number }>();
  const url = "claude://claude.ai/epitaxy/local_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const requestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  let warning: MessageBoxOptions | undefined;
  let warningVisible = false;
  let appModal = false;
  let visibleChat: string | undefined;
  const send = vi.fn();
  const openExternal = vi.fn(async () => undefined);
  const renderNavigation = (channel: string, navigation: { page: string; sessionId?: string }) => {
    if (channel === "app:navigate" && navigation.page === "chat" && !warningVisible) {
      visibleChat = navigation.sessionId;
    }
  };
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
    const message = owner === "Claude Desktop"
      ? "The tab opened in Cursor. Click the message field to type."
      : "Agent Visor couldn’t verify selection of this Claude Code tab in Cursor.";
    child.emit("message", { type: "native_effect", action: "session_focus_failed", message });
    expect(warning?.message).toBe(message);

    const sessionId = "agent-visor-chat";
    const open = owner === "Claude Desktop"
      ? { type: "native_action", action: "open_session_url", url, requestId }
      : { type: "native_action", action: "open_chat", sessionId };
    if (!appModal) child.emit("message", open);
    await setImmediate();

    if (owner === "Claude Desktop") {
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
      expect(send.mock.calls.map(([message]) => message)).toEqual([{ type: "session_url_result", ok: true, requestId }]);
      expect(warningVisible).toBe(true);
    } else {
      expect(visibleChat).toBe(sessionId);
    }
  } finally {
    dismissed.resolve({ response: 0 });
    child.removeAllListeners();
    await rm(root, { recursive: true, force: true });
  }
});
