import XCTest

final class TransientPopoverDismissalWiringAuditTests: XCTestCase {
    func testNativeMenuLocalClickMonitorPreservesClicksTargetingVisiblePopoverWindows() throws {
        let root = repositoryRoot(from: URL(fileURLWithPath: #filePath))
        let controller = try String(contentsOf: root.appendingPathComponent(
            "AgentVisorCore/Sources/AgentVisorNativeHelper/NativeMenuController.swift"
        ))

        XCTAssertTrue(
            controller.contains("event.window?.convertPoint(toScreen: event.locationInWindow)"),
            "Local mouse-down events must derive their click point from the event window when available instead of relying only on the global hardware pointer."
        )
        XCTAssertTrue(
            controller.contains("self?.handleClick(at: point, eventWindow: event.window)"),
            "Local mouse-down events must pass event.window into handleClick so clicks targeting a popover window are never dismissed."
        )
        XCTAssertTrue(
            controller.contains("TransientPopoverHitRegionPolicy.isInside("),
            "NativeMenuController must share TransientPopoverHitRegionPolicy to match both event window identity and screen frame."
        )
    }

    private func repositoryRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
