import XCTest

final class MainContentRailWiringAuditTests: XCTestCase {
    func testSharedSwiftUIRailModifierUsesTheCoreGeometryContract() throws {
        let source = try repositorySource("AgentVisor/UI/Window/MainWindow.swift")

        XCTAssertTrue(source.contains("func mainContentRail("))
        XCTAssertTrue(source.contains("MainContentRailLayout.maximumWidth"))
        XCTAssertTrue(source.contains("MainContentRailLayout.horizontalInset"))
    }

    func testSessionsBrowserUsesTheSharedRailModifier() throws {
        let browser = try repositorySource("AgentVisor/UI/Window/MainSplitView.swift")

        XCTAssertGreaterThanOrEqual(browser.components(separatedBy: ".mainContentRail(").count - 1, 3)
        XCTAssertFalse(browser.contains(".frame(maxWidth: 980"))
    }

    private func repositorySource(_ path: String) throws -> String {
        try String(contentsOf: repositoryRoot(from: URL(fileURLWithPath: #filePath))
            .appendingPathComponent(path))
    }

    private func sourceSlice(_ source: String, from start: String, to end: String) throws -> String {
        let startIndex = try XCTUnwrap(source.range(of: start)?.lowerBound)
        let endIndex = try XCTUnwrap(source.range(of: end, range: startIndex..<source.endIndex)?.lowerBound)
        return String(source[startIndex..<endIndex])
    }

    private func repositoryRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
