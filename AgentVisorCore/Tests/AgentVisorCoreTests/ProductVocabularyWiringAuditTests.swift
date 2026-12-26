import XCTest
@testable import AgentVisorCore

/// Keep display-wide names independent of the retired panel and reserve
/// provider-specific names for provider-specific behavior.
final class ProductVocabularyWiringAuditTests: XCTestCase {
    func testRetiredNotchFilesStayDeleted() throws {
        let names = try productionSwiftFiles().map(\.lastPathComponent)
        XCTAssertTrue(names.filter { $0.contains("Notch") }.isEmpty)
    }

    func testRetiredPanelAndCrossAgentNamesDoNotReturn() throws {
        let source = try productionSwiftFiles()
            .map { try String(contentsOf: $0) }
            .joined(separator: "\n")
        for retired in [
            "NotchActivityCoordinator",
            "NotchMenuLayoutPolicy",
            "NotchPanelRedirect",
            "NotchPillBar",
            "NotchSideContent",
            "NotchUserDriver",
            "NotchViewModel",
            "ClaudeSessionMonitor",
            "WindowModeFlag"
        ] {
            XCTAssertFalse(source.contains(retired), "Retired product name returned: \(retired)")
        }
        for current in [
            "NativeMenuController",
            "NativeMenuLayoutTransition",
            "NativePillPanel",
            "MenuBarLayoutPolicy",
            "MenuBarOwnerResolver",
            "NativeMenuOwnerProbe"
        ] {
            XCTAssertTrue(source.contains(current), "Current product name is missing: \(current)")
        }
    }

    func testClaudeOnlyTypesKeepTheirProviderName() throws {
        let names = Set(try productionSwiftFiles().map(\.lastPathComponent))
        for name in [
            "NativeClaudeSessionVerifier.swift",
            "NativeCursorClaudeTabController.swift",
            "ClaudeCodeSessionMetadataPolicy.swift",
            "ClaudeProjectPathEncoder.swift"
        ] {
            XCTAssertTrue(names.contains(name), "A Claude-only rule lost its provider name: \(name)")
        }
    }

    func testDeletedRolloutAndNavigationChainsStayDeleted() throws {
        let names = Set(try productionSwiftFiles().map(\.lastPathComponent))
        for name in [
            "WindowModeFlag.swift",
            "NotchActivityCoordinator.swift",
            "TmuxSessionMatcher.swift",
            "TmuxController.swift",
            "YabaiController.swift"
        ] {
            XCTAssertFalse(names.contains(name), "Unused legacy file returned: \(name)")
        }
    }

    private func productionSwiftFiles() throws -> [URL] {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let directory = root.appendingPathComponent("AgentVisorCore/Sources")
        let enumerator = try XCTUnwrap(FileManager.default.enumerator(
            at: directory,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: [.skipsHiddenFiles]
        ))
        return enumerator.compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
    }
}
