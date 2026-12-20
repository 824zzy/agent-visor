import AgentVisorCore
import XCTest

final class AntigravityConversationFocusPolicyTests: XCTestCase {
    private let chatA = "432b0318-5040-4a02-aec5-fcefb5ca21c2"
    private let chatB = "e9b69f28-987d-48ab-acd3-ac62bea28fd8"
    private let chatDup1 = "49d8cdb6-1111-4444-8888-000000000001"
    private let chatDup2 = "fce6bbe2-2222-4444-8888-000000000002"

    func testParsesLoopbackConversationURLsAndRejectsUnsafeOrExternalOrigins() {
        let active = "http://127.0.0.1:53610/c/\(chatB)?project=3f025054-8a45-4174-9648-e324a6f4d416&tab=chat"
        let origin = AntigravityConversationURL.origin(from: active)
        XCTAssertEqual(origin, AntigravityLoopbackOrigin(scheme: "http", host: "127.0.0.1", port: 53610))
        XCTAssertEqual(AntigravityConversationURL.conversationID(from: active), chatB)
        XCTAssertTrue(AntigravityConversationURL.matches(conversationID: chatB.uppercased(), in: active))
        XCTAssertEqual(
            AntigravityConversationURL.conversationID(
                from: "http://127.0.0.1:53610/c/\(chatA)/",
                expectedOrigin: origin
            ),
            chatA
        )
        XCTAssertEqual(
            AntigravityConversationURL.conversationID(from: "http://localhost:53610/c/\(chatA)"),
            chatA
        )

        // Rejects different loopback port when expectedOrigin is known.
        XCTAssertNil(
            AntigravityConversationURL.conversationID(
                from: "http://127.0.0.1:3000/c/\(chatA)",
                expectedOrigin: origin
            )
        )
        // Rejects external hosts, splash data URLs, extra segments, and path traversal.
        XCTAssertNil(AntigravityConversationURL.conversationID(from: "https://example.com/c/\(chatA)"))
        XCTAssertNil(AntigravityConversationURL.conversationID(from: "data:text/html;charset=utf-8,<html></html>"))
        XCTAssertNil(AntigravityConversationURL.conversationID(from: "file:///c/\(chatA)"))
        XCTAssertNil(AntigravityConversationURL.conversationID(from: "http://127.0.0.1:53610/c/\(chatA)/extra"))
        XCTAssertNil(AntigravityConversationURL.conversationID(from: "http://127.0.0.1:53610/projects/\(chatA)"))
        XCTAssertNil(AntigravityConversationURL.conversationID(from: "http://127.0.0.1:53610/c/bad..id"))
    }

    func testFailsWhenProcessIdentityOrActivationFails() {
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: chatA, projectName: "agent-visor")

        XCTAssertEqual(
            AntigravityConversationFocusCoordinator.focus(
                NativeHelperAntigravityConversationTarget(pid: 0, conversationId: chatA),
                environment: makeEnv()
            ),
            .failed(.invalidTarget)
        )
        XCTAssertEqual(
            AntigravityConversationFocusCoordinator.focus(target, environment: makeEnv(app: nil)),
            .failed(.processMissing)
        )
        XCTAssertEqual(
            AntigravityConversationFocusCoordinator.focus(
                target,
                environment: makeEnv(app: .init(bundleIdentifier: "com.google.antigravity", terminated: true, activate: { true }))
            ),
            .failed(.processTerminated)
        )
        XCTAssertEqual(
            AntigravityConversationFocusCoordinator.focus(
                target,
                environment: makeEnv(app: .init(bundleIdentifier: "com.other.app", terminated: false, activate: { true }))
            ),
            .failed(.bundleMismatch)
        )
        XCTAssertEqual(
            AntigravityConversationFocusCoordinator.focus(
                target,
                environment: makeEnv(app: .init(bundleIdentifier: "com.google.antigravity", terminated: false, activate: { false }))
            ),
            .failed(.activationFailed)
        )
    }

    func testAlreadyOpenFastPathRaisesWindowWithoutPressingAnyLink() {
        var activated = 0
        var raised: [Int] = []
        var pressedLinks: [Int] = []
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: chatA, projectName: "agent-visor")
        let window = AntigravityWindowSnapshot(
            windowHandle: 7,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)?project=abc",
            links: [AntigravityConversationLink(handle: 101, conversationId: chatA)]
        )

        let outcome = AntigravityConversationFocusCoordinator.focus(
            target,
            environment: makeEnv(
                app: .init(bundleIdentifier: "com.google.antigravity", terminated: false, activate: {
                    activated += 1
                    return true
                }),
                windows: [window],
                onRaise: { raised.append($0) },
                onPressLink: { pressedLinks.append($0); return true }
            )
        )

        XCTAssertEqual(outcome, .focusedConversation)
        XCTAssertEqual(activated, 1)
        XCTAssertEqual(raised, [7])
        XCTAssertEqual(pressedLinks, [])
    }

    func testDirectExactUUIDPressDisambiguatesDuplicateTitlesAndConfirmsReadback() {
        var pressedLinks: [Int] = []
        var verified: [(Int, String)] = []
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: chatDup2)
        let window = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [
                AntigravityConversationLink(handle: 10, conversationId: chatDup1),
                AntigravityConversationLink(handle: 11, conversationId: chatDup2),
            ]
        )

        let outcome = AntigravityConversationFocusCoordinator.focus(
            target,
            environment: makeEnv(
                windows: [window],
                onPressLink: { pressedLinks.append($0); return true },
                onWaitUntilActive: { windowHandle, id in
                    verified.append((windowHandle, id))
                    return true
                }
            )
        )

        XCTAssertEqual(outcome, .focusedConversation)
        XCTAssertEqual(pressedLinks, [11])
        XCTAssertEqual(verified.count, 1)
        XCTAssertEqual(verified[0].0, 1)
        XCTAssertEqual(verified[0].1, chatDup2)
    }

    func testCollapsedSidebarRecoveryTogglesSidebarThenPressesExactLink() {
        var pressedControls: [Int] = []
        var pressedLinks: [Int] = []
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: chatB, projectName: "Gizmo")
        let hiddenSidebar = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [],
            toggleSidebarButtonHandle: 500
        )
        let revealedSidebar = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [AntigravityConversationLink(handle: 202, conversationId: chatB)],
            toggleSidebarButtonHandle: 500
        )

        let outcome = AntigravityConversationFocusCoordinator.focus(
            target,
            environment: makeEnv(
                windows: [hiddenSidebar],
                afterSidebarChange: [[revealedSidebar]],
                onPressLink: { pressedLinks.append($0); return true },
                onPressControl: { pressedControls.append($0); return true },
                onWaitUntilActive: { _, _ in true }
            )
        )

        XCTAssertEqual(outcome, .focusedConversation)
        XCTAssertEqual(pressedControls, [500])
        XCTAssertEqual(pressedLinks, [202])
    }

    func testCollapsedProjectRecoveryExpandsMatchingProjectThenPressesLink() {
        var pressedControls: [Int] = []
        var pressedLinks: [Int] = []
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: chatB, projectName: "Gizmo")
        let collapsedProject = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [AntigravityConversationLink(handle: 101, conversationId: chatA)],
            projectButtons: [
                AntigravityProjectButton(handle: 301, title: "agent-visor", expanded: true),
                AntigravityProjectButton(handle: 302, title: "Gizmo", expanded: false),
            ]
        )
        let expandedProject = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [
                AntigravityConversationLink(handle: 101, conversationId: chatA),
                AntigravityConversationLink(handle: 202, conversationId: chatB),
            ],
            projectButtons: [
                AntigravityProjectButton(handle: 301, title: "agent-visor", expanded: true),
                AntigravityProjectButton(handle: 302, title: "Gizmo", expanded: true),
            ]
        )

        let outcome = AntigravityConversationFocusCoordinator.focus(
            target,
            environment: makeEnv(
                windows: [collapsedProject],
                afterSidebarChange: [[expandedProject]],
                onPressLink: { pressedLinks.append($0); return true },
                onPressControl: { pressedControls.append($0); return true },
                onWaitUntilActive: { _, _ in true }
            )
        )

        XCTAssertEqual(outcome, .focusedConversation)
        XCTAssertEqual(pressedControls, [302])
        XCTAssertEqual(pressedLinks, [202])
    }

    func testDoesNotCollapseProjectWhenAlreadyExpandedOrRestoresWhenExpandedUnknown() {
        let missingChat = "99999999-9999-4444-8888-999999999999"
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: missingChat, projectName: "Gizmo")

        // Case 1: AXExpanded == true -> never presses the project button.
        var pressedWhenKnownExpanded: [Int] = []
        let knownExpandedWindow = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [AntigravityConversationLink(handle: 101, conversationId: chatA)],
            projectButtons: [AntigravityProjectButton(handle: 302, title: "Gizmo", expanded: true)]
        )
        let outcome1 = AntigravityConversationFocusCoordinator.focus(
            target,
            environment: makeEnv(
                windows: [knownExpandedWindow],
                onPressControl: { pressedWhenKnownExpanded.append($0); return true }
            )
        )
        XCTAssertEqual(outcome1, .focusedApplicationFallback(.conversationNotFoundInSidebar))
        XCTAssertEqual(pressedWhenKnownExpanded, [])

        // Case 2: AXExpanded == nil and pressing hides existing links -> restores with a second press.
        var pressedWhenUnknown: [Int] = []
        let beforePress = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [
                AntigravityConversationLink(handle: 101, conversationId: chatA),
                AntigravityConversationLink(handle: 102, conversationId: chatB),
            ],
            projectButtons: [AntigravityProjectButton(handle: 302, title: "Gizmo", expanded: nil)]
        )
        let collapsedAfterPress = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [AntigravityConversationLink(handle: 101, conversationId: chatA)],
            projectButtons: [AntigravityProjectButton(handle: 402, title: "Gizmo", expanded: nil)]
        )
        let outcome2 = AntigravityConversationFocusCoordinator.focus(
            target,
            environment: makeEnv(
                windows: [beforePress],
                afterSidebarChange: [[collapsedAfterPress]],
                onPressControl: { pressedWhenUnknown.append($0); return true }
            )
        )
        XCTAssertEqual(outcome2, .focusedApplicationFallback(.conversationNotFoundInSidebar))
        XCTAssertEqual(pressedWhenUnknown, [302, 402])
    }

    func testFailClosedFallbacksWhenUntrustedWindowMissingOrReadbackUnverified() {
        let target = NativeHelperAntigravityConversationTarget(pid: 36326, conversationId: chatB)

        XCTAssertEqual(
            AntigravityConversationFocusCoordinator.focus(target, environment: makeEnv(trusted: false)),
            .focusedApplicationFallback(.accessibilityUnavailable)
        )
        XCTAssertEqual(
            AntigravityConversationFocusCoordinator.focus(target, environment: makeEnv(windows: [])),
            .focusedApplicationFallback(.windowUnavailable)
        )

        let windowWithMatch = AntigravityWindowSnapshot(
            windowHandle: 1,
            activeURL: "http://127.0.0.1:53610/c/\(chatA)",
            links: [AntigravityConversationLink(handle: 202, conversationId: chatB)]
        )
        XCTAssertEqual(
            AntigravityConversationFocusCoordinator.focus(
                target,
                environment: makeEnv(
                    windows: [windowWithMatch],
                    onPressLink: { _ in true },
                    onWaitUntilActive: { _, _ in false }
                )
            ),
            .focusedApplicationFallback(.selectionUnverified)
        )
    }

    private func makeEnv(
        app: AntigravityConversationFocusCoordinator.Application? = .init(
            bundleIdentifier: "com.google.antigravity",
            terminated: false,
            activate: { true }
        ),
        trusted: Bool = true,
        windows: [AntigravityWindowSnapshot] = [],
        afterSidebarChange: [[AntigravityWindowSnapshot]] = [],
        onRaise: @escaping (Int) -> Void = { _ in },
        onPressLink: @escaping (Int) -> Bool = { _ in false },
        onPressControl: @escaping (Int) -> Bool = { _ in false },
        onWaitUntilActive: @escaping (Int, String) -> Bool = { _, _ in false }
    ) -> AntigravityConversationFocusCoordinator.Environment {
        var sidebarQueue = afterSidebarChange
        return AntigravityConversationFocusCoordinator.Environment(
            application: { _ in app },
            isAccessibilityTrusted: { trusted },
            inspectWindows: { _ in windows },
            raiseWindow: onRaise,
            pressLink: onPressLink,
            pressControl: onPressControl,
            waitUntilActive: onWaitUntilActive,
            waitForSidebarChange: { _, _ in
                if sidebarQueue.isEmpty { return windows }
                return sidebarQueue.removeFirst()
            }
        )
    }
}
