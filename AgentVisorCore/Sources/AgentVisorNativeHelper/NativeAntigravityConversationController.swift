import AgentVisorCore
import AppKit
import ApplicationServices
import Foundation

enum NativeAntigravityConversationController {
    private static let axMessagingTimeoutSeconds: Float = 0.50
    private static let maxScanDepth = 48
    private static let maxVisitedNodes = 4_000
    private static let scanDeadlineSeconds: TimeInterval = 0.60
    // Antigravity 2.43.1 can acknowledge AXPress but ignore it for about two
    // seconds after activation. Keep the first press immediate and retry once
    // after that interval, leaving time for the active document to change.
    private static let activeReadbackTimeoutSeconds: TimeInterval = 3.0
    private static let activeReadbackPollSeconds: TimeInterval = 0.03
    private static let activeReadbackRetryPressAfterSeconds: TimeInterval = 2.25
    private static let sidebarChangeTimeoutSeconds: TimeInterval = 0.60
    private static let sidebarChangePollSeconds: TimeInterval = 0.06
    private static let maxSidebarButtonOffsetX: CGFloat = 160
    private static let chatCanvasPruneOffsetX: CGFloat = 450

    static func focusResponse(
        id: String,
        target: NativeHelperAntigravityConversationTarget,
        environment suppliedEnvironment: AntigravityConversationFocusCoordinator.Environment? = nil
    ) -> NativeHelperResponse {
        let outcome = focus(target, environment: suppliedEnvironment)
        switch outcome {
        case .focusedConversation:
            return .accepted(id: id)
        case .focusedApplicationFallback:
            // Activating the owner alone must not acknowledge a completion.
            return .error(
                id: id, code: .failed,
                message: "Antigravity opened, but the requested conversation could not be verified.",
                reason: "surface_unavailable"
            )
        case .failed(let failure):
            return .error(
                id: id,
                code: .failed,
                message: failure.message,
                reason: failure.rawValue
            )
        }
    }

    static func focus(
        _ target: NativeHelperAntigravityConversationTarget,
        environment suppliedEnvironment: AntigravityConversationFocusCoordinator.Environment? = nil
    ) -> AntigravityConversationFocusOutcome {
        if let suppliedEnvironment {
            return AntigravityConversationFocusCoordinator.focus(target, environment: suppliedEnvironment)
        }
        let session = LiveSession(targetConversationId: target.conversationId)
        return AntigravityConversationFocusCoordinator.focus(target, environment: session.environment())
    }

    static func confirmSelection(
        conversationId: String,
        origin: AntigravityLoopbackOrigin,
        startingURL: String,
        activeURL: () -> String?,
        retry: () -> Void,
        clock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        pause: (TimeInterval) -> Void = Thread.sleep(forTimeInterval:)
    ) -> Bool {
        let start = clock()
        var retried = false
        while true {
            let url = activeURL()
            if AntigravityConversationURL.matches(
                conversationID: conversationId, in: url, expectedOrigin: origin
            ) { return true }
            let elapsed = clock() - start
            guard elapsed < activeReadbackTimeoutSeconds else { return false }
            // Don't override a different selection made during the wait.
            if let url, url != startingURL { return false }
            if !retried, elapsed >= activeReadbackRetryPressAfterSeconds,
               let url, AntigravityConversationURL.origin(from: url) == origin {
                retried = true
                retry()
            }
            pause(activeReadbackPollSeconds)
        }
    }

    private final class LiveSession {
        private let targetConversationId: String
        private var nextHandle = 1
        private var windowsByHandle: [Int: AXUIElement] = [:]
        private var webAreasByWindowHandle: [Int: AXUIElement] = [:]
        private var originsByWindowHandle: [Int: AntigravityLoopbackOrigin] = [:]
        private var linksByHandle: [Int: AXUIElement] = [:]
        private var linkWindowByHandle: [Int: Int] = [:]
        private var pendingSelection: (window: Int, link: AXUIElement, url: String)?
        private var controlsByHandle: [Int: AXUIElement] = [:]

        init(targetConversationId: String) {
            self.targetConversationId = targetConversationId
        }

        func environment() -> AntigravityConversationFocusCoordinator.Environment {
            AntigravityConversationFocusCoordinator.Environment(
                application: { pid in
                    Self.onMainThread {
                        guard let app = NSRunningApplication(processIdentifier: pid) else { return nil }
                        return AntigravityConversationFocusCoordinator.Application(
                            bundleIdentifier: app.bundleIdentifier,
                            terminated: app.isTerminated,
                            activate: {
                                Self.onMainThread { app.activate() }
                            }
                        )
                    }
                },
                isAccessibilityTrusted: { AXIsProcessTrusted() },
                inspectWindows: { [weak self] pid in
                    self?.inspectWindows(pid: pid) ?? []
                },
                raiseWindow: { [weak self] windowHandle in
                    self?.raiseWindow(handle: windowHandle)
                },
                pressLink: { [weak self] linkHandle in
                    self?.pressLink(handle: linkHandle) ?? false
                },
                pressControl: { [weak self] controlHandle in
                    self?.pressControl(handle: controlHandle) ?? false
                },
                waitUntilActive: { [weak self] windowHandle, conversationId in
                    self?.waitUntilActive(windowHandle: windowHandle, conversationId: conversationId) ?? false
                },
                waitForSidebarChange: { [weak self] pid, predicate in
                    self?.waitForSidebarChange(pid: pid, predicate: predicate) ?? []
                }
            )
        }

        private func allocateHandle() -> Int {
            let handle = nextHandle
            nextHandle += 1
            return handle
        }

        private func inspectWindows(pid: Int32) -> [AntigravityWindowSnapshot] {
            let appElement = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(appElement, NativeAntigravityConversationController.axMessagingTimeoutSeconds)

            var rawWindows: [AXUIElement] = []
            if let list = Self.copyElementArray(appElement, attribute: kAXWindowsAttribute) {
                rawWindows = list
            }
            if rawWindows.isEmpty,
               let mainWindow = Self.copyElement(appElement, attribute: kAXMainWindowAttribute) {
                rawWindows = [mainWindow]
            }
            if rawWindows.isEmpty,
               let focusedWindow = Self.copyElement(appElement, attribute: kAXFocusedWindowAttribute) {
                rawWindows = [focusedWindow]
            }

            let standardWindows = rawWindows.filter { window in
                let subrole = Self.copyString(window, attribute: kAXSubroleAttribute)
                return subrole == nil || subrole == kAXStandardWindowSubrole
            }
            let candidates = standardWindows.isEmpty ? rawWindows : standardWindows
            return candidates.map(scanWindow)
        }

        private func scanWindow(_ window: AXUIElement) -> AntigravityWindowSnapshot {
            AXUIElementSetMessagingTimeout(window, NativeAntigravityConversationController.axMessagingTimeoutSeconds)
            let windowHandle = allocateHandle()
            windowsByHandle[windowHandle] = window

            // Phase 1: Locate the live Antigravity AXWebArea cheaply (depth <= 16).
            // If the target conversation is already active, return immediately without
            // scanning the sidebar or chat transcript DOM.
            var liveWebArea = Self.findLiveWebArea(in: window)
            if liveWebArea == nil {
                for _ in 0..<2 {
                    Thread.sleep(forTimeInterval: 0.08)
                    liveWebArea = Self.findLiveWebArea(in: window)
                    if liveWebArea != nil { break }
                }
            }
            if let liveWebArea {
                webAreasByWindowHandle[windowHandle] = liveWebArea.element
                originsByWindowHandle[windowHandle] = liveWebArea.origin
                if AntigravityConversationURL.matches(
                    conversationID: targetConversationId,
                    in: liveWebArea.url,
                    expectedOrigin: liveWebArea.origin
                ) {
                    return AntigravityWindowSnapshot(
                        windowHandle: windowHandle,
                        activeURL: liveWebArea.url,
                        links: []
                    )
                }
            }

            // Phase 2: Scan inside the live AXWebArea (or window if unavailable),
            // pruning right-hand chat canvas subtrees and stopping immediately once
            // the exact target conversation link is found.
            let windowFrame = Self.copyFrame(window)
            let expectedOrigin = liveWebArea?.origin
            let scanRoot = liveWebArea?.element ?? window
            let deadline = Date().addingTimeInterval(NativeAntigravityConversationController.scanDeadlineSeconds)
            var visited = 0
            var queue: [(AXUIElement, Int)] = [(scanRoot, 0)]
            var queueIndex = 0

            var links: [AntigravityConversationLink] = []
            var toggleSidebarHandle: Int?
            var projectButtons: [AntigravityProjectButton] = []

            let ignoredButtonTitles: Set<String> = [
                "Toggle Sidebar",
                "Search Conversations",
                "Archive conversation",
            ]

            while queueIndex < queue.count,
                  visited < NativeAntigravityConversationController.maxVisitedNodes,
                  Date() < deadline {
                let (element, depth) = queue[queueIndex]
                queueIndex += 1
                visited += 1

                let role = Self.copyString(element, attribute: kAXRoleAttribute)
                if role == kAXStaticTextRole {
                    continue
                }

                // Prune subtrees positioned strictly in the right-hand chat canvas so
                // huge transcripts never stall sidebar discovery.
                if depth >= 4,
                   let windowFrame,
                   role == kAXGroupRole || role == "AXScrollArea" || role == "AXGeneric",
                   let frame = Self.copyFrame(element),
                   frame.minX.isFinite,
                   (frame.minX - windowFrame.minX) >= NativeAntigravityConversationController.chatCanvasPruneOffsetX {
                    continue
                }

                if role == "AXLink" {
                    if let url = Self.copyURLString(element),
                       let conversationId = AntigravityConversationURL.conversationID(
                           from: url,
                           expectedOrigin: expectedOrigin
                       ) {
                        let handle = allocateHandle()
                        linksByHandle[handle] = element
                        linkWindowByHandle[handle] = windowHandle
                        links.append(AntigravityConversationLink(handle: handle, conversationId: conversationId))
                        if conversationId.caseInsensitiveCompare(targetConversationId) == .orderedSame {
                            break
                        }
                    }
                    continue
                }

                if role == kAXButtonRole {
                    let description = Self.copyString(element, attribute: kAXDescriptionAttribute)
                    if description == "Toggle Sidebar", toggleSidebarHandle == nil {
                        let handle = allocateHandle()
                        controlsByHandle[handle] = element
                        toggleSidebarHandle = handle
                    } else if description != "Archive conversation",
                              let title = Self.copyString(element, attribute: kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
                              !title.isEmpty,
                              !ignoredButtonTitles.contains(title),
                              Self.isLikelySidebarButton(element, windowFrame: windowFrame) {
                        let handle = allocateHandle()
                        controlsByHandle[handle] = element
                        let expanded = Self.copyBool(element, attribute: kAXExpandedAttribute)
                        projectButtons.append(
                            AntigravityProjectButton(handle: handle, title: title, expanded: expanded)
                        )
                    }
                }

                guard depth < NativeAntigravityConversationController.maxScanDepth else { continue }
                if let children = Self.copyElementArray(element, attribute: kAXChildrenAttribute) {
                    for child in children {
                        queue.append((child, depth + 1))
                    }
                }
            }

            return AntigravityWindowSnapshot(
                windowHandle: windowHandle,
                activeURL: liveWebArea?.url,
                links: links,
                toggleSidebarButtonHandle: toggleSidebarHandle,
                projectButtons: projectButtons
            )
        }

        private func raiseWindow(handle: Int) {
            guard let window = windowsByHandle[handle] else { return }
            AXUIElementSetMessagingTimeout(window, NativeAntigravityConversationController.axMessagingTimeoutSeconds)
            if Self.copyBool(window, attribute: kAXMinimizedAttribute) == true {
                _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            }
            _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        }

        private func pressLink(handle: Int) -> Bool {
            guard let link = linksByHandle[handle], let windowHandle = linkWindowByHandle[handle],
                  let area = webAreasByWindowHandle[windowHandle], let url = Self.copyURLString(area),
                  let origin = originsByWindowHandle[windowHandle],
                  AntigravityConversationURL.origin(from: url) == origin,
                  AntigravityConversationURL.matches(
                      conversationID: targetConversationId, in: Self.copyURLString(link), expectedOrigin: origin
                  ) else { return false }
            pendingSelection = (windowHandle, link, url)
            AXUIElementSetMessagingTimeout(link, NativeAntigravityConversationController.axMessagingTimeoutSeconds)
            _ = AXUIElementPerformAction(link, "AXScrollToVisible" as CFString)
            return AXUIElementPerformAction(link, kAXPressAction as CFString) == .success
        }

        private func pressControl(handle: Int) -> Bool {
            guard let control = controlsByHandle[handle] else { return false }
            AXUIElementSetMessagingTimeout(control, NativeAntigravityConversationController.axMessagingTimeoutSeconds)
            _ = AXUIElementPerformAction(control, "AXScrollToVisible" as CFString)
            return AXUIElementPerformAction(control, kAXPressAction as CFString) == .success
        }

        private func waitUntilActive(windowHandle: Int, conversationId: String) -> Bool {
            guard let origin = originsByWindowHandle[windowHandle],
                  let pendingSelection, pendingSelection.window == windowHandle else { return false }
            return NativeAntigravityConversationController.confirmSelection(
                conversationId: conversationId,
                origin: origin,
                startingURL: pendingSelection.url,
                activeURL: {
                    if let area = self.webAreasByWindowHandle[windowHandle],
                       let url = Self.copyURLString(area) { return url }
                    guard let window = self.windowsByHandle[windowHandle],
                          let refreshed = Self.findLiveWebArea(in: window),
                          refreshed.origin == origin else { return nil }
                    self.webAreasByWindowHandle[windowHandle] = refreshed.element
                    return refreshed.url
                },
                retry: {
                    let link = pendingSelection.link
                    var pid: pid_t = 0
                    guard AXUIElementGetPid(link, &pid) == .success,
                          let window = self.windowsByHandle[windowHandle],
                          Self.onMainThread({ NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }),
                          Self.copyElement(AXUIElementCreateApplication(pid), attribute: kAXFocusedWindowAttribute) == window,
                          AntigravityConversationURL.matches(
                              conversationID: conversationId,
                              in: Self.copyURLString(link),
                              expectedOrigin: origin
                          ) else { return }
                    _ = AXUIElementPerformAction(link, kAXPressAction as CFString)
                }
            )
        }

        private func waitForSidebarChange(
            pid: Int32,
            predicate: ([AntigravityWindowSnapshot]) -> Bool
        ) -> [AntigravityWindowSnapshot] {
            let deadline = Date().addingTimeInterval(NativeAntigravityConversationController.sidebarChangeTimeoutSeconds)
            var latest: [AntigravityWindowSnapshot] = []
            while true {
                Thread.sleep(forTimeInterval: NativeAntigravityConversationController.sidebarChangePollSeconds)
                latest = inspectWindows(pid: pid)
                if predicate(latest) || Date() >= deadline {
                    return latest
                }
            }
        }

        private static func findLiveWebArea(
            in window: AXUIElement
        ) -> (element: AXUIElement, url: String, origin: AntigravityLoopbackOrigin)? {
            let deadline = Date().addingTimeInterval(0.35)
            var queue: [(AXUIElement, Int)] = [(window, 0)]
            var index = 0
            var visited = 0
            while index < queue.count, visited < 512, Date() < deadline {
                let (element, depth) = queue[index]
                index += 1
                visited += 1
                let role = copyString(element, attribute: kAXRoleAttribute)
                if role == "AXWebArea",
                   let url = copyURLString(element),
                   let origin = AntigravityConversationURL.origin(from: url) {
                    return (element, url, origin)
                }
                guard depth < 16, role != kAXStaticTextRole else { continue }
                if let children = copyElementArray(element, attribute: kAXChildrenAttribute) {
                    for child in children {
                        queue.append((child, depth + 1))
                    }
                }
            }
            return nil
        }

        private static func isLikelySidebarButton(_ element: AXUIElement, windowFrame: CGRect?) -> Bool {
            guard let windowFrame, let buttonFrame = copyFrame(element) else {
                return true
            }
            guard buttonFrame.width > 0, buttonFrame.height > 0,
                  buttonFrame.minX.isFinite, windowFrame.minX.isFinite else {
                return false
            }
            return (buttonFrame.minX - windowFrame.minX) < NativeAntigravityConversationController.maxSidebarButtonOffsetX
        }

        private static func copyString(_ element: AXUIElement, attribute: String) -> String? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
                return nil
            }
            return value as? String
        }

        private static func copyURLString(_ element: AXUIElement) -> String? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXURLAttribute as CFString, &value) == .success else {
                return nil
            }
            if let url = value as? URL {
                return url.absoluteString
            }
            if let string = value as? String {
                return string
            }
            return nil
        }

        private static func copyBool(_ element: AXUIElement, attribute: String) -> Bool? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
                  let number = value as? NSNumber,
                  CFGetTypeID(number) == CFBooleanGetTypeID() else {
                return nil
            }
            return number.boolValue
        }

        private static func copyElement(_ element: AXUIElement, attribute: String) -> AXUIElement? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
                  let ref = value,
                  CFGetTypeID(ref) == AXUIElementGetTypeID() else {
                return nil
            }
            return unsafeBitCast(ref, to: AXUIElement.self)
        }

        private static func copyElementArray(_ element: AXUIElement, attribute: String) -> [AXUIElement]? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
                  let array = value as? [AXUIElement] else {
                return nil
            }
            return array
        }

        private static func copyFrame(_ element: AXUIElement) -> CGRect? {
            var posValue: CFTypeRef?
            var sizeValue: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posValue) == .success,
                  AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeValue) == .success,
                  let posRef = posValue, let sizeRef = sizeValue,
                  CFGetTypeID(posRef) == AXValueGetTypeID(),
                  CFGetTypeID(sizeRef) == AXValueGetTypeID() else {
                return nil
            }
            var origin = CGPoint.zero
            var size = CGSize.zero
            guard AXValueGetValue(unsafeBitCast(posRef, to: AXValue.self), .cgPoint, &origin),
                  AXValueGetValue(unsafeBitCast(sizeRef, to: AXValue.self), .cgSize, &size) else {
                return nil
            }
            return CGRect(origin: origin, size: size)
        }

        private static func onMainThread<T>(_ work: () -> T) -> T {
            if Thread.isMainThread {
                return work()
            }
            return DispatchQueue.main.sync(execute: work)
        }
    }
}
