import CoreGraphics
import Foundation

/// Last complete measurement on the pill display. A dimmed menu can remain
/// unreadable for the entire time the user works on the other monitor.
struct RetainedMenuEdge {
    // Two half-second refreshes plus timer tolerance. Extra layout passes during
    // animations must neither exhaust this interval nor restart it.
    private static let focusGrace: TimeInterval = 1.25

    private struct VerifiedEdge {
        let displayID: UInt32
        let screen: CGRect
        let ownerPID: pid_t
        let edge: CGFloat
        var confirmedAt: TimeInterval
        var confirmedElsewhere: Bool
    }

    private var verified: VerifiedEdge?
    var hasMeasurement: Bool { verified != nil }

    mutating func reset() {
        verified = nil
    }

    // Space notifications are global, including fullscreen on another display.
    // Only an already confirmed inactive menu can survive. The immediately
    // following resolve still checks focus, owner, display and the original deadline.
    mutating func spaceDidChange(separateSpaces: Bool) {
        if !separateSpaces || verified?.confirmedElsewhere != true { reset() }
    }

    mutating func resolve(
        displayID: UInt32,
        screen: CGRect,
        ownerPID: pid_t?,
        measuredEdge: CGFloat?,
        focus: NativeMenuOwnerProbe.Focus,
        now: TimeInterval,
        isTrusted: Bool,
        ownerAlive: (pid_t) -> Bool
    ) -> CGFloat? {
        // Any failed safety check discards the reading, including during a focus gap.
        let previous = verified
        verified = nil
        guard isTrusted, now.isFinite, displayID != kCGNullDirectDisplay,
              !screen.isInfinite, screen.size.width > 0, screen.size.height > 0,
              [screen.minX, screen.minY, screen.maxX, screen.maxY].allSatisfy(\.isFinite)
        else { return nil }

        if let measuredEdge {
            guard let ownerPID, ownerPID > 0,
                  measuredEdge > screen.minX, measuredEdge < screen.maxX else { return nil }
            verified = VerifiedEdge(
                displayID: displayID, screen: screen, ownerPID: ownerPID, edge: measuredEdge,
                confirmedAt: now, confirmedElsewhere: false
            )
            return measuredEdge
        }

        guard var previous,
              previous.displayID == displayID, previous.screen == screen,
              ownerPID == nil || ownerPID == previous.ownerPID,
              ownerAlive(previous.ownerPID) else { return nil }
        switch focus {
        case .local:
            return nil
        case .elsewhere:
            previous.confirmedAt = now
            previous.confirmedElsewhere = true
        case .unknown:
            guard (0...Self.focusGrace).contains(now - previous.confirmedAt) else { return nil }
            // A miss on the first poll after switching can be retried, but it
            // cannot open the left lane without evidence that focus moved away.
            verified = previous
            return previous.confirmedElsewhere ? previous.edge : nil
        }
        verified = previous
        return previous.edge
    }
}
