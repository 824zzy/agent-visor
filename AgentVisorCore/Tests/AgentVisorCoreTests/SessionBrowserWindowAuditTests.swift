import XCTest

final class SessionBrowserWindowAuditTests: XCTestCase {
    func testCoreRowActionPolicyCannotBeOverriddenByAStoredDestination() throws {
        let root = repositoryRoot(from: URL(fileURLWithPath: #filePath))
        let policy = try String(contentsOf: root
            .appendingPathComponent("AgentVisorCore/Sources/AgentVisorCore/SessionBrowserPrimaryActionPolicy.swift"))

        XCTAssertFalse(policy.contains("SessionBrowserDefaultAction"))
        XCTAssertFalse(policy.contains("defaultAction:"))
    }

    private func repositoryRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
