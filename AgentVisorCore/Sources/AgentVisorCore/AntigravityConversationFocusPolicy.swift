import Foundation

public struct AntigravityLoopbackOrigin: Equatable, Hashable, Sendable {
    public let scheme: String
    public let host: String
    public let port: Int?

    public init(scheme: String, host: String, port: Int?) {
        self.scheme = scheme.lowercased()
        self.host = host.lowercased()
        self.port = port
    }
}

public enum AntigravityConversationURL {
    private static let loopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1"]

    /// Extracts the normalized loopback origin (`http`/`https` on localhost/127.0.0.1/::1)
    /// from an Antigravity `AXWebArea.AXURL` or `AXLink.AXURL`.
    public static func origin(from urlString: String) -> AntigravityLoopbackOrigin? {
        guard let components = URLComponents(string: urlString),
              let rawScheme = components.scheme?.lowercased(),
              rawScheme == "http" || rawScheme == "https",
              let rawHost = components.host?.lowercased(),
              loopbackHosts.contains(rawHost) else {
            return nil
        }
        return AntigravityLoopbackOrigin(scheme: rawScheme, host: rawHost, port: components.port)
    }

    /// Extracts the exact conversation ID from a loopback `/c/<conversationId>` URL.
    /// Rejects non-loopback hosts, non-http(s) schemes, extra path segments, and
    /// path-traversal tokens. When `expectedOrigin` is supplied, the URL must also
    /// match that exact scheme/host/port so links from unrelated local servers never match.
    public static func conversationID(
        from urlString: String,
        expectedOrigin: AntigravityLoopbackOrigin? = nil
    ) -> String? {
        guard let components = URLComponents(string: urlString),
              let actualOrigin = origin(from: urlString) else {
            return nil
        }
        if let expectedOrigin, actualOrigin != expectedOrigin {
            return nil
        }
        let segments = components.path
            .split(separator: "/", omittingEmptySubsequences: true)
            .map(String.init)
        guard segments.count == 2, segments[0] == "c" else {
            return nil
        }
        let candidate = segments[1]
        guard isValidConversationID(candidate) else {
            return nil
        }
        return candidate
    }

    public static func matches(
        conversationID targetID: String,
        in urlString: String?,
        expectedOrigin: AntigravityLoopbackOrigin? = nil
    ) -> Bool {
        guard let urlString,
              isValidConversationID(targetID),
              let extracted = conversationID(from: urlString, expectedOrigin: expectedOrigin) else {
            return false
        }
        return extracted.caseInsensitiveCompare(targetID) == .orderedSame
    }

    public static func isValidConversationID(_ value: String) -> Bool {
        value.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", options: .regularExpression) != nil
            && !value.contains("..")
    }
}

public struct AntigravityConversationLink: Equatable, Sendable {
    public let handle: Int
    public let conversationId: String

    public init(handle: Int, conversationId: String) {
        self.handle = handle
        self.conversationId = conversationId
    }
}

public struct AntigravityProjectButton: Equatable, Sendable {
    public let handle: Int
    public let title: String
    /// `true`/`false` when the button exposes `AXExpanded`; `nil` otherwise.
    public let expanded: Bool?

    public init(handle: Int, title: String, expanded: Bool? = nil) {
        self.handle = handle
        self.title = title
        self.expanded = expanded
    }
}

public struct AntigravityWindowSnapshot: Equatable, Sendable {
    public let windowHandle: Int
    public let activeURL: String?
    public let links: [AntigravityConversationLink]
    public let toggleSidebarButtonHandle: Int?
    public let projectButtons: [AntigravityProjectButton]

    public init(
        windowHandle: Int,
        activeURL: String?,
        links: [AntigravityConversationLink],
        toggleSidebarButtonHandle: Int? = nil,
        projectButtons: [AntigravityProjectButton] = []
    ) {
        self.windowHandle = windowHandle
        self.activeURL = activeURL
        self.links = links
        self.toggleSidebarButtonHandle = toggleSidebarButtonHandle
        self.projectButtons = projectButtons
    }

    public var origin: AntigravityLoopbackOrigin? {
        activeURL.flatMap(AntigravityConversationURL.origin(from:))
    }

    public func isActiveConversation(_ conversationId: String) -> Bool {
        AntigravityConversationURL.matches(conversationID: conversationId, in: activeURL)
    }

    public func matchingLink(for conversationId: String) -> AntigravityConversationLink? {
        links.first { $0.conversationId.caseInsensitiveCompare(conversationId) == .orderedSame }
    }

    /// Returns the single project header button matching `projectName`, or `nil`
    /// if missing or ambiguous (more than one button with the same title).
    public func uniqueProjectButton(named projectName: String) -> AntigravityProjectButton? {
        let matches = projectButtons.filter { $0.title == projectName }
        return matches.count == 1 ? matches[0] : nil
    }
}

public enum AntigravityConversationFallbackReason: String, Equatable, Sendable {
    case accessibilityUnavailable = "accessibility_unavailable"
    case windowUnavailable = "window_unavailable"
    case conversationNotFoundInSidebar = "conversation_not_found_in_sidebar"
    case selectionUnverified = "selection_unverified"
}

public enum AntigravityConversationFocusFailure: String, Equatable, Sendable {
    case invalidTarget = "invalid_target"
    case processMissing = "process_missing"
    case processTerminated = "process_terminated"
    case bundleMismatch = "bundle_mismatch"
    case activationFailed = "activation_failed"

    public var message: String {
        switch self {
        case .invalidTarget:
            return "The Antigravity conversation target is invalid."
        case .processMissing, .processTerminated:
            return "The owning Antigravity process is no longer running."
        case .bundleMismatch:
            return "The owning process no longer matches Antigravity."
        case .activationFailed:
            return "The requested Antigravity application could not be focused."
        }
    }
}

public enum AntigravityConversationFocusOutcome: Equatable, Sendable {
    /// Verified active conversation in Antigravity (`AXWebArea.AXURL` confirmed `/c/<id>`).
    case focusedConversation
    /// Activated Antigravity.app cleanly without pressing an ambiguous or unverified item.
    case focusedApplicationFallback(AntigravityConversationFallbackReason)
    /// Target or owning process failed validation, or app activation failed.
    case failed(AntigravityConversationFocusFailure)
}

/// Deterministic, fail-closed focus coordinator for Antigravity Desktop conversations.
///
/// Switching order:
/// 1. Validate target and owning `com.google.antigravity` process, then activate the app.
/// 2. Already-open fast path: if any window's `AXWebArea.AXURL` is already `/c/<id>`, raise it.
/// 3. Exact-UUID sidebar link press: press the matching `AXLink` and confirm `AXWebArea.AXURL` readback.
/// 4. Sidebar/project recovery: if sidebar is hidden (`links.isEmpty`), press `Toggle Sidebar`; if still
///    missing and `projectName` is known, expand that unique collapsed project group (restoring it if an
///    already-expanded group with unknown `AXExpanded` was accidentally collapsed).
/// 5. Fail-closed fallback: leave Antigravity frontmost without clicking any ambiguous or title-only row.
public enum AntigravityConversationFocusCoordinator {
    public struct Application {
        public let bundleIdentifier: String?
        public let terminated: Bool
        public let activate: () -> Bool

        public init(bundleIdentifier: String?, terminated: Bool, activate: @escaping () -> Bool) {
            self.bundleIdentifier = bundleIdentifier
            self.terminated = terminated
            self.activate = activate
        }
    }

    public struct Environment {
        public let application: (Int32) -> Application?
        public let isAccessibilityTrusted: () -> Bool
        public let inspectWindows: (Int32) -> [AntigravityWindowSnapshot]
        public let raiseWindow: (Int) -> Void
        public let pressLink: (Int) -> Bool
        public let pressControl: (Int) -> Bool
        public let waitUntilActive: (_ windowHandle: Int, _ conversationId: String) -> Bool
        public let waitForSidebarChange: (
            _ pid: Int32,
            _ predicate: ([AntigravityWindowSnapshot]) -> Bool
        ) -> [AntigravityWindowSnapshot]

        public init(
            application: @escaping (Int32) -> Application?,
            isAccessibilityTrusted: @escaping () -> Bool,
            inspectWindows: @escaping (Int32) -> [AntigravityWindowSnapshot],
            raiseWindow: @escaping (Int) -> Void,
            pressLink: @escaping (Int) -> Bool,
            pressControl: @escaping (Int) -> Bool,
            waitUntilActive: @escaping (_ windowHandle: Int, _ conversationId: String) -> Bool,
            waitForSidebarChange: @escaping (
                _ pid: Int32,
                _ predicate: ([AntigravityWindowSnapshot]) -> Bool
            ) -> [AntigravityWindowSnapshot]
        ) {
            self.application = application
            self.isAccessibilityTrusted = isAccessibilityTrusted
            self.inspectWindows = inspectWindows
            self.raiseWindow = raiseWindow
            self.pressLink = pressLink
            self.pressControl = pressControl
            self.waitUntilActive = waitUntilActive
            self.waitForSidebarChange = waitForSidebarChange
        }
    }

    public static func focus(
        _ target: NativeHelperAntigravityConversationTarget,
        environment: Environment
    ) -> AntigravityConversationFocusOutcome {
        guard target.isValid else {
            return .failed(.invalidTarget)
        }
        guard let app = environment.application(target.pid) else {
            return .failed(.processMissing)
        }
        guard !app.terminated else {
            return .failed(.processTerminated)
        }
        guard app.bundleIdentifier == target.bundleIdentifier else {
            return .failed(.bundleMismatch)
        }
        guard app.activate() else {
            return .failed(.activationFailed)
        }
        guard environment.isAccessibilityTrusted() else {
            return .focusedApplicationFallback(.accessibilityUnavailable)
        }

        var windows = environment.inspectWindows(target.pid)
        guard !windows.isEmpty else {
            return .focusedApplicationFallback(.windowUnavailable)
        }

        // Step 1: Already-open fast path.
        if let activeWindow = windows.first(where: { $0.isActiveConversation(target.conversationId) }) {
            environment.raiseWindow(activeWindow.windowHandle)
            return .focusedConversation
        }

        // Step 2: Direct exact-UUID sidebar link press + readback verification.
        if let directOutcome = pressMatchingLink(in: windows, conversationId: target.conversationId, environment: environment) {
            return directOutcome
        }

        // Step 3: Collapsed sidebar recovery (no sidebar links visible anywhere).
        let hasAnyLinks = windows.contains { !$0.links.isEmpty }
        if !hasAnyLinks,
           let sidebarHost = windows.first(where: { $0.toggleSidebarButtonHandle != nil }),
           let toggleHandle = sidebarHost.toggleSidebarButtonHandle {
            environment.raiseWindow(sidebarHost.windowHandle)
            if environment.pressControl(toggleHandle) {
                windows = environment.waitForSidebarChange(target.pid) { updated in
                    updated.contains { window in
                        window.isActiveConversation(target.conversationId)
                            || window.matchingLink(for: target.conversationId) != nil
                            || !window.links.isEmpty
                            || !window.projectButtons.isEmpty
                    }
                }
                if let activeWindow = windows.first(where: { $0.isActiveConversation(target.conversationId) }) {
                    environment.raiseWindow(activeWindow.windowHandle)
                    return .focusedConversation
                }
                if let sidebarOutcome = pressMatchingLink(in: windows, conversationId: target.conversationId, environment: environment) {
                    return sidebarOutcome
                }
            }
        }

        // Step 4: Collapsed project group recovery (exact unique project header button).
        if let projectName = target.projectName,
           let candidate = findUniqueProjectCandidate(named: projectName, in: windows),
           candidate.button.expanded != true {
            let linkCountBefore = candidate.window.links.count
            environment.raiseWindow(candidate.window.windowHandle)
            if environment.pressControl(candidate.button.handle) {
                let updatedWindows = environment.waitForSidebarChange(target.pid) { updated in
                    updated.contains { window in
                        window.matchingLink(for: target.conversationId) != nil
                    } || updated.first(where: { $0.windowHandle == candidate.window.windowHandle })
                        .map { $0.links.count != linkCountBefore } == true
                }
                if let projectOutcome = pressMatchingLink(in: updatedWindows, conversationId: target.conversationId, environment: environment) {
                    return projectOutcome
                }
                // If AXExpanded was unknown and pressing the project header hid existing links,
                // the project was already expanded; press once more to restore the user's sidebar.
                if candidate.button.expanded == nil,
                   let updatedHost = updatedWindows.first(where: { $0.windowHandle == candidate.window.windowHandle }),
                   updatedHost.links.count < linkCountBefore,
                   let restoreButton = updatedHost.uniqueProjectButton(named: projectName) {
                    _ = environment.pressControl(restoreButton.handle)
                }
            }
        }

        // Step 5: Fail-closed fallback — Antigravity is already activated and frontmost.
        if let primary = windows.first {
            environment.raiseWindow(primary.windowHandle)
        }
        return .focusedApplicationFallback(.conversationNotFoundInSidebar)
    }

    private static func pressMatchingLink(
        in windows: [AntigravityWindowSnapshot],
        conversationId: String,
        environment: Environment
    ) -> AntigravityConversationFocusOutcome? {
        for window in windows {
            if let link = window.matchingLink(for: conversationId) {
                environment.raiseWindow(window.windowHandle)
                guard environment.pressLink(link.handle) else {
                    return .focusedApplicationFallback(.selectionUnverified)
                }
                if environment.waitUntilActive(window.windowHandle, conversationId) {
                    return .focusedConversation
                }
                return .focusedApplicationFallback(.selectionUnverified)
            }
        }
        return nil
    }

    private static func findUniqueProjectCandidate(
        named projectName: String,
        in windows: [AntigravityWindowSnapshot]
    ) -> (window: AntigravityWindowSnapshot, button: AntigravityProjectButton)? {
        for window in windows {
            if let button = window.uniqueProjectButton(named: projectName) {
                return (window, button)
            }
        }
        return nil
    }
}
