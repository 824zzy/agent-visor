import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

final class NativeAntigravityConversationControllerTests: XCTestCase {
    private let chatA = "432b0318-5040-4a02-aec5-fcefb5ca21c2"
    private let chatB = "e9b69f28-987d-48ab-acd3-ac62bea28fd8"

    func testMapsVerifiedAndFallbackOutcomesToAcceptedResponse() {
        let target = NativeHelperAntigravityConversationTarget(
            pid: 36326,
            conversationId: chatB,
            projectName: "Gizmo"
        )
        let verifiedEnv = AntigravityConversationFocusCoordinator.Environment(
            application: { _ in .init(bundleIdentifier: "com.google.antigravity", terminated: false, activate: { true }) },
            isAccessibilityTrusted: { true },
            inspectWindows: { _ in [
                AntigravityWindowSnapshot(
                    windowHandle: 1,
                    activeURL: "http://127.0.0.1:53610/c/\(self.chatB)",
                    links: []
                ),
            ] },
            raiseWindow: { _ in },
            pressLink: { _ in false },
            pressControl: { _ in false },
            waitUntilActive: { _, _ in false },
            waitForSidebarChange: { _, _ in [] }
        )
        XCTAssertEqual(
            NativeAntigravityConversationController.focusResponse(id: "req-1", target: target, environment: verifiedEnv),
            .accepted(id: "req-1")
        )

        let untrustedEnv = AntigravityConversationFocusCoordinator.Environment(
            application: { _ in .init(bundleIdentifier: "com.google.antigravity", terminated: false, activate: { true }) },
            isAccessibilityTrusted: { false },
            inspectWindows: { _ in [] },
            raiseWindow: { _ in },
            pressLink: { _ in false },
            pressControl: { _ in false },
            waitUntilActive: { _, _ in false },
            waitForSidebarChange: { _, _ in [] }
        )
        XCTAssertEqual(
            NativeAntigravityConversationController.focusResponse(id: "req-2", target: target, environment: untrustedEnv),
            .accepted(id: "req-2")
        )
    }

    func testMapsProcessMismatchToStructuredErrorResponse() {
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: chatA)
        let mismatchEnv = AntigravityConversationFocusCoordinator.Environment(
            application: { _ in .init(bundleIdentifier: "com.apple.Finder", terminated: false, activate: { true }) },
            isAccessibilityTrusted: { true },
            inspectWindows: { _ in [] },
            raiseWindow: { _ in },
            pressLink: { _ in false },
            pressControl: { _ in false },
            waitUntilActive: { _, _ in false },
            waitForSidebarChange: { _, _ in [] }
        )
        XCTAssertEqual(
            NativeAntigravityConversationController.focusResponse(id: "req-3", target: target, environment: mismatchEnv),
            .error(
                id: "req-3",
                code: .failed,
                message: "The owning process no longer matches Antigravity.",
                reason: "bundle_mismatch"
            )
        )
    }
}
