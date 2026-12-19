import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const productName = "Agent Visor";
export const electronDataName = "Agent Visor";
export const electronStagingDataName = "Agent Visor Next";

export function integrationResourcesPath(resourcesPath: string, sourcePath: string): string {
  const bundled = path.join(resourcesPath, "AgentIntegrations");
  return existsSync(bundled) ? bundled : sourcePath;
}

export function windowCloseAction(quitting: boolean): "hide" | "close" {
  return quitting ? "close" : "hide";
}

export type RendererLocation =
  | { kind: "url"; value: string }
  | { kind: "file"; path: string };

export function rendererLocation(base: string): RendererLocation | undefined {
  if (base.startsWith("http://") || base.startsWith("https://")) {
    try {
      const url = new URL(base);
      if (!isApprovedDevRendererURL(url)) return undefined;
      return { kind: "url", value: url.toString() };
    } catch {
      return undefined;
    }
  }
  return { kind: "file", path: path.resolve(base) };
}

/**
 * Check a renderer frame or navigation against the location loaded by the
 * main window. Dev renderers are limited to the explicit loopback origins;
 * packaged renderers must stay on their exact entry file.
 */
export function rendererURLAllowed(location: RendererLocation, value: string): boolean {
  try {
    const url = new URL(value);
    if (location.kind === "url") {
      const expected = new URL(location.value);
      return isApprovedDevRendererURL(url) && url.origin === expected.origin;
    }
    if (url.protocol !== "file:" || url.search || url.hash) return false;
    return path.resolve(fileURLToPath(url)) === path.resolve(location.path);
  } catch {
    return false;
  }
}

function isApprovedDevRendererURL(url: URL): boolean {
  return url.protocol === "http:"
    && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    && Boolean(url.port)
    && !url.username
    && !url.password
    && !url.hash;
}

export function daemonUrlFromReadyMessage(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const message = value as Record<string, unknown>;
  if (message.type !== "ready" || typeof message.url !== "string") return undefined;
  return localDaemonUrl(message.url);
}

export type NativeAction =
  | { action: "open_sessions" }
  | { action: "toggle_sessions" }
  | { action: "open_settings" }
  | { action: "open_owner"; owner: string; sessionId: string }
  | { action: "open_application"; application: string; requestId?: string }
  | { action: "open_session_url"; url: string; requestId?: string };

const correlationRequestIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function isValidOptionalRequestId(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && correlationRequestIdPattern.test(value));
}

export function nativeActionFromDaemonMessage(value: unknown): NativeAction | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const message = value as Record<string, unknown>;
  if (message.type !== "native_action") return undefined;
  if (message.action === "open_sessions"
    || message.action === "toggle_sessions"
    || message.action === "open_settings") {
    return { action: message.action };
  }
  if (message.action === "open_application" && typeof message.application === "string") {
    if (!launchableApplicationBundleId(message.application)) return undefined;
    if (!isValidOptionalRequestId(message.requestId)) return undefined;
    return {
      action: "open_application",
      application: message.application,
      ...(typeof message.requestId === "string" ? { requestId: message.requestId } : {}),
    };
  }
  if (message.action === "open_session_url" && typeof message.url === "string") {
    if (!isValidOptionalRequestId(message.requestId)) return undefined;
    const action = { action: "open_session_url" as const, url: message.url,
      ...(typeof message.requestId === "string" ? { requestId: message.requestId } : {}) };
    if (/^paseo:\/\/h\/[a-zA-Z0-9_-]{1,128}\/agent\/[a-zA-Z0-9_-]{1,128}$/.test(message.url)) {
      return action;
    }
    if (/^claude:\/\/claude\.ai\/epitaxy\/local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(message.url)
      && !/[\r\n]/.test(message.url)) {
      return action;
    }
    try {
      const url = new URL(message.url);
      return url.protocol === "codex:" && url.hostname === "threads"
        && /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(url.pathname)
        ? action
        : undefined;
    } catch { return undefined; }
  }
  if (message.action !== "open_owner"
    || typeof message.owner !== "string"
    || typeof message.sessionId !== "string"
    || !message.sessionId
    || message.sessionId.length > 128
    || !ownerApplication(message.owner)) return undefined;
  return { action: "open_owner", owner: message.owner, sessionId: message.sessionId };
}

export type NativeEffect =
  | { action: "session_focus_failed"; message: string }
  | { action: "set_login_item"; enabled: boolean }
  | { action: "open_update"; url: string }
  | { action: "request_notifications" };

export function nativeEffectFromDaemonMessage(value: unknown): NativeEffect | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const message = value as Record<string, unknown>;
  if (message.type !== "native_effect") return undefined;
  if (message.action === "session_focus_failed") {
    return typeof message.message === "string" && message.message.trim().length > 0
      && message.message.length <= 1_000
      ? { action: "session_focus_failed", message: message.message }
      : undefined;
  }
  if (message.action === "request_notifications") return { action: "request_notifications" };
  if (message.action === "set_login_item" && typeof message.enabled === "boolean") {
    return { action: "set_login_item", enabled: message.enabled };
  }
  if (message.action !== "open_update" || typeof message.url !== "string") return undefined;
  try {
    const url = new URL(message.url);
    const valid = url.protocol === "https:"
      && url.hostname === "github.com"
      && /^\/824zzy\/agent-visor\/releases\/tag\/v\d+\.\d+\.\d+$/.test(url.pathname);
    return valid ? { action: "open_update", url: message.url } : undefined;
  } catch {
    return undefined;
  }
}

const ownerApplications: Record<string, string> = {
  Antigravity: "Antigravity",
  Auggie: "Auggie",
  Claude: "Claude",
  "Claude Code": "Claude",
  Codex: "Codex",
  Cursor: "Cursor",
  Ghostty: "Ghostty",
  iTerm2: "iTerm",
  Pi: "Pi",
  Paseo: "Paseo",
  Terminal: "Terminal",
  Zed: "Zed",
};

export function ownerApplication(owner: string): string | undefined {
  return Object.hasOwn(ownerApplications, owner) ? ownerApplications[owner] : undefined;
}

const launchableApplicationBundleIds: Record<string, string> = {
  Antigravity: "com.google.antigravity",
};

export function launchableApplicationBundleId(application: string): string | undefined {
  return Object.hasOwn(launchableApplicationBundleIds, application)
    ? launchableApplicationBundleIds[application]
    : undefined;
}

export function daemonUrlFromArguments(arguments_: string[]): string | undefined {
  const prefix = "--agent-visor-daemon=";
  const argument = arguments_.find((value) => value.startsWith(prefix));
  return argument ? localDaemonUrl(argument.slice(prefix.length)) : undefined;
}

function localDaemonUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    const isLocal = url.protocol === "ws:"
      && url.hostname === "127.0.0.1"
      && /^\d+$/.test(url.port)
      && Boolean(url.searchParams.get("token"));
    return isLocal ? value : undefined;
  } catch {
    return undefined;
  }
}
