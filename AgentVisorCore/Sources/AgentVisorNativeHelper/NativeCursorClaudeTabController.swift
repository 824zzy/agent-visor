import AgentVisorCore
import AppKit
import ApplicationServices
import Darwin
import Foundation

enum NativeCursorClaudeTabController {
    struct Window {
        let handle: Int
        let title: String
        let document: String?
        var frame: CGRect? = nil
    }

    struct Tab {
        let handle: Int
        let title: String
        let selected: Bool
    }

    struct Environment {
        let workerMatches: () -> Bool
        let windows: () -> [Window]
        let tabs: (Int, Int) -> [Tab]
        let selectedSessionMatches: (Int) -> Bool
        let raise: (Int) -> Void
        let isFocused: (Int) -> Bool
        let select: (Int, Int, () -> Bool) -> Bool
        let wait: (() -> Bool) -> Bool
        let focusComposer: (Int, () -> Bool) -> Bool
        var tabReadFailure: (Int) -> Failure? = { _ in nil }
    }

    struct TabPointer {
        let frame: () -> CGRect?
        let reveal: () -> Bool
        let hitsTab: (CGPoint) -> Bool
    }

    @discardableResult
    static func selectTab(using pointer: TabPointer, isCurrent: () -> Bool, activate: (CGPoint) -> Bool) -> Bool {
        func verifiedClickLocation(_ frame: CGRect) -> CGPoint? {
            guard frame.width > 8, frame.height > 8, frame.minX.isFinite, frame.midY.isFinite else { return nil }
            let location = CGPoint(x: frame.minX + min(24, frame.width / 2), y: frame.midY)
            return pointer.hitsTab(location) ? location : nil
        }
        guard isCurrent(), let frame = pointer.frame(), frame.height > 8 else { return false }
        var location = verifiedClickLocation(frame)
        if location == nil {
            // Cursor leaves offscreen tabs in its AX tab group with a clipped
            // frame. A sliver can also be covered by the tab strip's toolbar.
            // Reveal the already-bound AX element and verify its new hit point.
            guard isCurrent(), pointer.reveal(), waitFor({
                location = pointer.frame().flatMap(verifiedClickLocation)
                return location != nil
            }) else { return false }
        }
        guard let location, isCurrent(), pointer.hitsTab(location) else { return false }
        return activate(location)
    }

    private enum Binding {
        case tab(Window, Tab)
        case selectedSession(Window)
    }

    enum Failure: String, Error {
        case invalidTarget = "invalid_target"
        case accessibilityUnavailable = "cursor_accessibility_unavailable"
        case tabBindingUnavailable = "cursor_tab_binding_unavailable"
        case activationFailed = "activation_failed"
        case workerChanged = "cursor_worker_changed"
        case windowBindingChanged = "cursor_window_binding_changed"
        case windowFocusLost = "cursor_window_focus_lost"
        case tabHandleChanged = "cursor_tab_handle_changed"
        case selectedSessionChanged = "cursor_selected_session_changed"
        case tabHitUnavailable = "cursor_tab_hit_unavailable"
        case selectionUnconfirmed = "cursor_selection_unconfirmed"
        case inputFocusUnconfirmed = "cursor_input_focus_unconfirmed"
        case windowMissing = "cursor_window_missing"
        case workspaceTitleMismatch = "cursor_workspace_title_mismatch"
        case workspaceDocumentMismatch = "cursor_workspace_document_mismatch"
        case windowAmbiguous = "cursor_window_ambiguous"
        case tabScanDeadline = "cursor_tab_scan_deadline"
        case tabScanBudget = "cursor_tab_scan_budget"
        case tabGroupMissing = "cursor_tab_group_missing"
        case tabGroupAmbiguous = "cursor_tab_group_ambiguous"
        case tabChildrenInvalid = "cursor_tab_children_invalid"
        case tabTitleMissing = "cursor_tab_title_missing"
        case tabTitleAmbiguous = "cursor_tab_title_ambiguous"
        case tabCountMismatch = "cursor_tab_count_mismatch"
        case tabIndexMismatch = "cursor_tab_index_mismatch"
    }

    static func focusResponse(id: String, target: NativeHelperCursorClaudeTabTarget, environment: Environment? = nil)
        -> NativeHelperResponse {
        guard let failure = focusFailure(target, environment: environment) else { return .accepted(id: id) }
        return .error(id: id, code: .failed,
                      message: "Agent Visor couldn’t verify selection of this Claude Code tab in Cursor. Select it directly in Cursor.",
                      reason: failure.rawValue)
    }

    static func focus(_ target: NativeHelperCursorClaudeTabTarget, environment: Environment? = nil) -> Bool {
        focusFailure(target, environment: environment) == nil
    }

    private static func focusFailure(_ target: NativeHelperCursorClaudeTabTarget, environment: Environment?) -> Failure? {
        guard target.isValid else { return .invalidTarget }
        guard let environment = environment ?? liveEnvironment(target) else { return .accessibilityUnavailable }
        let workspaceName = URL(fileURLWithPath: target.workspace).lastPathComponent
        let workspaceTitleSegment = " — " + workspaceName
        var bindingFailure: Failure = .windowMissing
        func compatibleWindows() -> [Window] {
            // A document path disambiguates windows with the same workspace
            // name. Keep windows with missing paths in the ambiguity check.
            let windows = environment.windows()
            bindingFailure = windows.isEmpty ? .windowMissing : .workspaceTitleMismatch
            return windows.filter { window in
                // Cursor can append editor decorations after the workspace name.
                guard window.title == workspaceName || window.title.hasSuffix(workspaceTitleSegment)
                    || window.title.contains(workspaceTitleSegment + " — ") else { return false }
                bindingFailure = .workspaceDocumentMismatch
                guard let document = window.document else { return true }
                return document == target.workspace || document.hasPrefix(target.workspace + "/")
            }
        }
        func candidateWindows() -> (windows: [Window], ambiguous: Bool) {
            let compatible = compatibleWindows()
            guard !compatible.isEmpty else { return ([], false) }
            let documented = compatible.filter { $0.document != nil }
            if !documented.isEmpty { return (documented, false) }
            // Cursor drops AXDocument while a Claude webview owns focus. A
            // unique workspace-title candidate can still be bound by the
            // exact session-derived tab index/count/title below. The saved
            // frame is only a disambiguator; it is not live identity and may
            // be stale after a display or window-layout change.
            if compatible.count == 1 { return (compatible, false) }
            guard let expected = target.windowFrame else { return ([], true) }
            let framed = compatible.filter { window in
                guard let live = window.frame else { return false }
                return abs(live.minX - expected.x) <= 2 && abs(live.minY - expected.y) <= 2
                    && abs(live.width - expected.width) <= 2 && abs(live.height - expected.height) <= 2
            }
            return framed.count == 1 ? (framed, false) : ([], true)
        }
        func exactBindings(in windows: [Window]) -> [(window: Window, tab: Tab)] {
            windows.compactMap { window in
                let tabs = environment.tabs(window.handle, target.group)
                if let failure = environment.tabReadFailure(window.handle) {
                    bindingFailure = failure
                    return nil
                }
                if let failure = tabFingerprintFailure(target, tabs: tabs) {
                    bindingFailure = failure
                    return nil
                }
                return (window, tabs[target.index])
            }
        }
        func windowBindingFailure(_ window: Window) -> Failure? {
            let candidates = candidateWindows()
            guard !candidates.ambiguous else { return .windowAmbiguous }
            guard candidates.windows.contains(where: { $0.handle == window.handle }) else {
                return .windowBindingChanged
            }
            let bindings = exactBindings(in: candidates.windows)
            if bindings.isEmpty, candidates.windows.count == 1 { return bindingFailure }
            guard bindings.count == 1, bindings[0].window.handle == window.handle else {
                return .windowBindingChanged
            }
            return nil
        }
        func selectedSessionWindow() -> Window? {
            let candidates = candidateWindows()
            guard !candidates.ambiguous else { return nil }
            let matches = candidates.windows.filter { environment.selectedSessionMatches($0.handle) }
            return matches.count == 1 ? matches[0] : nil
        }
        var initial: Binding?
        var invalidObservation: Failure?
        guard environment.wait({
            guard environment.workerMatches() else {
                invalidObservation = .workerChanged
                return true
            }
            let candidates = candidateWindows()
            if candidates.ambiguous {
                invalidObservation = .windowAmbiguous
                return true
            }
            guard !candidates.windows.isEmpty else { return false }
            let bindings = exactBindings(in: candidates.windows)
            if bindings.count > 1 {
                invalidObservation = .tabBindingUnavailable
                return true
            }
            if let binding = bindings.first {
                initial = .tab(binding.window, binding.tab)
                return true
            }
            // Cursor persists a renamed webview title and updates its
            // Accessibility tab label asynchronously. The selected webview's
            // exact Claude session UUID is stronger identity than either
            // mutable title, so it may safely bind the already selected tab.
            let selected = candidates.windows.filter { environment.selectedSessionMatches($0.handle) }
            if selected.count > 1 {
                invalidObservation = .tabBindingUnavailable
                return true
            }
            guard let window = selected.first else { return false }
            initial = .selectedSession(window)
            return true
        }), invalidObservation == nil, let initial else { return invalidObservation ?? bindingFailure }
        if case .selectedSession(let window) = initial {
            environment.raise(window.handle)
            var verificationFailure: Failure?
            func sessionStillMatches() -> Bool {
                if !environment.isFocused(window.handle) {
                    verificationFailure = .windowFocusLost
                } else if !environment.workerMatches() {
                    verificationFailure = .workerChanged
                } else {
                    verificationFailure = selectedSessionWindow()?.handle == window.handle ? nil : .selectedSessionChanged
                }
                return verificationFailure == nil
            }
            guard environment.wait(sessionStillMatches) else {
                return verificationFailure == .windowFocusLost ? .activationFailed : verificationFailure ?? .selectedSessionChanged
            }
            let inputFocused = environment.focusComposer(window.handle, sessionStillMatches)
            guard sessionStillMatches() else { return verificationFailure }
            return inputFocused ? nil : .inputFocusUnconfirmed
        }
        guard case .tab(let window, let tab) = initial else { return .tabBindingUnavailable }
        environment.raise(window.handle)
        guard environment.wait({ environment.isFocused(window.handle) }) else { return .activationFailed }
        if let failure = windowBindingFailure(window) { return failure }
        guard environment.workerMatches() else { return .workerChanged }
        func currentTab() -> Result<Tab, Failure> {
            guard environment.isFocused(window.handle) else { return .failure(.windowFocusLost) }
            let tabs = environment.tabs(window.handle, target.group)
            if let failure = environment.tabReadFailure(window.handle) ?? tabFingerprintFailure(target, tabs: tabs) {
                return .failure(failure)
            }
            let current = tabs[target.index]
            guard current.handle == tab.handle else { return .failure(.tabHandleChanged) }
            return .success(current)
        }
        let current: Tab
        switch currentTab() {
        case .success(let observed): current = observed
        case .failure(let failure): return failure
        }
        let clickPosted = current.selected || environment.select(window.handle, tab.handle) {
            guard case .success(let observed) = currentTab(), !observed.selected else { return false }
            return environment.workerMatches()
        }
        func tabIsSelected() -> Bool {
            guard case .success(let observed) = currentTab() else { return false }
            return observed.selected
        }
        guard environment.wait(tabIsSelected) else {
            if case .failure(let failure) = currentTab() { return failure }
            guard environment.workerMatches() else { return .workerChanged }
            return clickPosted ? .selectionUnconfirmed : .tabHitUnavailable
        }
        guard environment.workerMatches() else { return .workerChanged }
        // A selected tab can still leave keyboard focus in another editor group.
        let inputFocused = environment.focusComposer(window.handle) { tabIsSelected() && environment.workerMatches() }
        switch currentTab() {
        case .success(let observed):
            guard observed.selected else { return .selectionUnconfirmed }
            guard environment.workerMatches() else { return .workerChanged }
            return inputFocused ? nil : .inputFocusUnconfirmed
        case .failure(let failure): return failure
        }
    }

    private static func tabFingerprintFailure(_ target: NativeHelperCursorClaudeTabTarget, tabs: [Tab]) -> Failure? {
        guard tabs.count == target.count else { return .tabCountMismatch }
        let count = tabs.filter { $0.title == target.title }.count
        guard count > 0 else { return .tabTitleMissing }
        guard count == 1 else { return .tabTitleAmbiguous }
        guard tabs[target.index].title == target.title else { return .tabIndexMismatch }
        return nil
    }

    private static func liveEnvironment(_ target: NativeHelperCursorClaudeTabTarget) -> Environment? {
        guard AXIsProcessTrusted(), let app = NSRunningApplication(processIdentifier: target.pid),
              app.bundleIdentifier == "com.todesktop.230313mzl4w4u92", !app.isTerminated else { return nil }
        let accessibility = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(accessibility, 0.12)
        let live = CursorAccessibility(app: app, accessibility: accessibility)
        return Environment(
            workerMatches: { workerMatches(target) },
            windows: live.windows,
            tabs: { live.tabs(window: $0, group: $1, title: target.title) },
            selectedSessionMatches: { live.selectedSessionMatches(window: $0, sessionId: target.sessionId) },
            raise: live.raise,
            isFocused: live.isFocused,
            select: live.select,
            wait: waitFor,
            focusComposer: { window, tabIsSelected in
                live.focusComposer(window: window, sessionId: target.sessionId, tabIsSelected: tabIsSelected)
            },
            tabReadFailure: { live.tabReadFailures[$0] }
        )
    }

    fileprivate static func waitFor(_ check: () -> Bool) -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + 0.4
        repeat {
            if check() { return true }
            Thread.sleep(forTimeInterval: 0.025)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return false
    }

    private static func workerMatches(_ target: NativeHelperCursorClaudeTabTarget) -> Bool {
        guard let worker = NativeProcessIdentityProbe.read(pid: target.workerPID),
              worker.token == target.processStartToken, worker.tty == nil else { return false }
        // Bind the exact worker to this particular Cursor process.
        var pid = target.workerPID
        var belongsToCursor = false
        for _ in 0..<16 {
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
                  info.pbi_pid == UInt32(pid), info.pbi_ppid > 1 else { break }
            pid = Int32(info.pbi_ppid)
            if pid == target.pid { belongsToCursor = true; break }
        }
        guard belongsToCursor else { return false }
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".claude/sessions/\(target.workerPID).json")
        guard let file = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? file.close() }
        var info = stat()
        guard fstat(file.fileDescriptor, &info) == 0,
              info.st_uid == getuid(), info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
              info.st_mtimespec.tv_sec >= Int(worker.startedAt.timeIntervalSince1970),
              let bytes = try? file.read(upToCount: 256 * 1024 + 1), bytes.count <= 256 * 1024,
              let metadata = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any],
              metadata["sessionId"] as? String == target.sessionId, metadata["cwd"] as? String == target.cwd,
              metadata["entrypoint"] as? String == "claude-vscode", metadata["kind"] as? String == "interactive",
              metadata["parkedJobId"] == nil, metadata["spare"] as? Bool != true else { return false }
        let status = (metadata["status"] as? String ?? "").lowercased()
        return !["ended", "exited", "closed", "deactivated", "inactive", "stopped", "terminated"].contains(status)
            && NativeProcessIdentityProbe.read(pid: target.workerPID)?.preciseStartMicros == worker.preciseStartMicros
    }
}

private final class CursorAccessibility {
    private let app: NSRunningApplication
    private let accessibility: AXUIElement
    private var elements: [AXUIElement] = []
    private var boundTabs: [Int: [AXUIElement]] = [:]
    private(set) var tabReadFailures: [Int: NativeCursorClaudeTabController.Failure] = [:]

    init(app: NSRunningApplication, accessibility: AXUIElement) {
        self.app = app
        self.accessibility = accessibility
    }

    func windows() -> [NativeCursorClaudeTabController.Window] {
        let windows = attribute(accessibility, "AXWindows") as? [AXUIElement] ?? []
        guard windows.count <= 32 else { return [] }
        return windows.map { window in
            let document = string(window, "AXDocument")
            let file = URL(string: document).flatMap { $0.isFileURL ? $0.path : nil }
            return .init(handle: handle(window), title: string(window, "AXTitle"), document: file, frame: frame(window))
        }
    }

    func tabs(window: Int, group: Int, title: String) -> [NativeCursorClaudeTabController.Tab] {
        // The editor tab strips are stable while moving selection. Re-read
        // their children for readback so a reordered or replaced tab fails.
        tabReadFailures[window] = nil
        let groups = boundTabs[window] ?? editorTabGroups(in: elements[window], windowHandle: window)
        if tabReadFailures[window] != nil { return [] }
        let suffix = ", Editor Group \(group)"
        var sameNameCount = 0
        let matching = groups.compactMap { group -> [NativeCursorClaudeTabController.Tab]? in
            let children = attribute(group, "AXChildren") as? [AXUIElement] ?? []
            guard (1...128).contains(children.count) else {
                tabReadFailures[window] = .tabChildrenInvalid
                return nil
            }
            var tabs: [NativeCursorClaudeTabController.Tab] = []
            var matchesGroup = true
            for child in children {
                guard string(child, "AXSubrole") == "AXTabButton" else {
                    tabReadFailures[window] = .tabChildrenInvalid
                    return nil
                }
                let description = string(child, "AXDescription")
                if let delimiter = description.range(of: ", Editor Group ", options: .backwards),
                   String(description[..<delimiter.lowerBound]) == title {
                    sameNameCount += 1
                }
                guard description.hasSuffix(suffix) else {
                    matchesGroup = false
                    continue
                }
                tabs.append(.init(handle: handle(child), title: String(description.dropLast(suffix.count)),
                    selected: (attribute(child, "AXSelected") as? Bool) == true))
            }
            return matchesGroup ? tabs : nil
        }
        guard sameNameCount == 1, matching.count == 1 else {
            if matching.count > 1 { tabReadFailures[window] = .tabGroupAmbiguous }
            else if sameNameCount > 1 { tabReadFailures[window] = .tabTitleAmbiguous }
            else if matching.isEmpty { tabReadFailures[window] = tabReadFailures[window] ?? .tabGroupMissing }
            else { tabReadFailures[window] = .tabTitleMissing }
            return []
        }
        tabReadFailures[window] = nil
        // Do not retain a transiently empty or incomplete initial scan. Once
        // the exact group is bound, keep using it for post-raise readback so a
        // replaced group still fails closed.
        boundTabs[window] = groups
        return matching[0]
    }

    func selectedSessionMatches(window: Int, sessionId: String) -> Bool {
        guard elements.indices.contains(window) else { return false }
        let windowElement = elements[window]
        guard let windowFrame = frame(windowElement) else { return false }
        var pending = [windowElement]
        var remaining = 3_000
        let deadline = ProcessInfo.processInfo.systemUptime + 0.2
        var match: AXUIElement?
        while let element = pending.popLast() {
            guard remaining > 0, ProcessInfo.processInfo.systemUptime < deadline else { return false }
            remaining -= 1
            let role = string(element, "AXRole")
            if role == "AXWebArea", let url = attribute(element, "AXURL") as? URL,
               let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
               parts.scheme == "vscode-webview" {
                let items = parts.queryItems ?? []
                if items.contains(where: {
                    $0.name == "extensionId" && $0.value?.lowercased() == "anthropic.claude-code"
                }), let session = items.first(where: { $0.name == "session" })?.value {
                    guard session == sessionId, (attribute(element, "AXHidden") as? Bool) != true,
                          let webFrame = frame(element), webFrame.width > 1, webFrame.height > 1,
                          webFrame.intersects(windowFrame), match == nil else { return false }
                    match = element
                    continue
                }
            }
            guard !["AXTextArea", "AXTextField", "AXStaticText", "AXTabGroup", "AXMenuBar"].contains(role) else {
                continue
            }
            let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
            pending.append(contentsOf: children)
        }
        return match != nil
    }

    func raise(_ window: Int) {
        let element = elements[window]
        _ = app.activate()
        AXUIElementSetAttributeValue(element, "AXMain" as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(element, kAXRaiseAction as CFString)
    }

    func isFocused(_ window: Int) -> Bool {
        guard app.isActive, let focused = attribute(accessibility, "AXFocusedWindow"),
              CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
        return CFEqual(focused, elements[window])
    }

    func select(window: Int, tab: Int, isCurrent: () -> Bool) -> Bool {
        let element = elements[tab]
        // A restored webview can ignore AXPress. Cursor handles Space on the tab control.
        let desktop = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(desktop, 0.12)
        return NativeCursorClaudeTabController.selectTab(using: .init(
            frame: { self.frame(element) },
            reveal: { AXUIElementPerformAction(element, "AXScrollToVisible" as CFString) == .success },
            hitsTab: { location in
                var hit: AXUIElement?
                return AXUIElementCopyElementAtPosition(desktop, Float(location.x), Float(location.y), &hit) == .success
                    && hit.map { self.hitsTab($0, tab: element) } == true
            }
        ), isCurrent: isCurrent) { _ in
            guard self.isFocused(window), isCurrent(),
                  AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue) == .success,
                  NativeCursorClaudeTabController.waitFor({ self.hasKeyboardFocus(element) }),
                  let down = CGEvent(keyboardEventSource: nil, virtualKey: 49, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 49, keyDown: false),
                  isCurrent(), self.hasKeyboardFocus(element) else { return false }
            down.flags = []
            up.flags = []
            down.postToPid(self.app.processIdentifier)
            up.postToPid(self.app.processIdentifier)
            return true
        }
    }

    private func hasKeyboardFocus(_ element: AXUIElement) -> Bool {
        guard let focused = attribute(accessibility, "AXFocusedUIElement"),
              CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
        return CFEqual(focused, element)
    }

    func focusComposer(window: Int, sessionId: String, tabIsSelected: () -> Bool) -> Bool {
        var input: AXUIElement?
        guard NativeCursorClaudeTabController.waitFor({
            guard isFocused(window) else { return false }
            input = messageInput(in: elements[window], sessionId: sessionId)
            return input != nil
        }), let input, tabIsSelected() else { return false }
        if !hasKeyboardFocus(input) {
            guard AXUIElementSetAttributeValue(input, "AXFocused" as CFString, kCFBooleanTrue) == .success else { return false }
        }
        return NativeCursorClaudeTabController.waitFor { isFocused(window) && hasKeyboardFocus(input) }
    }

    private func messageInput(in window: AXUIElement, sessionId: String) -> AXUIElement? {
        var pending = [(window, false)]
        var remaining = 2_000
        let deadline = ProcessInfo.processInfo.systemUptime + 0.2
        while let (element, insideSession) = pending.popLast() {
            guard remaining > 0, ProcessInfo.processInfo.systemUptime < deadline else { return nil }
            remaining -= 1
            let role = string(element, "AXRole")
            var matchesSession = insideSession
            if role == "AXWebArea",
               let url = attribute(element, "AXURL") as? URL,
               let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
               parts.scheme == "vscode-webview" {
                let items = parts.queryItems ?? []
                guard items.contains(where: {
                    $0.name == "extensionId" && $0.value?.lowercased() == "anthropic.claude-code"
                }) else { continue }
                if let session = items.first(where: { $0.name == "session" }) {
                    guard session.value == sessionId else { continue }
                    matchesSession = true
                }
            }
            if role == "AXTextArea" {
                if matchesSession, string(element, "AXDescription") == "Message input",
                   (attribute(element, "AXEnabled") as? Bool) != false { return element }
                continue
            }
            guard !["AXStaticText", "AXTextField", "AXTabGroup", "AXMenuBar", "AXOutline", "AXButton"].contains(role) else {
                continue
            }
            let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
            // The composer follows the transcript in the accessibility tree.
            pending.append(contentsOf: children.map { ($0, matchesSession) })
        }
        return nil
    }

    private func hitsTab(_ hit: AXUIElement, tab: AXUIElement) -> Bool {
        var child = hit
        for _ in 0..<6 {
            if CFEqual(child, tab) { return true }
            // The tab's close button and other controls are not tab targets.
            guard ["AXGroup", "AXStaticText", "AXImage"].contains(string(child, "AXRole")),
                  let parent = attribute(child, "AXParent"),
                  CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
            child = unsafeBitCast(parent, to: AXUIElement.self)
        }
        return false
    }

    private func frame(_ element: AXUIElement) -> CGRect? {
        guard let raw = attribute(element, "AXFrame"), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var frame = CGRect.zero
        return AXValueGetValue(unsafeBitCast(raw, to: AXValue.self), .cgRect, &frame) ? frame : nil
    }

    private func editorTabGroups(in window: AXUIElement, windowHandle: Int) -> [AXUIElement] {
        var pending: [(element: AXUIElement, depth: Int, webAreas: Int)] = [(window, 0, 0)]
        var groups: [AXUIElement] = []
        var remaining = 3_000
        let deadline = ProcessInfo.processInfo.systemUptime + 0.55
        while let (element, depth, ancestorWebAreas) = pending.popLast() {
            guard remaining > 0 else { tabReadFailures[windowHandle] = .tabScanBudget; return [] }
            guard ProcessInfo.processInfo.systemUptime < deadline else { tabReadFailures[windowHandle] = .tabScanDeadline; return [] }
            remaining -= 1
            let role = string(element, "AXRole")
            if role == "AXTabGroup" {
                groups.append(element)
                continue
            }
            let webAreas = ancestorWebAreas + (role == "AXWebArea" ? 1 : 0)
            guard depth < 48, webAreas <= 1,
                  !["AXTextArea", "AXTextField", "AXStaticText"].contains(role) else { continue }
            let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
            pending.append(contentsOf: children.reversed().map { ($0, depth + 1, webAreas) })
        }
        return groups
    }

    private func handle(_ element: AXUIElement) -> Int {
        if let index = elements.firstIndex(where: { CFEqual($0, element) }) { return index }
        elements.append(element)
        return elements.count - 1
    }

    private func string(_ element: AXUIElement, _ key: String) -> String {
        attribute(element, key) as? String ?? ""
    }

    private func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, key as CFString, &result) == .success else { return nil }
        return result
    }
}
