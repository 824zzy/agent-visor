import XCTest

final class CodexConnectedRuntimeWiringAuditTests: XCTestCase {
    func testRPCIngressUsesASingleOrderedConsumer() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let session = try source(
            at: root.appendingPathComponent(
                "AgentVisorCore/Sources/AgentVisorCore/CodexRPCSession.swift"
            )
        )

        XCTAssertTrue(session.contains("AsyncStream<InboundEvent>"))
        XCTAssertFalse(
            session.contains("Task { await self?.receive(message) }"),
            "Decoded RPC messages must preserve transport order."
        )
    }

    private func source(at url: URL) throws -> String {
        try String(contentsOf: url)
    }

    private func repoRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
