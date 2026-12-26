import XCTest

final class PillStripContentVisibilityAuditTests: XCTestCase {
    func testDedicatedSessionsNavigatorButtonIsRemovedFromMenuBar() throws {
        let testFile = URL(fileURLWithPath: #filePath)
        let coreSources = repoRootURL(from: testFile)
            .appendingPathComponent("AgentVisorCore/Sources/AgentVisorCore")
        XCTAssertFalse(
            FileManager.default.fileExists(
                atPath: coreSources.appendingPathComponent("SessionNavigatorButtonLayout.swift").path
            )
        )
        XCTAssertFalse(
            FileManager.default.fileExists(
                atPath: coreSources.appendingPathComponent("SessionNavigatorButtonLabelPolicy.swift").path
            )
        )
    }

    private func repoRootURL(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
