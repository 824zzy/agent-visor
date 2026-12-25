import AppKit
import XCTest
@testable import AgentVisorNativeHelper

final class NativeMenuOwnerProbeTests: XCTestCase {
    private let laptop = CGRect(x: 0, y: 0, width: 2_056, height: 1_329)
    private let external = CGRect(x: -880, y: -1_440, width: 3_440, height: 1_440)

    func testFocusMustBeOnAnotherConnectedDisplayBeforeReusingTheMenu() {
        let builtInWindow = laptop.insetBy(dx: 40, dy: 40)
        let externalWindow = external.insetBy(dx: 40, dy: 40)
        let screens = [external, laptop]
        XCTAssertEqual(NativeMenuOwnerProbe.focus(
            on: external, screens: screens, focusedWindow: builtInWindow
        ), .elsewhere)
        XCTAssertEqual(NativeMenuOwnerProbe.focus(
            on: laptop, screens: screens, focusedWindow: externalWindow
        ), .elsewhere)
        for window in [externalWindow, builtInWindow.offsetBy(dx: 0, dy: -100)] {
            XCTAssertEqual(NativeMenuOwnerProbe.focus(
                on: external, screens: screens, focusedWindow: window
            ), .local)
        }
        XCTAssertEqual(NativeMenuOwnerProbe.focus(
            on: external, screens: [external], focusedWindow: builtInWindow
        ), .local)
    }

    func testUnreadableFocusIsDistinctFromAWindowOnThePillDisplay() {
        let offscreen = laptop.offsetBy(dx: 4000, dy: 0)
        for window: CGRect? in [nil, .zero, .null, .infinite, offscreen] {
            XCTAssertEqual(NativeMenuOwnerProbe.focus(
                on: external, screens: [external, laptop], focusedWindow: window
            ), .unknown)
        }
    }

    func testMenuOwnerChangeInvalidatesEvenAnIncompleteMeasurement() {
        for edge in [CGFloat(440), nil] {
            var owners: [NativeMenuOwnerProbe.Reading] = [.owner(11), .owner(22)]
            let reading = NativeMenuOwnerProbe.measure(
                readOwner: { owners.removeFirst() }, readEdge: { _ in edge }
            )
            XCTAssertEqual(reading.owner, .conflict)
            XCTAssertNil(reading.edge)
        }
    }

    func testConflictingMenuHitsAreDistinctFromAnUnreadableInactiveBar() {
        let conflict = NativeMenuOwnerProbe.read(on: laptop) { point in
            .init(pid: point.x < 40 ? 11 : 22, role: kAXMenuBarItemRole as String)
        }
        XCTAssertEqual(conflict, .conflict)
        XCTAssertEqual(NativeMenuOwnerProbe.read(on: laptop) { _ in nil }, .unavailable)
    }

    func testRetainedMenuOwnsThePillMonitorAfterFocusMovesToAnotherDisplay() {
        var focusedDisplay = laptop
        let readMenu: (CGPoint) -> NativeMenuOwnerProbe.Hit? = { point in
            guard let display = [self.laptop, self.external].first(where: { $0.contains(point) })
                else { return nil }
            return .init(
                pid: display == self.laptop ? 100 : 200,
                role: display == focusedDisplay ? kAXMenuBarItemRole as String : kAXMenuBarRole as String
            )
        }

        XCTAssertEqual(NativeMenuOwnerProbe.ownerPID(on: laptop, hitTest: readMenu), 100)
        focusedDisplay = external
        XCTAssertEqual(NativeMenuOwnerProbe.ownerPID(on: laptop, hitTest: readMenu), 100)
        XCTAssertEqual(NativeMenuOwnerProbe.ownerPID(on: external, hitTest: readMenu), 200)
        focusedDisplay = laptop
        XCTAssertEqual(NativeMenuOwnerProbe.ownerPID(on: external, hitTest: readMenu), 200)
    }

    func testFocusChangeDuringMenuReadCannotAuthorizeAnOwner() {
        var reads = 0
        let owner = NativeMenuOwnerProbe.ownerPID(on: external) { _ in
            reads += 1
            return .init(pid: reads == 1 ? 100 : 200, role: kAXMenuBarRole as String)
        }
        XCTAssertNil(owner)
    }

    func testWindowAndStatusItemHitsCannotAuthorizeAMenuOwner() {
        for role in [kAXWindowRole as String, kAXButtonRole as String, "AXMenuExtra"] {
            for invalidRead in [1, 2] {
                var reads = 0
                XCTAssertNil(NativeMenuOwnerProbe.ownerPID(on: laptop) { _ in
                    reads += 1
                    return .init(pid: 100, role: reads == invalidRead ? role : kAXMenuBarRole as String)
                }, role)
            }
        }
    }

    func testMissingProcessCannotAuthorizeAMenuOwner() {
        for pid: pid_t in [0, -1] {
            XCTAssertNil(NativeMenuOwnerProbe.ownerPID(on: laptop) { _ in
                .init(pid: pid, role: kAXMenuBarRole as String)
            })
        }
    }

    func testUnreadableMenuCannotAuthorizeAnOwner() {
        for missingRead in [1, 2] {
            var reads = 0
            XCTAssertNil(NativeMenuOwnerProbe.ownerPID(on: external) { _ in
                reads += 1
                return reads == missingRead ? nil
                    : .init(pid: 100, role: kAXMenuBarRole as String)
            })
        }
    }

    func testInvalidDisplayCannotProbeAnotherDisplaysMenu() {
        for screen in [CGRect.zero, CGRect(x: CGFloat.nan, y: 0, width: 100, height: 100)] {
            XCTAssertNil(NativeMenuOwnerProbe.ownerPID(on: screen) { _ in
                XCTFail("invalid display geometry must not authorize any menu")
                return .init(pid: 100, role: kAXMenuBarRole as String)
            })
        }
    }
}
