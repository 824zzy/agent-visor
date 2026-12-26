import XCTest

final class SessionNavigatorKeyboardWiringAuditTests: XCTestCase {
    func testKeyboardMonitorRoutesInputThroughPolicy() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let monitor = try String(contentsOf: root
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("SessionNavigatorKeyboardEventMonitor.swift"))

        XCTAssertTrue(monitor.contains("CGEvent.tapCreate("))
        XCTAssertTrue(monitor.contains("options: .defaultTap"))
        XCTAssertTrue(monitor.contains("NSEvent.addLocalMonitorForEvents(matching: .keyDown)"))
        XCTAssertTrue(monitor.contains("SessionNavigatorKeyboardInputPolicy.event"))
        XCTAssertTrue(monitor.contains("text: Self.text"))
    }

    private func repoRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
