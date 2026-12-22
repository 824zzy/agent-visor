import AppKit
import ApplicationServices
import CryptoKit

// Opt-in macOS acceptance check. Observes a physical click and reads Cursor's
// focused element. Never dispatches a click, opens a session, or types.
guard CommandLine.arguments.count == 3, let worker = Int(CommandLine.arguments[1]) else {
    print("Usage: swift scripts/test-cursor-pill-pointer.swift <Claude worker PID> <expected Cursor tab label>")
    exit(2)
}
let title = CommandLine.arguments[2]
let home = FileManager.default.homeDirectoryForCurrentUser
let meta = try JSONSerialization.jsonObject(with: Data(contentsOf: home.appendingPathComponent(".claude/sessions/\(worker).json"))) as? [String: Any]
guard let session = meta?["sessionId"] as? String else { exit(2) }
let hash = SHA256.hash(data: Data(session.utf8)).prefix(8).map { String(format:"%02x",$0) }.joined()
let log = home.appendingPathComponent("Library/Application Support/Agent Visor/diagnostics/pill-navigation.jsonl")
func attr(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(node, key as CFString, &value) == .success ? value : nil
}
func node(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXUIElement.self)
}
func tabInWindow(_ window: AXUIElement) -> AXUIElement? {
    var pending = [(window, 0)], left = 5000
    while let (el, depth) = pending.popLast(), left > 0 {
        left -= 1
        let role = attr(el,"AXRole") as? String
        if attr(el,"AXSubrole") as? String == "AXTabButton",
           (attr(el,"AXDescription") as? String)?.hasPrefix(title + ", Editor Group ") == true { return el }
        let webDepth = depth + (role == "AXWebArea" ? 1 : 0)
        if webDepth <= 1 && !["AXTextArea","AXTextField","AXStaticText"].contains(role) {
            pending += (attr(el,"AXChildren") as? [AXUIElement] ?? []).map { ($0, webDepth) }
        }
    }
    return nil
}
func inputMatches(_ app: AXUIElement) -> Bool {
    guard var el = node(attr(app,"AXFocusedUIElement")), attr(el,"AXRole") as? String == "AXTextArea",
          attr(el,"AXDescription") as? String == "Message input" else { return false }
    for _ in 0..<64 {
        if let url = attr(el,"AXURL") as? URL, url.scheme == "vscode-webview",
           let items = URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems,
           items.contains(where: { $0.name == "extensionId" && $0.value?.lowercased() == "anthropic.claude-code" }),
           items.contains(where: { $0.name == "session" && $0.value == session }) { return true }
        guard let parent = node(attr(el,"AXParent")) else { return false }
        el = parent
    }
    return false
}
guard let cursor = NSRunningApplication.runningApplications(withBundleIdentifier:"com.todesktop.230313mzl4w4u92").first else { exit(2) }
let app = AXUIElementCreateApplication(cursor.processIdentifier)
let matchingTabs = (attr(app, "AXWindows") as? [AXUIElement] ?? []).compactMap(tabInWindow)
guard matchingTabs.count == 1, let originalTab = matchingTabs.first else {
    print("Cannot uniquely observe the requested tab before navigation"); exit(2)
}
var wasSelected = attr(originalTab, "AXSelected") as? Bool
let handle = try FileHandle(forReadingFrom:log)
try handle.seekToEnd()
var clickPoint: CGPoint?
var clickTime: Date?
var clickID: String?
var maxDistance = 0.0
let timestamp = ISO8601DateFormatter()
timestamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
let helperPIDs = Set(NSRunningApplication.runningApplications(withBundleIdentifier:"AgentVisorNativeHelper").map { Int64($0.processIdentifier) })
let mask = CGEventMask(1) << CGEventType.leftMouseDown.rawValue
guard let tap = CGEvent.tapCreate(tap:.cgSessionEventTap,place:.tailAppendEventTap,options:.listenOnly,eventsOfInterest:mask,callback:{ _,_,event,_ in
    if clickID == nil && !helperPIDs.contains(event.getIntegerValueField(.eventSourceUnixProcessID)) {
        // Capture a press on the menu bar, including external displays.
        if NSScreen.screens.contains(where: { screen in
            guard let n = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return false }
            let bounds = CGDisplayBounds(n.uint32Value)
            return bounds.contains(event.location) && event.location.y - bounds.minY < 36
        }) {
            clickPoint = event.location
            clickTime = Date(timeIntervalSinceNow: Double(event.timestamp) / 1_000_000_000 - ProcessInfo.processInfo.systemUptime)
            maxDistance = 0
        }
    }
    return Unmanaged.passUnretained(event)
},userInfo:nil) else { print("Pointer observation unavailable"); exit(2) }
CFRunLoopAddSource(CFRunLoopGetCurrent(),CFMachPortCreateRunLoopSource(nil,tap,0),.commonModes)
CGEvent.tapEnable(tap:tap,enable:true)
print("Ready for real menu-bar pill click"); fflush(stdout)
let deadline = Date().addingTimeInterval(120)
var buffer = Data()
while Date() < deadline {
    RunLoop.current.run(until:Date().addingTimeInterval(0.008))
    if let chunk = try handle.read(upToCount: 65_536) { buffer.append(chunk) }
    guard let start = clickPoint, let clickTime, let actual = CGEvent(source: nil)?.location else {
        buffer.removeAll()
        wasSelected = attr(originalTab, "AXSelected") as? Bool
        continue
    }
    maxDistance = max(maxDistance,hypot(actual.x-start.x,actual.y-start.y))
    while let newline = buffer.firstIndex(of:10) {
        let line = Data(buffer[..<newline]); buffer.removeSubrange(...newline)
        guard let e = (try? JSONSerialization.jsonObject(with:line)) as? [String:Any],
              e["origin"] as? String == "pill", e["sessionHash"] as? String == hash,
              let id = e["clickId"] as? String else { continue }
        if e["stage"] as? String == "received", clickID == nil,
           let observedAt = e["observedAt"] as? String,
           let received = timestamp.date(from: observedAt),
           (-0.002...2).contains(received.timeIntervalSince(clickTime)) {
            clickID = id
        }
        guard clickID == id else { continue }
        if ["failed", "completed"].contains(e["stage"] as? String ?? "") {
            let reached = e["stage"] as? String == "completed"
            let selectedTab = node(attr(app,"AXFocusedWindow")).flatMap(tabInWindow)
            let tab = selectedTab.map { attr($0, "AXSelected") as? Bool == true } ?? false
            let input = inputMatches(app)
            print("Pill completed \(reached); previously selected \(String(describing: wasSelected)); displacement \(Int(maxDistance)) points; selected tab \(tab); exact session message input focused \(input); Cursor active \(cursor.isActive)")
            exit(reached && wasSelected == false && tab && input && cursor.isActive && maxDistance <= 1 ? 0 : 1)
        }
    }
}
print("No matching observation"); exit(2)
