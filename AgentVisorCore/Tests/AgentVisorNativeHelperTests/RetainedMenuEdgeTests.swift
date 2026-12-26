import AppKit
import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

final class RetainedMenuEdgeTests: XCTestCase {
    private let external = CGRect(x: 0, y: 0, width: 2560, height: 1440)
    private let laptop = CGRect(x: 406, y: 1440, width: 1512, height: 982)
    private var policy = RetainedMenuEdge()

    private func resolve(
        owner: pid_t? = nil, edge: CGFloat? = nil, focus: NativeMenuOwnerProbe.Focus = .elsewhere,
        now: TimeInterval = 0,
        display: UInt32 = 3, frame: CGRect? = nil, trusted: Bool = true, alive: Bool = true
    ) -> CGFloat? {
        policy.resolve(
            displayID: display, screen: frame ?? external, ownerPID: owner, measuredEdge: edge,
            focus: focus, now: now, isTrusted: trusted, ownerAlive: { _ in alive }
        )
    }

    func testSwitchingMonitorsKeepsBothLanesUntilTheMenuCanBeRemeasured() {
        // Two trips to the other monitor. Each lasts 26 seconds at the half-second refresh rate.
        var tray: CGFloat?
        for menuEnd: CGFloat in [364, 648] {
            for tick in 0...52 {
                let focused = tick == 0 ? external : laptop
                let focus = NativeMenuOwnerProbe.focus(
                    on: external, screens: [external, laptop],
                    focusedWindow: focused.insetBy(dx: 40, dy: 40)
                )
                // The inactive bar can lose either the hits or just the item frames.
                let reading = NativeMenuOwnerProbe.measure(
                    readOwner: { tick.isMultiple(of: 2) ? .owner(42) : .unavailable },
                    readEdge: { _ in tick == 0 ? menuEnd : nil }
                )
                let edge = resolve(
                    owner: reading.owner.pid, edge: reading.edge, focus: focus, now: Double(tick) * 0.5
                )
                tray = NativeMenuController.resolvedTrayEdge(
                    observed: focus == .elsewhere ? nil : 2028, previous: tray,
                    menuRetained: reading.edge == nil && edge != nil
                )
                let bounds = NativeMenuController.layoutBounds(
                    screenFrame: external, visibleFrame: external,
                    measuredAppMenuEdge: edge, measuredTrayEdge: tray
                )
                XCTAssertEqual(bounds.leftWidth, 1278 - menuEnd)
                XCTAssertEqual(bounds.rightWidth, 746)
            }
        }
    }

    func testTransientFocusFailuresKeepTheSamePillsInBothLanesAndOverflow() {
        let widths: [CGFloat] = [108, 98, 143, 143, 143, 112, 86, 68] + Array(repeating: 130, count: 10)
        let pills = widths.enumerated().map {
            PillBarPacker.Candidate(id: String($0.offset), pillWidth: $0.element)
        }
        var tray: CGFloat?
        func layout(_ window: CGRect?, at time: TimeInterval) -> PillBarPacker.PackResult {
            let focus = NativeMenuOwnerProbe.focus(
                on: external, screens: [external, laptop], focusedWindow: window
            )
            // Only the external display reports a readable menu and status item.
            let readable = window == external
            let edge = resolve(
                owner: readable ? 42 : nil, edge: readable ? 372 : nil, focus: focus, now: time
            )
            tray = NativeMenuController.resolvedTrayEdge(
                observed: readable ? 2002 : nil, previous: tray,
                menuRetained: !readable && edge != nil
            )
            let bounds = NativeMenuController.layoutBounds(
                screenFrame: external, visibleFrame: external,
                measuredAppMenuEdge: edge, measuredTrayEdge: tray
            )
            return PillBarPacker.pack(
                candidates: pills, leftMax: bounds.leftWidth, rightMax: bounds.rightWidth,
                standardProfile: .init(density: .standard, pillSpacing: 4, widthReduction: 0),
                pressureProfile: .init(density: .pressure, pillSpacing: 3, widthReduction: 4),
                overflowPillWidthFor: { _ in 36 }
            )
        }

        let baseline = layout(external, at: 0)
        XCTAssertFalse(baseline.leftVisibleIds.isEmpty)
        XCTAssertFalse(baseline.rightVisibleIds.isEmpty)
        XCTAssertFalse(baseline.hiddenIds.isEmpty)
        let away = laptop.insetBy(dx: 40, dy: 40)
        let trip: [CGRect?] = [away, nil, .zero, away, external]
        for (index, window) in (trip + trip).enumerated() {
            XCTAssertEqual(layout(window, at: Double(index + 1) * 0.5), baseline, "poll \(index + 1)")
        }
    }

    func testRemoteFullscreenEntryAndExitPreserveBothLanesUntilFocusReturns() {
        let menuEnd: CGFloat = 123
        func lanes(_ edge: CGFloat?) -> [CGFloat] {
            let bounds = NativeMenuController.layoutBounds(
                screenFrame: external, visibleFrame: external, measuredAppMenuEdge: edge, measuredTrayEdge: 2013
            )
            return [bounds.leftWidth, bounds.rightWidth]
        }
        let baseline = lanes(resolve(owner: 42, edge: menuEnd, focus: .local))
        XCTAssertEqual(baseline, [1155, 731])
        XCTAssertEqual(lanes(resolve(focus: .elsewhere, now: 1)), baseline)
        // Both entering and leaving fullscreen on the laptop post a global Space change.
        for time in [1.5, 5.0] {
            policy.spaceDidChange(separateSpaces: true)
            XCTAssertEqual(lanes(resolve(focus: .unknown, now: time)), baseline)
            for tick in 1...6 {
                XCTAssertEqual(lanes(resolve(focus: .elsewhere, now: time + Double(tick) / 2)), baseline)
            }
        }
        XCTAssertEqual(lanes(resolve(owner: 42, edge: menuEnd, focus: .local, now: 9)), baseline)
    }

    func testSpaceChangesCannotKeepLocalUnconfirmedOrSharedMenus() {
        XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
        policy.spaceDidChange(separateSpaces: true)
        XCTAssertNil(resolve(focus: .elsewhere))

        XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
        XCTAssertEqual(resolve(focus: .elsewhere), 364)
        policy.spaceDidChange(separateSpaces: false)
        XCTAssertNil(resolve(focus: .elsewhere))

        XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
        XCTAssertEqual(resolve(focus: .elsewhere), 364)
        policy.spaceDidChange(separateSpaces: true)
        XCTAssertNil(resolve(focus: .local))
        XCTAssertNil(resolve(focus: .elsewhere))
    }

    func testRemoteSpaceNotificationsCannotRenewTheFocusGracePeriod() {
        XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
        XCTAssertEqual(resolve(focus: .elsewhere, now: 1), 364)
        policy.spaceDidChange(separateSpaces: true)
        XCTAssertEqual(resolve(focus: .unknown, now: 2.25), 364)
        policy.spaceDidChange(separateSpaces: true)
        XCTAssertNil(resolve(focus: .unknown, now: 2.26))
        XCTAssertFalse(policy.hasMeasurement)
    }

    func testMissingFocusCannotEstablishOrExtendInactiveStatus() {
        XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
        XCTAssertNil(resolve(focus: .unknown, now: 0.1))
        XCTAssertTrue(policy.hasMeasurement)
        // The first poll after switching failed. A successful retry can still use the measurement.
        XCTAssertEqual(resolve(focus: .elsewhere, now: 0.5), 364)
        XCTAssertEqual(resolve(focus: .unknown, now: 1), 364)
        XCTAssertEqual(resolve(focus: .unknown, now: 1.75), 364)
        XCTAssertNil(resolve(focus: .unknown, now: 1.8))
        XCTAssertFalse(policy.hasMeasurement)
        XCTAssertNil(resolve(focus: .elsewhere, now: 2))
    }

    func testConfirmedFocusRefreshesTheGracePeriodButANewMenuDoesNotInheritIt() {
        XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
        XCTAssertEqual(resolve(focus: .elsewhere, now: 1), 364)
        XCTAssertEqual(resolve(focus: .unknown, now: 1.5), 364)
        XCTAssertEqual(resolve(focus: .elsewhere, now: 2), 364)
        XCTAssertEqual(resolve(focus: .unknown, now: 3), 364)
        XCTAssertEqual(resolve(owner: 55, edge: 640, focus: .local, now: 3.1), 640)
        XCTAssertNil(resolve(focus: .unknown, now: 3.2))
    }

    func testGraceNeverOverridesInvalidation() {
        func check(_ invalidate: () -> CGFloat?) {
            XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
            XCTAssertEqual(resolve(focus: .elsewhere, now: 1), 364)
            XCTAssertEqual(resolve(focus: .unknown, now: 1.1), 364)
            XCTAssertNil(invalidate())
            XCTAssertNil(resolve(focus: .elsewhere, now: 1.3))
        }
        check { resolve(focus: .local, now: 1.2) }
        check { resolve(owner: 55, focus: .unknown, now: 1.2) }
        check { resolve(focus: .unknown, now: 1.2, alive: false) }
        check { resolve(focus: .unknown, now: 1.2, trusted: false) }
        check { resolve(focus: .unknown, now: 1.2, display: 4) }
        check { resolve(focus: .unknown, now: 1.2, frame: laptop) }
        check {
            policy.reset()
            return resolve(focus: .unknown, now: 1.2)
        }
    }

    func testPartialTrayReadCannotExpandAnInactiveLaneButNewIconsStillTakeSpace() {
        let resolveTray = NativeMenuController.resolvedTrayEdge
        XCTAssertEqual(resolveTray(2200, 2028, true), 2028)
        XCTAssertEqual(resolveTray(1900, 2028, true), 1900)
        XCTAssertEqual(resolveTray(nil, 2028, false), 2028)
        XCTAssertEqual(resolveTray(2200, 2028, false), 2200)
        XCTAssertNil(resolveTray(nil, nil, true))
    }

    func testNewTrayIconContractsRetainedLaneEvenWhenOnlyAnotherDisplayHasWindows() {
        let left = external.offsetBy(dx: -2560, dy: 0)
        let measured = StatusTrayLayoutPolicy.resolvedLeftEdge(
            targetScreenRect: left,
            windowListFrames: [CGRect(x: 1500, y: 0, width: 30, height: 26)],
            accessibilityFrames: { [CGRect(x: -730, y: 2, width: 50, height: 24)] },
            ownItemMinX: -634
        )
        let contracted = NativeMenuController.resolvedTrayEdge(
            observed: measured, previous: -634, menuRetained: true
        )
        XCTAssertEqual(contracted, -730)
        // A partial read while the display is dimmed must not reopen the lane.
        let partial = NativeMenuController.resolvedTrayEdge(
            observed: -634, previous: contracted, menuRetained: true
        )
        XCTAssertEqual(partial, -730)
        let bounds = NativeMenuController.layoutBounds(
            screenFrame: left, visibleFrame: left,
            measuredAppMenuEdge: -2200, measuredTrayEdge: partial
        )
        XCTAssertEqual(bounds.rightWidth, 548)
    }

    func testNegativeOriginKeepsAbsoluteCoordinates() {
        let left = external.offsetBy(dx: -2560, dy: 0)
        XCTAssertEqual(resolve(owner: 42, edge: -2139.5, focus: .local, frame: left), -2139.5)
        XCTAssertEqual(resolve(frame: left), -2139.5)
    }

    func testFreshMeasurementReplacesOldOwnerEvenWhileInactive() {
        XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
        XCTAssertEqual(resolve(owner: 55, edge: 700), 700)
        XCTAssertEqual(resolve(owner: 55), 700)
        XCTAssertNil(resolve(owner: 42))
        XCTAssertNil(resolve())
    }

    func testColdStartAndResetRequireACompleteMeasurement() {
        XCTAssertNil(resolve())
        XCTAssertNil(resolve(owner: 42))
        XCTAssertEqual(resolve(owner: 42, edge: 364), 364)
        policy.reset()
        XCTAssertNil(resolve())
        XCTAssertEqual(resolve(owner: 42, edge: 480), 480)
        XCTAssertEqual(resolve(), 480)
    }

    func testUnsafeReadingsDiscardThePreviousBoundary() {
        func check(_ reason: String, _ invalid: () -> CGFloat?) {
            XCTAssertEqual(resolve(owner: 42, edge: 364, focus: .local), 364)
            XCTAssertNil(invalid(), reason)
            XCTAssertNil(resolve(), reason)
        }

        check("unreadable active menu") { resolve(owner: 42, focus: .local) }
        check("different owner") { resolve(owner: 55) }
        check("terminated owner") { resolve(alive: false) }
        check("trust revoked") { resolve(trusted: false) }
        check("untrusted measurement") { resolve(owner: 42, edge: 500, trusted: false) }
        check("display replaced") { resolve(display: 4) }
        check("display moved") { resolve(frame: external.offsetBy(dx: 10, dy: 0)) }
        check("invalid display") { resolve(display: 0) }
        check("unverified edge") { resolve(edge: 364) }
        check("invalid owner") { resolve(owner: -1, edge: 364) }
        for frame in [CGRect.zero, .infinite, CGRect(x: CGFloat.nan, y: 0, width: 50, height: 50)] {
            check("invalid frame") { resolve(frame: frame) }
        }
        for edge: CGFloat in [.nan, .infinity, -.infinity, external.minX, external.maxX] {
            check("invalid edge") { resolve(owner: 42, edge: edge) }
        }
    }
}
