import AppKit
import XCTest
@testable import AgentVisorNativeHelper

final class RetainedMenuEdgeTests: XCTestCase {
    private let external = CGRect(x: 0, y: 0, width: 2560, height: 1440)
    private let laptop = CGRect(x: 406, y: 1440, width: 1512, height: 982)
    private var policy = RetainedMenuEdge()

    private func resolve(
        owner: pid_t? = nil, edge: CGFloat? = nil, inactive: Bool = true,
        display: UInt32 = 3, frame: CGRect? = nil, trusted: Bool = true, alive: Bool = true
    ) -> CGFloat? {
        policy.resolve(
            displayID: display, screen: frame ?? external, ownerPID: owner, measuredEdge: edge,
            isInactive: inactive, isTrusted: trusted, ownerAlive: { _ in alive }
        )
    }

    func testSwitchingMonitorsKeepsBothLanesUntilTheMenuCanBeRemeasured() {
        // Two trips to the other monitor. Each lasts 26 seconds at the half-second refresh rate.
        var tray: CGFloat?
        for menuEnd: CGFloat in [364, 648] {
            for tick in 0...52 {
                let focused = tick == 0 ? external : laptop
                let inactive = NativeMenuOwnerProbe.focusIsElsewhere(
                    target: external, screens: [external, laptop],
                    focusedWindow: focused.insetBy(dx: 40, dy: 40)
                )
                // The inactive bar can lose either the hits or just the item frames.
                let reading = NativeMenuOwnerProbe.measure(
                    readOwner: { tick.isMultiple(of: 2) ? .owner(42) : .unavailable },
                    readEdge: { _ in tick == 0 ? menuEnd : nil }
                )
                let edge = resolve(owner: reading.owner.pid, edge: reading.edge, inactive: inactive)
                tray = NativeMenuController.resolvedTrayEdge(
                    observed: nil, statusItem: inactive ? nil : 2028, previous: tray,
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

    func testPartialTrayReadCannotExpandAnInactiveLaneButNewIconsStillTakeSpace() {
        let resolveTray = NativeMenuController.resolvedTrayEdge
        XCTAssertEqual(resolveTray(2200, nil, 2028, true), 2028)
        XCTAssertEqual(resolveTray(1900, 2028, 2028, true), 1900)
        XCTAssertEqual(resolveTray(nil, nil, 2028, false), 2028)
        XCTAssertEqual(resolveTray(2200, nil, 2028, false), 2200)
        XCTAssertNil(resolveTray(nil, nil, nil, true))
    }

    func testNegativeOriginKeepsAbsoluteCoordinates() {
        let left = external.offsetBy(dx: -2560, dy: 0)
        XCTAssertEqual(resolve(owner: 42, edge: -2139.5, inactive: false, frame: left), -2139.5)
        XCTAssertEqual(resolve(frame: left), -2139.5)
    }

    func testFreshMeasurementReplacesOldOwnerEvenWhileInactive() {
        XCTAssertEqual(resolve(owner: 42, edge: 364, inactive: false), 364)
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
            XCTAssertEqual(resolve(owner: 42, edge: 364, inactive: false), 364)
            XCTAssertNil(invalid(), reason)
            XCTAssertNil(resolve(), reason)
        }

        check("unreadable active menu") { resolve(owner: 42, inactive: false) }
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
