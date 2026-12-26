import XCTest

final class ShippedDebugInstrumentationAuditTests: XCTestCase {
    func testBundledHookScriptDoesNotDumpPermissionPayloads() throws {
        let source = try String(contentsOf: repoRootURL(from: URL(fileURLWithPath: #filePath))
            .appendingPathComponent("integrations/hooks")
            .appendingPathComponent("agent-visor-state.py"))

        XCTAssertFalse(
            source.contains("/tmp/av-permission-debug.log"),
            "The bundled hook script must not ship PermissionRequest payload dumps."
        )
        XCTAssertFalse(
            source.contains("TEMP debug"),
            "The bundled hook script must not contain temporary debug blocks."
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
