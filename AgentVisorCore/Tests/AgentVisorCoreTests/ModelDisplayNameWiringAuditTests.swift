import XCTest

final class ModelDisplayNameWiringAuditTests: XCTestCase {
    func testConversationInfoIncludesModelDisplayName() throws {
        let root = repositoryRoot(from: URL(fileURLWithPath: #filePath))
        let conversationInfo = try source(root, "AgentVisorCore/Sources/AgentVisorCore/ConversationInfo.swift")

        XCTAssertTrue(conversationInfo.contains("let lastModelDisplayName: String?"))

        // The SessionState half of this rule is covered by behaviour now, in
        // SessionStateBehaviourTests: displayModelName resolution and fallback, a placeholder id
        // being ignored, and a new model clearing the previous catalog name. Those tests run the
        // code, so the text checks that used to stand in for them are gone.
    }

    private func source(_ root: URL, _ path: String) throws -> String {
        try String(contentsOf: root.appendingPathComponent(path))
    }

    private func repositoryRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
