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
        let raise: (Int) -> Void
        let isFocused: (Int) -> Bool
        let select: (Int, Int) -> Void
        let wait: (() -> Bool) -> Bool
        let focusComposer: (Int, () -> Bool) -> Void
    }

    static func focus(_ target: NativeHelperCursorClaudeTabTarget, environment: Environment? = nil) -> Bool {
        guard target.isValid, let environment = environment ?? liveEnvironment(target),
              environment.workerMatches() else { return false }
        let workspaceName = URL(fileURLWithPath: target.workspace).lastPathComponent
        func owningWindow() -> Window? {
            // A document path disambiguates windows with the same workspace
            // name. Keep windows with missing paths in the ambiguity check.
            let compatible = environment.windows().filter { window in
                guard window.title == workspaceName || window.title.hasSuffix(" — " + workspaceName) else { return false }
                guard let document = window.document else { return true }
                return document == target.workspace || document.hasPrefix(target.workspace + "/")
            }
            guard compatible.count == 1, let window = compatible.first else { return nil }
            if window.document != nil { return window }
            guard let expected = target.windowFrame, let live = window.frame,
                  abs(live.minX - expected.x) <= 2, abs(live.minY - expected.y) <= 2,
                  abs(live.width - expected.width) <= 2, abs(live.height - expected.height) <= 2 else { return nil }
            return window
        }
        guard let window = owningWindow(),
              let tab = matchingTab(target, tabs: environment.tabs(window.handle, target.group)) else { return false }
        environment.raise(window.handle)
        guard environment.wait({ environment.isFocused(window.handle) }),
              owningWindow()?.handle == window.handle, environment.workerMatches(),
              let current = matchingTab(target, tabs: environment.tabs(window.handle, target.group)),
              current.handle == tab.handle else { return false }
        if !current.selected { environment.select(window.handle, tab.handle) }
        func tabIsSelected() -> Bool {
            guard environment.isFocused(window.handle),
                  let current = matchingTab(target, tabs: environment.tabs(window.handle, target.group)) else { return false }
            return current.handle == tab.handle && current.selected
        }
        guard environment.wait(tabIsSelected), environment.workerMatches() else { return false }
        // A selected tab can still leave keyboard focus in another editor group.
        environment.focusComposer(window.handle) { tabIsSelected() && environment.workerMatches() }
        return tabIsSelected()
    }

    private static func matchingTab(_ target: NativeHelperCursorClaudeTabTarget, tabs: [Tab]) -> Tab? {
        guard tabs.count == target.count, tabs[target.index].title == target.title,
              tabs.filter({ $0.title == target.title }).count == 1 else { return nil }
        return tabs[target.index]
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
            raise: live.raise,
            isFocused: live.isFocused,
            select: live.select,
            wait: waitFor,
            focusComposer: { window, tabIsSelected in
                live.focusComposer(window: window, sessionId: target.sessionId, tabIsSelected: tabIsSelected)
            }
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
        let groups = boundTabs[window] ?? editorTabGroups(in: elements[window])
        boundTabs[window] = groups
        let suffix = ", Editor Group \(group)"
        var sameNameCount = 0
        let matching = groups.compactMap { group -> [NativeCursorClaudeTabController.Tab]? in
            let children = attribute(group, "AXChildren") as? [AXUIElement] ?? []
            guard (1...128).contains(children.count) else { return nil }
            var tabs: [NativeCursorClaudeTabController.Tab] = []
            var matchesGroup = true
            for child in children {
                guard string(child, "AXSubrole") == "AXTabButton" else { return nil }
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
        return sameNameCount == 1 && matching.count == 1 ? matching[0] : []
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

    func select(window: Int, tab: Int) {
        guard isFocused(window) else { return }
        let element = elements[tab]
        // Cursor's Chromium tabs ignore AXPress and PID-directed mouse clicks.
        // Use normal window-server routing, with a system-wide hit test so a
        // covered tab never turns into a click in another app or control.
        guard let position = point(element, "AXPosition", type: .cgPoint),
              let size = point(element, "AXSize", type: .cgSize),
              size.x > 8, size.y > 8 else { return }
        let click = CGPoint(x: position.x + min(24, size.x / 2), y: position.y + size.y / 2)
        let desktop = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(desktop, 0.12)
        var hit: AXUIElement?
        let source = CGEventSource(stateID: .hidSystemState)
        guard AXUIElementCopyElementAtPosition(desktop, Float(click.x), Float(click.y), &hit) == .success,
              let hit, hitsTab(hit, tab: element), isFocused(window),
              let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: click, mouseButton: .left),
              let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: click, mouseButton: .left)
        else { return }
        for event in [down, up] {
            event.setIntegerValueField(.mouseEventClickState, value: 1)
            event.flags = []
            event.post(tap: .cghidEventTap)
        }
    }

    func focusComposer(window: Int, sessionId: String, tabIsSelected: () -> Bool) {
        var input: AXUIElement?
        guard NativeCursorClaudeTabController.waitFor({
            guard isFocused(window) else { return false }
            input = messageInput(in: elements[window], sessionId: sessionId)
            return input != nil
        }), let input, tabIsSelected() else { return }
        if (attribute(input, "AXFocused") as? Bool) != true {
            AXUIElementSetAttributeValue(input, "AXFocused" as CFString, kCFBooleanTrue)
        }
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

    private func point(_ element: AXUIElement, _ key: String, type: AXValueType) -> CGPoint? {
        guard let raw = attribute(element, key), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        let value = unsafeBitCast(raw, to: AXValue.self)
        if type == .cgSize {
            var size = CGSize.zero
            guard AXValueGetValue(value, type, &size) else { return nil }
            return CGPoint(x: size.width, y: size.height)
        }
        var point = CGPoint.zero
        return AXValueGetValue(value, type, &point) ? point : nil
    }

    private func editorTabGroups(in window: AXUIElement) -> [AXUIElement] {
        var pending: [(element: AXUIElement, depth: Int, webAreas: Int)] = [(window, 0, 0)]
        var groups: [AXUIElement] = []
        var remaining = 3_000
        let deadline = ProcessInfo.processInfo.systemUptime + 0.55
        while let (element, depth, ancestorWebAreas) = pending.popLast() {
            guard remaining > 0, ProcessInfo.processInfo.systemUptime < deadline else { return [] }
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
