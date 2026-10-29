import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
  chatVisibilitySchema,
  defaultChatVisibility,
  type AppSettings,
  type AppSettingsPatch,
} from "@agent-visor/protocol";
import { runProcess } from "./machine.js";
import { canonicalCodexHome } from "./providers/codex-instances.js";

const defaults: AppSettings = {
  appearance: "dark",
  contentScale: 1,
  menuBarIconEnabled: true,
  pillsEnabled: true,
  pillScreen: { mode: "automatic" },
  fullScreenPolicy: "onDemand",
  codexUsageGlanceEnabled: true,
  copilotUsageGlanceEnabled: true,
  codexHomes: [],
  ignoredCodexHomes: [],
  claudeUsageGlanceEnabled: true,
  notificationSound: "Pop",
  hotkeyTrigger: "shift",
  customHotkeyCombo: null,
  sessionShortcutModifierFamily: "optionCommand",
  editorPreference: "auto",
  observedWindowHours: 42,
  launchAtLogin: false,
  chatVisibility: { ...defaultChatVisibility },
};

export class SettingsRepository {
  private readonly listeners = new Set<(settings: AppSettings) => void>();
  private updateQueue = Promise.resolve();

  private constructor(
    private readonly file: string,
    private value: AppSettings,
    private readonly legacy: Record<string, unknown>,
  ) {}

  static async open(options: {
    root: string;
    readLegacy: () => Promise<Record<string, unknown>>;
  }): Promise<SettingsRepository> {
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    await chmod(options.root, 0o700);
    const file = path.join(options.root, "settings.json");
    try {
      const stored = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      const storedSettings = record(stored.settings);
      const needsDefaults = storedSettings != null
        && Object.keys(defaults).some((key) => !Object.hasOwn(storedSettings, key));
      const legacy = await restorePreservedLegacy(record(stored.legacy) ?? {}, options.root);
      const repository = new SettingsRepository(
        file,
        appSettingsSchema.parse({ ...migrate(legacy), ...storedSettings }),
        legacy,
      );
      if (needsDefaults) await repository.save();
      return repository;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const legacy = await options.readLegacy();
    const repository = new SettingsRepository(file, migrate(legacy), structuredClone(legacy));
    await repository.save();
    return repository;
  }

  current(): AppSettings {
    return structuredClone(this.value);
  }

  subscribe(listener: (settings: AppSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  update(patch: AppSettingsPatch): Promise<AppSettings> {
    const operation = this.updateQueue.then(async () => {
      const parsed = appSettingsPatchSchema.parse(patch);
      const previous = this.value;
      const codexHomes = parsed.codexHomes
        ? await Promise.all(parsed.codexHomes.map(async (home) => ({
          path: await canonicalCodexHome(home.path), label: home.label.trim(),
        }))) : previous.codexHomes;
      if (new Set(codexHomes.map((home) => home.path)).size !== codexHomes.length) {
        throw new Error("Each Codex home must have a distinct path.");
      }
      const nativeHome = await canonicalCodexHome(path.join(os.homedir(), ".codex"));
      if (codexHomes.some((home) => home.path === nativeHome)) {
        throw new Error("The default Codex home is already included.");
      }
      const ignoredCodexHomes = parsed.ignoredCodexHomes
        ? await Promise.all(parsed.ignoredCodexHomes.map(canonicalCodexHome))
        : previous.ignoredCodexHomes;
      const next = appSettingsSchema.parse({
        ...previous, ...parsed, codexHomes,
        ignoredCodexHomes: [...new Set(ignoredCodexHomes)].filter(
          (home) => !codexHomes.some((entry) => entry.path === home),
        ),
      });
      this.value = next;
      try {
        await this.save();
      } catch (error) {
        this.value = previous;
        throw error;
      }
      for (const listener of this.listeners) listener(this.current());
      return this.current();
    });
    this.updateQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  addDiscoveredCodexHome(home: AppSettings["codexHomes"][number]): Promise<void> {
    const operation = this.updateQueue.then(async () => {
      if (this.value.codexHomes.some((entry) => entry.path === home.path)
        || this.value.codexHomes.length >= 8) return;
      const previous = this.value;
      this.value = appSettingsSchema.parse({
        ...previous, codexHomes: [...previous.codexHomes, home],
        ignoredCodexHomes: previous.ignoredCodexHomes.filter((path) => path !== home.path),
      });
      try { await this.save(); } catch (error) { this.value = previous; throw error; }
      for (const listener of this.listeners) listener(this.current());
    });
    this.updateQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async save(): Promise<void> {
    const temporary = `${this.file}.${process.pid}.tmp`;
    const data = `${JSON.stringify({ version: 1, settings: this.value, legacy: this.legacy }, null, 2)}\n`;
    try {
      await writeFile(temporary, data, { mode: 0o600 });
      await rename(temporary, this.file);
      await chmod(this.file, 0o600);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

async function restorePreservedLegacy(
  legacy: Record<string, unknown>,
  scratchRoot: string,
): Promise<Record<string, unknown>> {
  const hasDisplay = Object.hasOwn(legacy, "screenSelectionMode")
    && (legacy.screenSelectionMode !== "specificScreen"
      || Object.hasOwn(legacy, "selectedScreenIdentifier"));
  const hasChatVisibility = Object.hasOwn(legacy, "chatVisibility");
  if (typeof legacy.__rawPlistBase64 !== "string"
      || (hasDisplay && Object.hasOwn(legacy, "fullScreenPolicy") && hasChatVisibility)) {
    return legacy;
  }
  const plist = path.join(scratchRoot, "preserved-legacy-settings.plist");
  const restored = { ...legacy };
  try {
    await writeFile(plist, Buffer.from(legacy.__rawPlistBase64, "base64"), { mode: 0o600 });
    for (const key of ["screenSelectionMode", "selectedScreenIdentifier", "fullScreenPolicy"]) {
      const extracted = await runProcess(
        "/usr/bin/plutil",
        ["-extract", key, "raw", "-o", "-", plist],
        { deadlineMs: 1_000, maxOutputBytes: 4_096 },
      );
      if (extracted.status === "success") restored[key] = rawValue(extracted.stdout.trim());
    }
    if (restored.screenSelectionMode === "specificScreen"
        && !Object.hasOwn(restored, "selectedScreenIdentifier")) {
      restored.screenSelectionMode = "automatic";
    }
    restored.screenSelectionMode ??= "automatic";
    restored.fullScreenPolicy ??= "onDemand";
    if (!hasChatVisibility) {
      const extracted = await runProcess(
        "/usr/bin/plutil",
        ["-extract", "chatVisibility", "raw", "-o", "-", plist],
        { deadlineMs: 1_000, maxOutputBytes: 1_048_576 },
      );
      restored.chatVisibility = extracted.status === "success" ? extracted.stdout.trim() : null;
    }
  } finally {
    await rm(plist, { force: true });
  }
  return restored;
}

export async function readLegacyDefaults(
  domain: string,
  scratchRoot: string,
): Promise<Record<string, unknown>> {
  const plist = path.join(scratchRoot, "legacy-settings.plist");
  const exported = await runProcess("/usr/bin/defaults", ["export", domain, plist], {
    deadlineMs: 3_000,
  });
  if (exported.status !== "success") return {};
  const legacy: Record<string, unknown> = {
    __rawPlistBase64: (await readFile(plist)).toString("base64"),
  };
  const keys = [
    "appearance", "chatFontScale", "pillsEnabled", "codexUsageGlanceEnabled",
    "claudeUsageGlanceEnabled", "notificationSound", "hotkeyTrigger", "customHotkeyCombo",
    "sessionShortcutModifierFamily", "editorPreference", "observedWindowHours",
    "screenSelectionMode", "selectedScreenIdentifier", "fullScreenPolicy", "chatVisibility",
  ];
  for (const key of keys) {
    const extracted = await runProcess(
      "/usr/bin/plutil",
      ["-extract", key, "raw", "-o", "-", plist],
      { deadlineMs: 1_000, maxOutputBytes: 4_096 },
    );
    if (extracted.status === "success") legacy[key] = rawValue(extracted.stdout.trim());
  }
  await rm(plist, { force: true });
  return legacy;
}

function migrate(legacy: Record<string, unknown>): AppSettings {
  return appSettingsSchema.parse({
    appearance: oneOf(legacy.appearance, ["system", "dark", "light"]) ?? defaults.appearance,
    contentScale: clamp(number(legacy.chatFontScale) ?? defaults.contentScale, 0.8, 2.5),
    menuBarIconEnabled: defaults.menuBarIconEnabled,
    pillsEnabled: boolean(legacy.pillsEnabled) ?? defaults.pillsEnabled,
    pillScreen: migratedPillScreen(
      legacy.screenSelectionMode,
      legacy.selectedScreenIdentifier,
    ),
    fullScreenPolicy: migratedFullScreenPolicy(legacy.fullScreenPolicy),
    codexUsageGlanceEnabled: boolean(legacy.codexUsageGlanceEnabled)
      ?? defaults.codexUsageGlanceEnabled,
    copilotUsageGlanceEnabled: defaults.copilotUsageGlanceEnabled,
    codexHomes: [],
    ignoredCodexHomes: [],
    claudeUsageGlanceEnabled: boolean(legacy.claudeUsageGlanceEnabled)
      ?? defaults.claudeUsageGlanceEnabled,
    notificationSound: oneOf(legacy.notificationSound, [
      "None", "Pop", "Ping", "Tink", "Glass", "Blow", "Bottle", "Frog",
      "Funk", "Hero", "Morse", "Purr", "Sosumi", "Submarine", "Basso",
    ]) ?? defaults.notificationSound,
    hotkeyTrigger: oneOf(legacy.hotkeyTrigger, [
      "off", "cmd", "ctrl", "option", "shift", "custom",
    ]) ?? defaults.hotkeyTrigger,
    customHotkeyCombo: customHotkeyCombo(legacy.customHotkeyCombo)
      ?? defaults.customHotkeyCombo,
    sessionShortcutModifierFamily: oneOf(legacy.sessionShortcutModifierFamily, [
      "off", "controlCommand", "optionCommand", "controlOptionCommand",
    ]) ?? defaults.sessionShortcutModifierFamily,
    editorPreference: oneOf(legacy.editorPreference, [
      "auto", "cursor", "vscode", "vscode-insiders", "zed", "xcode", "system-default",
    ]) ?? defaults.editorPreference,
    observedWindowHours: Math.round(clamp(
      number(legacy.observedWindowHours) ?? defaults.observedWindowHours,
      1,
      168,
    )),
    launchAtLogin: defaults.launchAtLogin,
    chatVisibility: migratedChatVisibility(legacy.chatVisibility),
  });
}

function migratedPillScreen(
  mode: unknown,
  value: unknown,
): AppSettings["pillScreen"] {
  if (mode !== "specificScreen" || typeof value !== "string") return defaults.pillScreen;
  try {
    const identifier = record(JSON.parse(Buffer.from(value, "base64").toString("utf8")));
    const displayId = number(identifier?.displayID);
    const name = identifier?.localizedName;
    return displayId != null && Number.isInteger(displayId)
      && displayId >= 0 && displayId <= 4_294_967_295
      && typeof name === "string" && name.length > 0 && name.length <= 128
      ? { mode: "specific", displayId, name }
      : defaults.pillScreen;
  } catch {
    return defaults.pillScreen;
  }
}

function migratedFullScreenPolicy(value: unknown): AppSettings["fullScreenPolicy"] {
  return oneOf(value, ["onDemand", "alwaysHide", "alwaysShow"]) ?? "onDemand";
}

function migratedChatVisibility(value: unknown): AppSettings["chatVisibility"] {
  try {
    const decoded = typeof value === "string"
      ? JSON.parse(Buffer.from(value, "base64").toString("utf8"))
      : value;
    return chatVisibilitySchema.parse(record(decoded) ?? {});
  } catch {
    return { ...defaultChatVisibility };
  }
}

function rawValue(value: string): string | number | boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  const number = Number(value);
  return value && Number.isFinite(number) ? number : value;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function oneOf<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return typeof value === "string" && values.includes(value as T) ? value as T : undefined;
}

function customHotkeyCombo(value: unknown): AppSettings["customHotkeyCombo"] | undefined {
  const parsed = appSettingsSchema.shape.customHotkeyCombo.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
