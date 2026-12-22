export type Rect = { x: number; y: number; width: number; height: number };
export type RendererView = "switcher" | "settings";
export type Appearance = "system" | "light" | "dark";

export const SWITCHER_WIDTH = 720;
/** Height used until the renderer reports its content height. */
export const SWITCHER_INITIAL_HEIGHT = 120;
const SWITCHER_MIN_HEIGHT = 96;
const SWITCHER_MAX_HEIGHT = 2_000;
const SCREEN_MARGIN = 16;

export const settingsWindowSize = { width: 640, height: 640, minWidth: 560, minHeight: 480 } as const;
export const settingsWindowTitle = "Agent Visor Settings";

/**
 * Center the switcher horizontally on a display's work area with its top
 * edge at 20% of the work area, keeping it on screen at any reported height.
 */
export function switcherBounds(workArea: Rect, height: number, width = SWITCHER_WIDTH): Rect {
  const fittedWidth = Math.min(width, Math.max(0, workArea.width - SCREEN_MARGIN * 2));
  const x = workArea.x + Math.round((workArea.width - fittedWidth) / 2);
  const y = workArea.y + Math.round(workArea.height * 0.2);
  const available = workArea.y + workArea.height - SCREEN_MARGIN - y;
  return { x, y, width: fittedWidth, height: Math.max(0, Math.min(Math.round(height), available)) };
}

/** Accept only a bounded content height from the renderer. */
export function switcherContentHeight(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(SWITCHER_MAX_HEIGHT, Math.max(SWITCHER_MIN_HEIGHT, Math.ceil(value)));
}

/** Preload arguments that select the renderer view; the renderer URL stays unchanged. */
export function rendererArguments(view: RendererView, daemonUrl: string, vibrancy: boolean): string[] {
  return [
    `--agent-visor-daemon=${daemonUrl}`,
    `--agent-visor-view=${view}`,
    ...(vibrancy ? ["--agent-visor-vibrancy"] : []),
  ];
}

export type SwitcherOpener = "open_sessions" | "toggle_sessions";

/** Every opener shows the switcher; the toggle hides it while it is visible and focused. */
export function switcherOpenerAction(
  opener: SwitcherOpener,
  state: { visible: boolean; focused: boolean },
): "show" | "hide" {
  return opener === "toggle_sessions" && state.visible && state.focused ? "hide" : "show";
}

/**
 * Where focus goes after the switcher is dismissed without opening anything,
 * decided from the window that had focus before the switcher was shown.
 * Settings regains focus when it had it; another app regains focus by hiding
 * Agent Visor (the pills belong to the separate native helper and stay).
 */
export function switcherDismissFocus(state: {
  platform: NodeJS.Platform;
  previousFocus: "settings" | "other_window" | "other_app";
}): "focus_settings" | "hide_app" | "none" {
  if (state.previousFocus === "settings") return "focus_settings";
  return state.previousFocus === "other_app" && state.platform === "darwin" ? "hide_app" : "none";
}

export function switcherHideReason(value: unknown): "dismiss" | "opened" | undefined {
  return value === "dismiss" || value === "opened" ? value : undefined;
}

export function appearanceFromRenderer(value: unknown): Appearance | undefined {
  return value === "system" || value === "light" || value === "dark" ? value : undefined;
}
