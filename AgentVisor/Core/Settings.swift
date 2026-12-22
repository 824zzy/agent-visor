//
//  Settings.swift
//  AgentVisor
//
//  App settings manager using UserDefaults
//

import AppKit
import AgentVisorCore
import Foundation

/// Available notification sounds
enum NotificationSound: String, CaseIterable {
    case none = "None"
    case pop = "Pop"
    case ping = "Ping"
    case tink = "Tink"
    case glass = "Glass"
    case blow = "Blow"
    case bottle = "Bottle"
    case frog = "Frog"
    case funk = "Funk"
    case hero = "Hero"
    case morse = "Morse"
    case purr = "Purr"
    case sosumi = "Sosumi"
    case submarine = "Submarine"
    case basso = "Basso"

    /// The system sound name to use with NSSound, or nil for no sound
    var soundName: String? {
        self == .none ? nil : rawValue
    }
}

/// Which color flavor to render the app in. `system` follows macOS's
/// global appearance (so a user with Auto-switch sees the app flip with
/// sunset/sunrise); `dark` pins Catppuccin Mocha; `light` pins
/// Catppuccin Latte. Pills/menu-bar chrome stay dark in all modes.
enum AppearanceMode: String, CaseIterable {
    case system
    case dark
    case light

    var displayLabel: String {
        switch self {
        case .system: return "System"
        case .dark:   return "Dark"
        case .light:  return "Light"
        }
    }

    /// Resolve to a concrete light/dark choice. `.system` reads the
    /// current effective NSAppearance off the running app and reports
    /// the side that matches. This is the value `Catppuccin.active`
    /// keys on, so token reads stay in lockstep with native chrome.
    var resolved: ResolvedAppearance {
        switch self {
        case .light: return .light
        case .dark:  return .dark
        case .system:
            return SystemAppearance.current()
        }
    }
}

/// Concrete light-or-dark outcome after `.system` resolution. Tokens
/// (`Catppuccin.active`, NSWindow.appearance) read from this, never
/// directly from `AppearanceMode`.
enum ResolvedAppearance: String {
    case light
    case dark
}

/// Reads the OS's effective appearance synchronously off main-actor.
/// Wraps `NSApp.effectiveAppearance.bestMatch(among:)` so the
/// `.system` case can resolve without taking a SwiftUI Environment
/// dependency (callers reach this from non-View contexts too).
enum SystemAppearance {
    static func current() -> ResolvedAppearance {
        // `NSApp` may be nil very early in launch; default to dark
        // (the app's historical default).
        let appearance = NSApp?.effectiveAppearance ?? NSAppearance(named: .darkAqua)
        guard let appearance else { return .dark }
        let match = appearance.bestMatch(from: [.aqua, .darkAqua])
        return match == .darkAqua ? .dark : .light
    }
}

typealias FullScreenPolicy = FullScreenPillPolicy


/// Which modifier double-tap toggles the notch. `off` disables the
/// global hotkey entirely. `custom` switches to a single-press chord
/// stored in `AppSettings.customCombo`.
enum HotkeyTrigger: String, CaseIterable {
    case off
    case cmd
    case ctrl
    case option
    case shift
    case custom

    var displayLabel: String {
        switch self {
        case .off: return "Off"
        case .cmd: return "Double-tap \u{2318}"   // ⌘
        case .ctrl: return "Double-tap \u{2303}"  // ⌃
        case .option: return "Double-tap \u{2325}" // ⌥
        case .shift: return "Double-tap \u{21E7}" // ⇧
        case .custom: return "Custom shortcut"
        }
    }
}

enum AppSettings {
    private static let defaults = UserDefaults.standard

    // MARK: - Keys

    private enum Keys {
        static let notificationSound = "notificationSound"
        static let hotkeyTrigger = "hotkeyTrigger"
        static let customHotkeyCombo = "customHotkeyCombo"
        static let sessionShortcutModifierFamily = "sessionShortcutModifierFamily"
        /// Original defaults key, kept so upgrades preserve the chosen scale.
        static let contentFontScale = "chatFontScale"
        static let appearance = "appearance"
        static let fullScreenPolicy = "fullScreenPolicy"
        static let pillsEnabled = "pillsEnabled"
        static let codexUsageGlanceEnabled = "codexUsageGlanceEnabled"
        static let claudeUsageGlanceEnabled = "claudeUsageGlanceEnabled"
        static let connectedCodexEnabled = "connectedCodexEnabled"
        static let connectedCodexActivationDate = "connectedCodexActivationDate"
        static let connectedCodexLaunchEnvironmentOwned = "connectedCodexLaunchEnvironmentOwned"
        static let lastNotifiedUpdateVersion = "lastNotifiedUpdateVersion"
        static let zedThreadRevealEnabled = "zedThreadRevealEnabled"
        nonisolated static let observedWindowHours = "observedWindowHours"
    }

    // MARK: - Shared Content Font Scale

    /// Persistent multiplier for Sessions browser typography. Keep the
    /// original UserDefaults key so upgrades preserve the chosen percentage.
    static let contentFontScaleMin: Double = 0.8
    static let contentFontScaleMax: Double = 2.5
    static let contentFontScaleStep: Double = 0.1

    static var contentFontScale: Double {
        get {
            let raw = defaults.object(forKey: Keys.contentFontScale) as? Double ?? 1.0
            return min(max(raw, contentFontScaleMin), contentFontScaleMax)
        }
        set {
            let clamped = min(max(newValue, contentFontScaleMin), contentFontScaleMax)
            // Round to 1 decimal so 0.1 increments don't accumulate float drift.
            let rounded = (clamped * 10).rounded() / 10
            defaults.set(rounded, forKey: Keys.contentFontScale)
        }
    }

    // MARK: - Notification Sound

    /// The sound to play when Claude finishes and is ready for input
    static var notificationSound: NotificationSound {
        get {
            guard let rawValue = defaults.string(forKey: Keys.notificationSound),
                  let sound = NotificationSound(rawValue: rawValue) else {
                return .pop // Default to Pop
            }
            return sound
        }
        set {
            defaults.set(newValue.rawValue, forKey: Keys.notificationSound)
        }
    }

    static var lastNotifiedUpdateVersion: String? {
        get { defaults.string(forKey: Keys.lastNotifiedUpdateVersion) }
        set {
            if let newValue {
                defaults.set(newValue, forKey: Keys.lastNotifiedUpdateVersion)
            } else {
                defaults.removeObject(forKey: Keys.lastNotifiedUpdateVersion)
            }
        }
    }

    // MARK: - Zed

    /// Whether a Zed pill click may drive Zed's own sidebar-filter
    /// keystrokes to reveal the exact thread.
    ///
    /// Zed has no existing-thread deeplink and no accessible row tree, so
    /// exact navigation uses Zed's stock keyboard actions. The sequence
    /// opens the command palette, dispatches Focus Workspace Sidebar, then
    /// uses its filter; it never types directly into the current editor. The
    /// result is verified against Zed's serialized Agent Panel thread id.
    /// Users with remapped Zed navigation keys can turn this off and keep
    /// activation plus the exact thread-name toast.
    static var zedThreadRevealEnabled: Bool {
        get {
            defaults.object(forKey: Keys.zedThreadRevealEnabled) as? Bool ?? true
        }
        set {
            defaults.set(newValue, forKey: Keys.zedThreadRevealEnabled)
        }
    }

    // MARK: - Global Hotkey

    /// Modifier whose double-tap toggles the notch. Defaults to `.shift`
    /// since it doesn't conflict with copy/paste or terminal interrupt.
    static var hotkeyTrigger: HotkeyTrigger {
        get {
            guard let raw = defaults.string(forKey: Keys.hotkeyTrigger),
                  let trigger = HotkeyTrigger(rawValue: raw) else {
                return .shift
            }
            return trigger
        }
        set {
            defaults.set(newValue.rawValue, forKey: Keys.hotkeyTrigger)
        }
    }

    /// Single-press chord used when `hotkeyTrigger == .custom`. Nil
    /// means no combo recorded yet — the manager treats `.custom + nil`
    /// the same as `.off`.
    static var customCombo: KeyCombo? {
        get {
            guard let s = defaults.string(forKey: Keys.customHotkeyCombo) else { return nil }
            return KeyCombo.fromSerialized(s)
        }
        set {
            if let combo = newValue {
                defaults.set(combo.serialized(), forKey: Keys.customHotkeyCombo)
            } else {
                defaults.removeObject(forKey: Keys.customHotkeyCombo)
            }
        }
    }

    static var sessionShortcutModifierFamily: SessionShortcutModifierFamily {
        get {
            guard let raw = defaults.string(forKey: Keys.sessionShortcutModifierFamily),
                  let family = SessionShortcutModifierFamily(rawValue: raw) else {
                return .defaultFamily
            }
            return family
        }
        set {
            defaults.set(newValue.rawValue, forKey: Keys.sessionShortcutModifierFamily)
        }
    }

    // MARK: - Appearance

    /// Light, dark, or system appearance for Agent Visor surfaces.
    /// (Catppuccin Mocha) so existing users see no surprise on upgrade.
    /// Read off the main thread is safe — UserDefaults is thread-safe and
    /// `SelectionColorOverride`'s NSColor swizzle relies on this property
    /// without bouncing through the @MainActor `AppearanceSelector`.
    static var appearance: AppearanceMode {
        get {
            guard let raw = defaults.string(forKey: Keys.appearance),
                  let mode = AppearanceMode(rawValue: raw) else {
                return .dark
            }
            return mode
        }
        set {
            defaults.set(newValue.rawValue, forKey: Keys.appearance)
        }
    }

    // MARK: - Full-screen policy

    /// How the pill strip behaves on its configured screen while a native
    /// full-screen window is active. Legacy `media` and `never` values
    /// migrate to the safer on-demand default; `alwaysShow` must be selected
    /// explicitly under the current policy model.
    static var fullScreenPolicy: FullScreenPolicy {
        get {
            FullScreenPillPolicy.fromPersistedValue(
                defaults.string(forKey: Keys.fullScreenPolicy)
            )
        }
        set {
            defaults.set(newValue.rawValue, forKey: Keys.fullScreenPolicy)
        }
    }

    // MARK: - Pills

    /// Whether the menu-bar pill strip renders. When false, the
    /// `PillsStripWindow` hides itself entirely so AX surface stays
    /// clean; some users prefer a quieter menu bar.
    static var pillsEnabled: Bool {
        get {
            // `bool(forKey:)` returns false for "no value yet", which
            // would silently disable pills on first launch — wrong
            // default. Use `object(forKey:)` to distinguish unset
            // from explicit false.
            guard let stored = defaults.object(forKey: Keys.pillsEnabled) as? Bool else {
                return true
            }
            return stored
        }
        set {
            defaults.set(newValue, forKey: Keys.pillsEnabled)
        }
    }

    static var codexUsageGlanceEnabled: Bool {
        get {
            guard let stored = defaults.object(forKey: Keys.codexUsageGlanceEnabled) as? Bool else {
                return true
            }
            return stored
        }
        set {
            defaults.set(newValue, forKey: Keys.codexUsageGlanceEnabled)
        }
    }

    static var claudeUsageGlanceEnabled: Bool {
        get {
            guard let stored = defaults.object(forKey: Keys.claudeUsageGlanceEnabled) as? Bool else {
                return true
            }
            return stored
        }
        set {
            defaults.set(newValue, forKey: Keys.claudeUsageGlanceEnabled)
        }
    }

    // MARK: - Connected Codex

    static var connectedCodexEnabled: Bool {
        get {
            defaults.object(forKey: Keys.connectedCodexEnabled) as? Bool ?? false
        }
        set {
            defaults.set(newValue, forKey: Keys.connectedCodexEnabled)
        }
    }

    static var connectedCodexActivationDate: Date? {
        get {
            defaults.object(forKey: Keys.connectedCodexActivationDate) as? Date
        }
        set {
            if let newValue {
                defaults.set(newValue, forKey: Keys.connectedCodexActivationDate)
            } else {
                defaults.removeObject(forKey: Keys.connectedCodexActivationDate)
            }
        }
    }

    static var connectedCodexLaunchEnvironmentOwned: Bool {
        get {
            defaults.object(forKey: Keys.connectedCodexLaunchEnvironmentOwned) as? Bool ?? false
        }
        set {
            defaults.set(newValue, forKey: Keys.connectedCodexLaunchEnvironmentOwned)
        }
    }

    static var hasConnectedCodexLaunchEnvironmentOwnershipRecord: Bool {
        defaults.object(forKey: Keys.connectedCodexLaunchEnvironmentOwned) != nil
    }

    // MARK: - Observed-agent window

    /// How recently a Codex GUI thread, Cursor IDE thread, or Zed-hosted
    /// thread must have been active to count as "live". These run inside a
    /// shared app/agent process with no reliable per-thread PID, so liveness
    /// is a recency heuristic rather than a real signal — this window is that
    /// heuristic. Terminal claude-code sessions have real per-process PIDs
    /// and hook events, so they ignore this entirely. Stored in whole hours;
    /// clamped to a sane range.
    nonisolated static let observedWindowHoursMin: Int = 1
    nonisolated static let observedWindowHoursMax: Int = 168   // 1 week
    nonisolated static let observedWindowHoursDefault: Int = 42

    nonisolated static var observedWindowHours: Int {
        get {
            let raw = UserDefaults.standard.object(forKey: Keys.observedWindowHours) as? Int ?? observedWindowHoursDefault
            return min(max(raw, observedWindowHoursMin), observedWindowHoursMax)
        }
        set {
            let clamped = min(max(newValue, observedWindowHoursMin), observedWindowHoursMax)
            UserDefaults.standard.set(clamped, forKey: Keys.observedWindowHours)
        }
    }

    /// The observed-agent window in seconds, for discovery/prune liveness
    /// checks. Reads `observedWindowHours` so it's safe off the main thread
    /// (UserDefaults is thread-safe), which discovery/prune require.
    nonisolated static var observedWindowSeconds: TimeInterval {
        TimeInterval(observedWindowHours) * 3600
    }

}
