import CoreGraphics
import Foundation

/// Last complete measurement on the pill display. A dimmed menu can remain
/// unreadable for the entire time the user works on the other monitor.
struct RetainedMenuEdge {
    private struct VerifiedEdge {
        let displayID: UInt32
        let screen: CGRect
        let ownerPID: pid_t
        let edge: CGFloat
    }

    private var verified: VerifiedEdge?

    mutating func reset() {
        verified = nil
    }

    mutating func resolve(
        displayID: UInt32,
        screen: CGRect,
        ownerPID: pid_t?,
        measuredEdge: CGFloat?,
        isInactive: Bool,
        isTrusted: Bool,
        ownerAlive: (pid_t) -> Bool
    ) -> CGFloat? {
        // Only a fresh measurement or a confirmed inactive menu can survive this pass.
        let previous = verified
        verified = nil
        guard isTrusted, displayID != kCGNullDirectDisplay,
              !screen.isInfinite, screen.size.width > 0, screen.size.height > 0,
              [screen.minX, screen.minY, screen.maxX, screen.maxY].allSatisfy(\.isFinite)
        else { return nil }

        if let measuredEdge {
            guard let ownerPID, ownerPID > 0,
                  measuredEdge > screen.minX, measuredEdge < screen.maxX else { return nil }
            verified = VerifiedEdge(
                displayID: displayID, screen: screen, ownerPID: ownerPID, edge: measuredEdge
            )
            return measuredEdge
        }

        guard isInactive, let previous,
              previous.displayID == displayID, previous.screen == screen,
              ownerPID == nil || ownerPID == previous.ownerPID,
              ownerAlive(previous.ownerPID) else { return nil }
        verified = previous
        return previous.edge
    }
}
