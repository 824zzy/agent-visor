import XCTest
@testable import AgentVisorCore

/// The app froze once because reads that block a thread ran on the few threads
/// that serve every `await`. Two things keep that from coming back: a runner with
/// threads of its own, and a deadline on every child process. Both are easy to
/// undo by accident, so these checks read the source.
final class BlockingWorkWiringAuditTests: XCTestCase {
    private func source(_ path: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent(path))
    }

    func testNativeRestorationAppleScriptHasADeadline() throws {
        let controller = try source(
            "AgentVisorCore/Sources/AgentVisorNativeHelper/NativePiRestorationController.swift"
        )
        XCTAssertTrue(controller.contains("SubprocessDeadlinePolicy.appCommand"))
        XCTAssertFalse(
            controller.contains("waitUntilExit"),
            "Ghostty automation must not hold the helper forever when AppleScript stops responding."
        )
    }

    func testNativeNotificationSoundsDoNotBlockMenuClicks() throws {
        let controller = try source(
            "AgentVisorCore/Sources/AgentVisorNativeHelper/NativeNotificationController.swift"
        )
        XCTAssertTrue(controller.contains("soundQueue.async"))
        XCTAssertFalse(
            controller.contains("DispatchQueue.main.async {\n                    NSSound"),
            "A failed audio start can block the helper's menu thread for 15 seconds."
        )
    }
}
