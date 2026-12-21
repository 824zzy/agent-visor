import CoreGraphics
import Foundation

/// Placement phase used by the overflow presentation for grouping.
///
/// This menu-only projection does not define lifecycle status or tone;
/// `NativeMenuStatusPresentation` keeps those meanings tied to explicit
/// lifecycle evidence. An inactive marker changes tone without changing
/// the Ready lifecycle label.
public enum NativeMenuDisplayPhase {
    public static func phase(for pill: NativeHelperPill) -> NativeHelperPillPhase {
        guard let attentionTier = pill.attentionTier else { return pill.phase }
        switch attentionTier {
        case .needsYou: return .needsYou
        case .ready, .acknowledgedReady: return .ready
        case .working: return .working
        case .history: return .history
        }
    }
}

/// Keeps native status meaning independent from the menu-only display tier.
/// Inactive Ready pills use a neutral tone while retaining their Ready label.
public enum NativeMenuStatusPresentation {
    public static func status(for pill: NativeHelperPill) -> String {
        if let lifecycleStatus = pill.lifecycleStatus {
            return label(for: lifecycleStatus)
        }
        return legacyPresentation(for: pill.inspector?.status, phase: pill.phase).label
    }

    public static func tone(for pill: NativeHelperPill) -> NativeHelperPillPhase {
        if let lifecycleStatus = pill.lifecycleStatus {
            // Green is completion attention here, not a claim of live presence.
            // The daemon includes an owner only for a supported Open action.
            if (lifecycleStatus == .saved || lifecycleStatus == .closed || lifecycleStatus == .unavailable),
               pill.owner != nil, pill.attentionTier == .ready, pill.completionUnseen == true {
                return .ready
            }
            if lifecycleStatus == .ready && pill.inactive == true && pill.completionUnseen != true {
                return .history
            }
            return tone(for: lifecycleStatus)
        }
        return legacyPresentation(for: pill.inspector?.status, phase: pill.phase).tone
    }

    public static func dotPresentation(for pill: NativeHelperPill) -> NativeMenuStatusDotPresentation {
        NativeMenuStatusDotPresentation.resolve(for: pill)
    }

    private static func label(for lifecycleStatus: NativeHelperLifecycleStatus) -> String {
        switch lifecycleStatus {
        case .needsYou: return "Needs you"
        case .ready: return "Ready"
        case .working: return "Working"
        case .saved: return "Saved"
        case .closed: return "Closed"
        case .unavailable: return "Status unavailable"
        case .historical: return "Historical"
        }
    }

    private static func tone(for lifecycleStatus: NativeHelperLifecycleStatus) -> NativeHelperPillPhase {
        switch lifecycleStatus {
        case .needsYou: return .needsYou
        case .ready: return .ready
        case .working: return .working
        case .saved, .closed, .unavailable, .historical: return .history
        }
    }

    private static func fallbackStatus(for phase: NativeHelperPillPhase) -> String {
        switch phase {
        case .needsYou: return "Needs you"
        case .ready: return "Ready"
        case .working: return "Working"
        case .history: return "Historical"
        }
    }

    private static func legacyPresentation(
        for inspectorStatus: String?,
        phase: NativeHelperPillPhase
    ) -> (label: String, tone: NativeHelperPillPhase) {
        switch inspectorStatus?.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "Needs attention", "Needs you": return ("Needs you", .needsYou)
        case "Ready", "Ready to continue": return ("Ready", .ready)
        case "Working", "In progress": return ("Working", .working)
        case "Closed", "Ended": return ("Closed", .history)
        case "Status unavailable": return ("Status unavailable", .history)
        case "Recent", "Historical": return ("Historical", .history)
        default:
            return (fallbackStatus(for: phase), phase)
        }
    }
}

/// Independent primary and optional satellite dot tones for a session pill.
/// Shared across the menu bar pill, overflow popover, and hover detail card
/// without altering lifecycle status or ready-attention eligibility.
public struct NativeMenuStatusDotPresentation: Equatable, Sendable {
    public let primaryTone: NativeHelperPillPhase
    public let satelliteTone: NativeHelperPillPhase?

    public var hasSatelliteDot: Bool { satelliteTone != nil }

    public init(primaryTone: NativeHelperPillPhase, satelliteTone: NativeHelperPillPhase?) {
        self.primaryTone = primaryTone
        self.satelliteTone = satelliteTone
    }

    public static func resolve(for pill: NativeHelperPill) -> Self {
        let hasRunningSubagents = (pill.backgroundAgentCount ?? 0) > 0
        let lifecycleTone = NativeMenuStatusPresentation.tone(for: pill)
        let isWorking = pill.lifecycleStatus == .working
            || (pill.lifecycleStatus == nil && lifecycleTone == .working)
        let primaryTone: NativeHelperPillPhase =
            isWorking && hasRunningSubagents && pill.mainAgentReady == true
            ? .ready
            : lifecycleTone
        let satelliteTone: NativeHelperPillPhase? = hasRunningSubagents ? .working : nil
        return Self(primaryTone: primaryTone, satelliteTone: satelliteTone)
    }
}

/// Shared geometry and capsule width reservation for macOS menu bar pills.
public enum NativeMenuPillMetrics {
    public static let singleDotDiameter: CGFloat = 6
    public static let dotGap: CGFloat = 2
    public static let satelliteDotDiameter: CGFloat = 4
    public static let twoDotIconWidth: CGFloat = singleDotDiameter + dotGap + satelliteDotDiameter
    public static let singleDotWidthAllowance: CGFloat = 9
    public static let twoDotExtraWidthAllowance: CGFloat = twoDotIconWidth - singleDotDiameter
    public static let twoDotWidthAllowance: CGFloat = singleDotWidthAllowance + twoDotExtraWidthAllowance
    public static let minimumCapsuleWidth: CGFloat = 28

    public static func dotWidthAllowance(
        includesDot: Bool,
        hasRunningSubagents: Bool
    ) -> CGFloat {
        guard includesDot else { return 0 }
        return hasRunningSubagents ? twoDotWidthAllowance : singleDotWidthAllowance
    }

    public static func capsuleWidth(
        textWidth: CGFloat,
        includesDot: Bool,
        hasRunningSubagents: Bool = false,
        padding: CGFloat
    ) -> CGFloat {
        max(
            minimumCapsuleWidth,
            ceil(textWidth)
                + dotWidthAllowance(includesDot: includesDot, hasRunningSubagents: hasRunningSubagents)
                + 2 * padding
        )
    }
}
