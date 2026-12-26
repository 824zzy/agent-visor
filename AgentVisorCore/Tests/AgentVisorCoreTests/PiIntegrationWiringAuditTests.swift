import XCTest

final class PiIntegrationWiringAuditTests: XCTestCase {
    func testBundledPiExtensionMaintainsOneSessionScopedHeartbeat() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let source = try String(contentsOf: root.appendingPathComponent(
            "integrations/hooks/agent-visor-pi.ts.txt"
        ))

        XCTAssertTrue(source.contains("const HEARTBEAT_INTERVAL_MS = 10_000;"))
        XCTAssertEqual(
            source.components(separatedBy: "setInterval(").count - 1,
            1,
            "Each loaded extension runtime must create at most one heartbeat timer."
        )
        XCTAssertTrue(source.contains("function startHeartbeat(ctx: ExtensionContext): void"))
        XCTAssertTrue(source.contains("if (ctx.mode !== \"tui\") return;"))
        XCTAssertTrue(source.contains(
            "report(ctx, \"SessionHeartbeat\", \"alive\", { idle: runtimeIsIdle(ctx) })"
        ))
        XCTAssertTrue(source.contains("HEARTBEAT_INTERVAL_MS"))
        XCTAssertTrue(source.contains("heartbeatTimer.unref()"))
        XCTAssertTrue(source.contains("clearInterval(heartbeatTimer)"))
        XCTAssertTrue(source.contains("heartbeatTimer = undefined"))

        guard let sessionStart = source.range(of: "pi.on(\"session_start\"")?.lowerBound,
              let startCall = source.range(of: "startHeartbeat(ctx)", range: sessionStart..<source.endIndex)?.lowerBound,
              let shutdownStart = source.range(of: "pi.on(\"session_shutdown\"")?.lowerBound,
              let shutdownEnd = source.range(of: "  });", range: shutdownStart..<source.endIndex)?.upperBound else {
            return XCTFail("Could not isolate heartbeat startup and shutdown wiring.")
        }
        XCTAssertGreaterThan(startCall, sessionStart)

        let shutdown = String(source[shutdownStart..<shutdownEnd])
        guard let stop = shutdown.range(of: "stopHeartbeat()")?.lowerBound,
              let endReport = shutdown.range(of: "report(ctx, \"SessionEnd\", \"ended\")")?.lowerBound else {
            return XCTFail("Session shutdown must stop the timer and then report the terminal lifecycle event.")
        }
        XCTAssertLessThan(stop, endReport)
        XCTAssertFalse(source.contains("writeFile"))
        XCTAssertFalse(source.contains("appendFile"))
        XCTAssertFalse(source.contains("heartbeatQueue"))
    }

    func testBundledPiExtensionReportsLifecycleMetadataOnly() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let source = try String(contentsOf: root.appendingPathComponent(
            "integrations/hooks/agent-visor-pi.ts.txt"
        ))

        XCTAssertTrue(source.contains("pi.on(\"agent_start\""))
        XCTAssertTrue(source.contains("pi.on(\"agent_settled\""))
        XCTAssertTrue(source.contains("pi.on(\"session_shutdown\""))
        XCTAssertTrue(source.contains("pi.on(\"session_before_compact\""))
        XCTAssertTrue(
            source.contains("pi.on(\"session_compact\""),
            "A manual /compact never reaches agent_settled, so the closing compaction boundary must be reported."
        )
        XCTAssertTrue(
            source.contains("report(ctx, \"PostCompact\", idle === false ? \"processing\" : \"idle\""),
            "Compaction completion must only stay Working while the runtime itself reports busy."
        )
        XCTAssertTrue(source.contains("/tmp/agent-visor.sock"))
        XCTAssertTrue(source.contains("agent: \"pi\""))
        XCTAssertTrue(source.contains("session_file: ctx.sessionManager.getSessionFile()"))
        XCTAssertTrue(
            source.contains("is_idle: options.idle"),
            "The runtime idle flag is lifecycle metadata and travels on the existing payload."
        )
        XCTAssertFalse(source.contains("fetch("))
        XCTAssertFalse(source.contains("registerTool"))
        XCTAssertFalse(source.contains("registerCommand"))
        XCTAssertFalse(source.contains("event.prompt"))
        XCTAssertFalse(source.contains("event.message"))
        XCTAssertFalse(source.contains("event.input"))
        XCTAssertFalse(source.contains("event.content"))
    }

    func testBundledPiExtensionProbesTheRuntimeIdleFlagDefensively() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let source = try String(contentsOf: root.appendingPathComponent(
            "integrations/hooks/agent-visor-pi.ts.txt"
        ))

        guard let probeStart = source.range(of: "function runtimeIsIdle(")?.lowerBound,
              let probeEnd = source.range(of: "\n}", range: probeStart..<source.endIndex)?.upperBound else {
            return XCTFail("The extension must resolve the runtime idle flag through one shared probe.")
        }
        let probe = String(source[probeStart..<probeEnd])

        XCTAssertTrue(
            probe.contains("if (typeof probe !== \"function\") return undefined;"),
            "A Pi runtime without isIdle must report no flag instead of crashing the heartbeat."
        )
        XCTAssertTrue(
            probe.contains("} catch {") && probe.contains("return undefined;"),
            "A stale extension context throws, and a heartbeat must never propagate that."
        )
        XCTAssertTrue(
            probe.contains("=== true"),
            "Only an explicit idle answer may be reported as idle."
        )
    }

    func testElectronDaemonPublishesPhaseNeutralPiRestorationChanges() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let sessions = try String(contentsOf: root.appendingPathComponent(
            "packages/server/src/sessions.ts"
        ))
        let daemon = try String(contentsOf: root.appendingPathComponent(
            "packages/server/src/bin.ts"
        ))

        XCTAssertTrue(sessions.contains("subscribePiRestoration("))
        XCTAssertTrue(sessions.contains("if (event.provider === \"pi\") this.publishPiRestoration()"))
        XCTAssertTrue(daemon.contains("repository.subscribePiRestoration"))
        XCTAssertTrue(daemon.contains("nativeServices?.reconcilePiRestoration()"))
    }

    private func repoRoot(from fileURL: URL) -> URL {
        fileURL
            .deletingLastPathComponent() // AgentVisorCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // AgentVisorCore
            .deletingLastPathComponent() // repository root
    }
}
