import XCTest

final class SessionPhasePriorityAuditTests: XCTestCase {
    func testSessionPhaseCentralizesDisplayPriorityWithApprovalAboveProcessing() throws {
        let source = try String(contentsOf: sessionPhaseURL(from: URL(fileURLWithPath: #filePath)))

        XCTAssertTrue(
            source.contains("var displayPriority: Int"),
            "SessionPhase should own the compact pill display priority."
        )
        XCTAssertTrue(
            source.contains("case .waitingForApproval: return 0"),
            "Pending approval must be the highest display priority so it cannot be crowded out by processing sessions."
        )
        XCTAssertTrue(
            source.contains("case .processing, .compacting: return 1"),
            "Ordinary active work should be below approval prompts."
        )
    }

    private func repoRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }

    private func sessionPhaseURL(from testFile: URL) -> URL {
        repoRoot(from: testFile)
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("SessionPhase.swift")
    }
}
