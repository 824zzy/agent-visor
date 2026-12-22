import XCTest

final class PermissionModeProviderIsolationWiringAuditTests: XCTestCase {
    func testSessionStateAndStoreEnforceTheSharedProviderDecision() throws {
        let root = repositoryRoot(from: URL(fileURLWithPath: #filePath))
        let sessionStore = try source(root, "AgentVisor/Services/State/SessionStore.swift")

        // The SessionState half of this rule is covered by behaviour now, in
        // SessionStateBehaviourTests: every non-Claude provider gets no mode and no cycling, a
        // Claude session without a terminal cannot cycle, and a tmux session is never probed.
        // Those tests call the property, so they also prove which fields it passes to the policy.

        XCTAssertGreaterThanOrEqual(
            sessionStore.components(
                separatedBy: "PermissionModeSurfacePolicy.acceptsStateUpdates(for: session.agentID)"
            ).count - 1,
            2,
            "SessionStore must guard both live mode updates and conversation-metadata hydration."
        )
    }

    func testEveryModeSurfaceUsesTheProviderAwareDecision() throws {
        let root = repositoryRoot(from: URL(fileURLWithPath: #filePath))
        let hover = try source(root, "AgentVisor/UI/Components/SessionDetailPopover.swift")

        XCTAssertTrue(hover.contains("permissionMode: session.permissionModeSurfaceDecision.displayMode"))
        XCTAssertFalse(hover.contains("permissionMode: session.permissionMode,"))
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
