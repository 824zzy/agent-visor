import XCTest

final class SessionStorePhaseMutationAuditTests: XCTestCase {
    func testReadySessionCanJumpDirectlyToPendingTranscriptAction() throws {
        let root = repoRootURL(from: URL(fileURLWithPath: #filePath))
        let source = try String(contentsOf: root
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("SessionPhase.swift"))

        XCTAssertTrue(
            source.contains("case (.waitingForInput, .waitingForApproval):"),
            "A coalesced Codex rollout can contain task_started and request_user_input in one sync, so Ready must transition directly to a pending action."
        )
    }

    func testPermissionContextIsNonisolatedForHookPhaseInference() throws {
        let root = repoRootURL(from: URL(fileURLWithPath: #filePath))
        let sessionPhaseSource = try String(contentsOf: root
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("SessionPhase.swift"))

        XCTAssertTrue(
            sessionPhaseSource.contains("nonisolated init("),
            "PermissionContext is a Sendable value constructed from nonisolated hook phase inference; its initializer must not be MainActor-isolated."
        )
    }

    func testSessionValueHelpersUsedByStoreAreNonisolated() throws {
        let root = repoRootURL(from: URL(fileURLWithPath: #filePath))
        let sessionStateSource = try String(contentsOf: root
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("SessionState.swift"))
        let sessionPhaseSource = try String(contentsOf: root
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("SessionPhase.swift"))

        for required in [
            "nonisolated var id: String",
            "nonisolated var sidebarRowKey: String",
            "nonisolated mutating func setPhase",
            "nonisolated static func readSessionName",
            "nonisolated static func readLaunchCwd",
            "nonisolated static func readSessionStatus",
            "nonisolated var activePermission",
            "nonisolated var lastMessageRole"
        ] {
            XCTAssertTrue(
                sessionStateSource.contains(required),
                "SessionState helper '\(required)' is used from SessionStore/background paths and must not inherit MainActor isolation."
            )
        }

        for required in [
            "nonisolated var formattedInput",
            "nonisolated var needsAttention",
            "nonisolated var isActive",
            "nonisolated var displayPriority",
            "nonisolated var isWaitingForApproval",
            "nonisolated var approvalToolName"
        ] {
            XCTAssertTrue(
                sessionPhaseSource.contains(required),
                "SessionPhase/PermissionContext helper '\(required)' is used from SessionStore/background paths and must not inherit MainActor isolation."
            )
        }
    }

    func testToolResultDataInitializersAreNonisolated() throws {
        let root = repoRootURL(from: URL(fileURLWithPath: #filePath))
        let toolResultDataSource = try String(contentsOf: root
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentVisorCore")
            .appendingPathComponent("ToolResultData.swift"))

        for required in [
            "nonisolated struct MCPResult",
            "nonisolated struct GenericResult",
            "nonisolated init(serverName: String, toolName: String, rawResult: [String: Any])",
            "nonisolated init(rawContent: String?, rawData: [String: Any]?)"
        ] {
            XCTAssertTrue(
                toolResultDataSource.contains(required),
                "Structured-result DTO initializer '\(required)' is called from nonisolated transcript parsing."
            )
        }
    }

    func testCodexHookPrefersStableThreadIdentifiersOverTurnIdentifiers() throws {
        let root = repoRootURL(from: URL(fileURLWithPath: #filePath))
        let source = try String(contentsOf: root
            .appendingPathComponent("integrations/hooks")
            .appendingPathComponent("agent-visor-codex-state.py"))

        XCTAssertTrue(
            source.contains("first(data, \"thread_id\", \"conversation_id\", \"session_id\")"),
            "Codex hook payloads can expose per-turn values in session_id; Agent Visor must prefer stable thread/conversation ids before falling back."
        )
        XCTAssertFalse(
            source.contains("first(data, \"session_id\", \"thread_id\", \"conversation_id\")"),
            "The old Codex hook id priority can turn a turn_id into a phantom Agent Visor session."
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
