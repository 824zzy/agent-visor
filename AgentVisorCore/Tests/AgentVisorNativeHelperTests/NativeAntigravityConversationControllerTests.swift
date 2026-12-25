import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

final class NativeAntigravityConversationControllerTests: XCTestCase {
    private let chatA = "432b0318-5040-4a02-aec5-fcefb5ca21c2"
    private let chatB = "e9b69f28-987d-48ab-acd3-ac62bea28fd8"

    func testOnlyVerifiedConversationReturnsAccepted() {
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
            .error(id: "req-2", code: .failed,
                   message: "Antigravity opened, but the requested conversation could not be verified.",
                   reason: "surface_unavailable")
        )
    }

    func testSuccessfulPressWithUnchangedActiveURLDoesNotAcknowledgeConversation() {
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: chatB)
        var checks = 0
        let env = AntigravityConversationFocusCoordinator.Environment(
            application: { _ in .init(bundleIdentifier: "com.google.antigravity", terminated: false, activate: { true }) },
            isAccessibilityTrusted: { true },
            inspectWindows: { _ in [
                AntigravityWindowSnapshot(windowHandle: 1, activeURL: "http://127.0.0.1:53610/c/\(self.chatA)",
                    links: [.init(handle: 20, conversationId: self.chatB)])
            ] },
            raiseWindow: { _ in },
            pressLink: { _ in true },
            pressControl: { _ in false },
            waitUntilActive: { _, _ in checks += 1; return false },
            waitForSidebarChange: { _, _ in [] }
        )
        XCTAssertEqual(
            NativeAntigravityConversationController.focusResponse(id: "req", target: target, environment: env),
            .error(id: "req", code: .failed,
                   message: "Antigravity opened, but the requested conversation could not be verified.",
                   reason: "surface_unavailable")
        )
        XCTAssertGreaterThan(checks, 0)
    }

    func testDelayedSelectionNeedsANewPressAfterTheOldDeadline() {
        let prefix = "http://127.0.0.1:53610/c/"
        var page = prefix + chatA
        var actions: [String] = []
        var elapsed = 0.0
        let selected = NativeAntigravityConversationController.confirmSelection(
            conversationId: chatB,
            origin: AntigravityConversationURL.origin(from: page)!,
            startingURL: page,
            activeURL: { page },
            retry: {
                actions.append("click")
                if elapsed >= 2.1 { page = prefix + self.chatB }
            },
            clock: { elapsed },
            pause: { elapsed += $0 }
        )
        XCTAssertTrue(selected)
        XCTAssertEqual(actions, ["click"])
    }

    func testRetryIsBoundedAndCannotProveSelectionByItself() {
        let prefix = "http://127.0.0.1:53610/c/"
        let origin = AntigravityConversationURL.origin(from: prefix)!
        for (page, expected, retryCount) in [
            (prefix + chatB, true, 0),
            (prefix + chatA, false, 1),
            ("http://localhost:9999/c/" + chatB, false, 0),
            (prefix + "another-session", false, 0),
        ] {
            var elapsed = 0.0
            var clicks = 0
            let selected = NativeAntigravityConversationController.confirmSelection(
                conversationId: chatB, origin: origin, startingURL: prefix + chatA, activeURL: { page },
                retry: { clicks += 1 }, clock: { elapsed }, pause: { elapsed += $0 }
            )
            XCTAssertEqual(selected, expected)
            XCTAssertEqual(clicks, retryCount)
        }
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
