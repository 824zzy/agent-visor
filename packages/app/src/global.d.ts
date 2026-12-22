export type RepairPathKind = "executable" | "configRoot" | "profile" | "settingsFile" | "workingDirectory";

export type RendererNavigation =
  /** The switcher was shown; a notice explains a pill that could not open. */
  | { page: "sessions"; notice?: string }
  | { page: "settings"; checkUpdates: boolean }
  | { page: "scale"; delta: -0.1 | 0 | 0.1 };

declare global {
  interface Window {
    agentVisor?: Readonly<{
      daemonUrl: string;
      /** Which window this renderer fills. */
      view?: "switcher" | "settings";
      /** True when the window draws a native translucent material behind the page. */
      vibrancy?: boolean;
      pickRepairPath?(kind: RepairPathKind): Promise<string | undefined>;
      /** Hide the switcher. "dismiss" returns focus to the previously active app. */
      hideSwitcher?(reason: "dismiss" | "opened"): void;
      /** Show the switcher again without resetting it, e.g. to report a failed open. */
      revealSwitcher?(): void;
      resizeSwitcher?(height: number): void;
      openSettings?(): void;
      setAppearance?(appearance: "system" | "light" | "dark"): void;
      onNavigate(listener: (action: RendererNavigation) => void): () => void;
    }>;
  }
}
