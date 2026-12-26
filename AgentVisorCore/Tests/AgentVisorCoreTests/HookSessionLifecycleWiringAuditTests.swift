import Foundation
import XCTest

final class HookSessionLifecycleWiringAuditTests: XCTestCase {
    func testBundledHookTreatsSessionStartAsIdle() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let script = try String(contentsOf: root.appendingPathComponent(
            "integrations/hooks/agent-visor-state.py"
        ))

        XCTAssertTrue(script.contains(
            "\n    elif event == \"SessionStart\":\n"
                + "        # A live process with no turn is idle, not a completed result.\n"
                + "        state[\"status\"] = \"idle\""
        ))
    }

    func testBundledClaudeHookCoversFailureAndCompactionBoundaries() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let script = try String(contentsOf: root.appendingPathComponent(
            "integrations/hooks/agent-visor-state.py"
        ))

        XCTAssertTrue(script.contains("elif event in (\"PostToolUse\", \"PostToolUseFailure\")"))
        XCTAssertTrue(script.contains("elif event == \"StopFailure\":"))
        XCTAssertTrue(script.contains("elif event == \"PostCompact\":"))
        XCTAssertTrue(script.contains(
            "elif event == \"SubagentStop\":\n"
                + "        # The parent turn continues after a subagent returns its result.\n"
                + "        state[\"status\"] = \"processing\""
        ))
    }
}
