// Observe the real helper from outside both test windows. Never emit titles or session IDs.
import AppKit
import ApplicationServices

let args = CommandLine.arguments
let pid = Int32(args[1])!
let doctor = args[2] == "doctor"
let helper = AXUIElementCreateApplication(pid)
let workspace = NSWorkspace.shared
let previous = workspace.frontmostApplication
var pointer: CGPoint?
let start = ProcessInfo.processInfo.systemUptime
func elapsed() -> Double { ProcessInfo.processInfo.systemUptime - start }
func pause(_ seconds: Double) { RunLoop.current.run(until: Date(timeIntervalSinceNow: seconds)) }
func until(_ seconds: Double, _ test: () -> Bool) -> Bool {
    let end = elapsed() + seconds
    repeat {
        pause(0.05)
        if test() { return true }
    } while elapsed() < end
    return false
}
func attr(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    AXUIElementSetMessagingTimeout(element, 0.12)
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

func frame(_ element: AXUIElement) -> CGRect? {
    guard let p = attr(element, kAXPositionAttribute), let s = attr(element, kAXSizeAttribute),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &point),
          AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: point, size: size)
}

func element(_ e: AXUIElement, _ key: String) -> AXUIElement? {
    guard let v = attr(e, key), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}
func children(_ e: AXUIElement) -> [AXUIElement] { attr(e, "AXChildren") as? [AXUIElement] ?? [] }
func text(_ e: AXUIElement, _ key: String) -> String { attr(e, key) as? String ?? "" }
func descendants(_ root: AXUIElement) -> [AXUIElement] {
    var stack = children(root), result = [AXUIElement]()
    while let e = stack.popLast(), result.count < 2000 {
        result.append(e)
        stack += children(e)
    }
    return result
}

let screens = NSScreen.screens.map { $0.deviceDescription[.init("NSScreenNumber")] as! UInt32 }
let target = UInt32(args[3])!
let bounds = CGDisplayBounds(target)
let bar = max(30, NSScreen.screens.first { $0.deviceDescription[.init("NSScreenNumber")] as? UInt32 == target }?.safeAreaInsets.top ?? 0)
let strip = CGRect(x: bounds.minX, y: bounds.minY, width: bounds.width, height: bar)
func inBar(_ rect: CGRect) -> Bool { strip.contains(CGPoint(x: rect.midX, y: rect.midY)) }
func x(_ position: CGFloat) -> Int { Int((position - bounds.minX).rounded()) }
func panels() -> [CGRect]? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                kCGNullWindowID) as? [[String: Any]] else { return nil }
    return list.compactMap { w -> CGRect? in
        guard w["kCGWindowOwnerPID"] as? Int32 == pid, (w["kCGWindowAlpha"] as? Double ?? 0) > 0.01,
              let b = w["kCGWindowBounds"] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b),
              (20...30).contains(r.height) else { return nil }
        return r
    }.sorted { $0.minX < $1.minX }
}
func controls(_ boxes: [CGRect]) -> [AXUIElement] {
    descendants(helper).filter { e in
        guard !text(e,"AXIdentifier").isEmpty, let f = frame(e) else { return false }
        return boxes.contains {
            abs($0.midX-f.midX) <= 1 && abs($0.midY-f.midY) <= 1 &&
            abs($0.width-f.width) <= 3 && abs($0.height-f.height) <= 3
        }
    }
}
var scanned = Set<pid_t>(), owners = Set<pid_t>()
// Track the previously leftmost real tray item during motion. Never count a
// cached coordinate as a live icon on a dimmed display.
var leadingIcon: AXUIElement?
var previousEdge: CGFloat?
func tray() -> [CGRect] {
    var left: (AXUIElement, CGFloat)?
    let frames = workspace.runningApplications.flatMap { a -> [CGRect] in
        let id = a.processIdentifier
        guard id != getpid(), scanned.insert(id).inserted || owners.contains(id),
              let extras = element(AXUIElementCreateApplication(a.processIdentifier), "AXExtrasMenuBar") else { return [] }
        owners.insert(id)
        return children(extras).compactMap { icon in
            guard let f = frame(icon), inBar(f), f.width > 0, f.width < strip.width/2 else { return nil }
            if f.minX < (left?.1 ?? .infinity) { left = (icon, f.minX) }
            return f
        }
    }
    if let left { leadingIcon = left.0; previousEdge = left.1 }
    return frames
}
func geometry(_ boxes: [CGRect]) -> [String: Any] {
    var result: [String: Any] = ["ms": Int(elapsed()*1000), "count": boxes.count,
        "outside": boxes.filter { !strip.contains($0) }.count,
        "overlap": zip(boxes, boxes.dropFirst()).contains { $0.maxX > $1.minX }]
    if let first = boxes.first, let last = boxes.last {
        result["left"] = x(first.minX)
        result["right"] = x(last.maxX)
    }
    return result
}

final class Fixture {
    let process = Process(), pipe = Pipe()
    let display: UInt32
    var ax: AXUIElement { AXUIElementCreateApplication(process.processIdentifier) }
    init(_ screen: UInt32, _ binary: String) throws {
        display = screen
        process.executableURL = URL(fileURLWithPath: binary)
        process.arguments = [String(screen)]
        process.standardInput = pipe
        try process.run()
    }
    func send(_ command: String) {
        if process.isRunning { try? pipe.fileHandleForWriting.write(contentsOf: Data((command + "\n").utf8)) }
    }
    func focused(_ full: Bool = false) -> Bool {
        guard workspace.frontmostApplication?.processIdentifier == process.processIdentifier,
              let window = element(ax, "AXFocusedWindow"), let rect = frame(window),
              attr(window, "AXFullScreen") as? Bool == full else { return false }
        let screen = CGDisplayBounds(display)
        // macOS may reserve the menu bar even in a native fullscreen Space.
        // Require full width and bottom alignment. Allow only the top menu strip.
        let covers = abs(rect.width - screen.width) <= 2 && abs(rect.maxY - screen.maxY) <= 2 &&
            abs(rect.minY - screen.minY) <= 40
        return screen.contains(CGPoint(x: rect.midX, y: rect.midY)) && covers == full
    }
}
var fixtures = [Fixture]()
var report: [String: Any] = ["displays": screens.count, "width": Int(bounds.width),
                            "macOS": ProcessInfo.processInfo.operatingSystemVersionString]
var stages = [[String: Any]]()
var moves = [[String: Any]]()
var lastPoint: CGPoint?
func idle() -> Bool {
    guard let p = CGEvent(source: nil)?.location else { return false }
    if let lastPoint, abs(p.x-lastPoint.x) > 2 || abs(p.y-lastPoint.y) > 2 { return false }
    return NSEvent.pressedMouseButtons == 0 &&
        NSEvent.modifierFlags.intersection([.shift,.control,.option,.command]).isEmpty
}
func move(_ point: CGPoint) {
    guard idle() else { return }
    if pointer == nil { pointer = CGEvent(source: nil)?.location }
    CGWarpMouseCursorPosition(point)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    lastPoint = point
    pause(0.12)
}
func record(_ name: String, _ fixture: Fixture? = nil) -> Bool {
    guard let boxes = panels() else { return false }
    var d = geometry(boxes)
    d["name"] = name
    d["frames"] = boxes.map { [x($0.minX), Int($0.width)] }
    if !boxes.isEmpty {
        let buttons = controls(boxes)
        d["controls"] = buttons.count
        d["sessions"] = buttons.filter { text($0,"AXHelp") == "Open session in source app" }.count
        let icons = tray()
        d["icons"] = icons.count
        if let edge = icons.map(\.minX).min() { d["trayStart"] = x(edge) }
        if let fixture, let menu = element(fixture.ax, "AXMenuBar") {
            let menus = children(menu).compactMap(frame).filter(inBar)
            if menus.count >= 3, let edge = menus.map(\.maxX).max() { d["menuEnd"] = x(edge) }
        }
    }
    stages.append(d)
    return true
}
func overflow() -> [String: Any] {
    guard let before = panels(), let button = controls(before).first(where: { text($0,"AXIdentifier") == "overflow" }),
          children(button).isEmpty else { return [:] }
    let title = text(button, "AXTitle")
    let n = Int(title.dropFirst()) ?? -1
    var d: [String: Any] = ["count": n, "label": title == "+\(n)" && text(button,"AXDescription") == "More sessions, \(n) sessions"]
    AXUIElementPerformAction(button, "AXPress" as CFString)
    pause(0.6)
    let items = descendants(button)
    d["search"] = items.contains { text($0,"AXRole") == "AXTextField" }
    let rows = items.filter { text($0,"AXRole") == "AXButton" }
    d["buttons"] = rows.count
    // Session labels have a title, lifecycle and source. Ignore footer actions and chrome.
    let lifecycle = Set(["Working","Ready","Needs you","Saved","Closed","Status unavailable"])
    d["rows"] = rows.filter {
        let parts = text($0,"AXDescription").components(separatedBy: ", ")
        return parts.dropFirst().dropLast().contains(where: lifecycle.contains)
    }.count
    d["frozen"] = panels() == before
    if !children(button).isEmpty && text(button,"AXIdentifier") == "overflow" {
        AXUIElementPerformAction(button, "AXPress" as CFString)
    }
    pause(0.5)
    d["closed"] = children(button).isEmpty
    return d
}

func foregroundIsOurs() -> Bool {
    fixtures.contains { $0.process.processIdentifier == workspace.frontmostApplication?.processIdentifier }
}
func motionSample() -> [String: Any]? {
    guard let boxes = panels() else { return nil }
    var sample = geometry(boxes)
    // Keep the exact panel positions for diagnosing a transient intersection.
    if sample["overlap"] as? Bool == true {
        sample["frames"] = boxes.map { [x($0.minX), Int($0.width)] }
    }
    if let previousEdge, let last = boxes.last, last.maxX > previousEdge {
        sample["pastPreviousEdge"] = true
        if let icon = leadingIcon, let f = frame(icon), inBar(f), f.width > 0,
           let after = panels()?.last {
            // Bracket the live AX read with two panel observations.
            sample["liveGap"] = x(f.minX) - x(min(last.maxX, after.maxX))
        }
    }
    return sample
}

func switchTo(_ fixture: Fixture) -> Bool {
    guard foregroundIsOurs(), idle() else { return false }
    let start = elapsed()
    fixture.send("focus")
    var samples = [[String: Any]]()
    var uninterrupted = true
    repeat {
        guard let sample = motionSample() else { return false }
        samples.append(sample)
        if !foregroundIsOurs() { uninterrupted = false }
        pause(0.065)
    } while elapsed()-start < 1.9
    let focused = fixture.focused() && uninterrupted
    moves.append(["local": fixture.display == target, "confirmed": focused, "samples": samples])
    return focused && idle() && record("switch", fixture)
}
// Keep sampling the pinned display while the other display changes Spaces.
// Checking only the final frames misses a lane closing and reopening mid-animation.
func toggleFullscreen(_ fixture: Fixture, entering: Bool) -> Bool {
    let local = fixture.display == target
    let settle = entering ? 1.45 : (local ? 1.6 : 3.0)
    let deadline = elapsed() + 5
    var confirmedAt: Double?
    var samples = [[String: Any]]()
    fixture.send("fullscreen")
    repeat {
        if !local {
            guard let sample = motionSample() else { return false }
            samples.append(sample)
        }
        pause(0.065)
        if confirmedAt == nil && fixture.focused(entering) { confirmedAt = elapsed() }
    } while elapsed() < (confirmedAt.map { $0 + settle } ?? deadline)
    guard confirmedAt != nil, fixture.focused(entering), idle() else { return false }
    if !local { report[entering ? "remoteEntrySamples" : "remoteExitSamples"] = samples }
    return true
}

func fullscreen(_ fixture: Fixture, _ center: CGPoint) -> Bool {
    guard fixture.focused(), idle() else { return false }
    guard toggleFullscreen(fixture, entering: true) else {
        if let w = element(fixture.ax,"AXFocusedWindow"), let f = frame(w) {
            report["fullAX"] = attr(w,"AXFullScreen") as? Bool ?? false
            report["fullSize"] = [f.width, f.height]
        }
        return false
    }
    let local = fixture.display == target
    if let w = element(fixture.ax,"AXFocusedWindow"), let f = frame(w) {
        report[local ? "localFullSize" : "remoteFullSize"] = [f.width, f.height]
    }
    guard idle(), fixture.focused(true), record(local ? "rest" : "remoteFull", fixture) else { return false }
    if local {
        move(CGPoint(x: bounds.midX, y: bounds.minY + 1))
        pause(1.3)
        guard idle(), fixture.focused(true), record("edge", fixture) else { return false }
        move(center)
        pause(1.6)
        guard idle(), fixture.focused(true), record("away", fixture) else { return false }
    }
    return toggleFullscreen(fixture, entering: false) && record(local ? "exit" : "remoteExit", fixture)
}
func drive() throws -> String? {
    guard AXIsProcessTrusted(), screens.contains(target), CGDisplayIsInMirrorSet(target) == 0,
          NSRunningApplication(processIdentifier: pid)?.executableURL?.lastPathComponent == "AgentVisorNativeHelper",
          let initial = panels(), !initial.isEmpty, !controls(initial).isEmpty,
          controls(initial).allSatisfy({ children($0).isEmpty }), idle() else {
        return "Check display, Accessibility, visible pills and closed popovers. Leave input idle"
    }
    guard record("initial") else { return "No window list" }
    if doctor { return nil }
    let local = try Fixture(target, args[4])
    fixtures.append(local)
    if let other = screens.first(where: { $0 != target && CGDisplayIsInMirrorSet($0) == 0 }) {
        fixtures.append(try Fixture(other, args[5]))
    }
    pause(0.65)
    local.send("focus")
    guard until(4, { local.focused() }), idle() else { return "Cannot confirm local test window" }
    let center = CGPoint(x: bounds.midX, y: bounds.midY)
    guard let cursor = CGEvent(source: nil)?.location, !strip.contains(cursor) else { return "Move pointer outside menu" }
    pause(1.5)
    guard local.focused(), idle(), record("short", local) else { return idle() ? "Lost focus on short menu" : "Input changed on short menu" }
    guard fullscreen(local, center) else { return "Selected display fullscreen interrupted" }
    if let original = pointer, idle() {
        move(original)
        guard idle() else { return "Pointer changed during fullscreen" }
        pointer = nil
        lastPoint = nil
    }
    guard local.focused(), idle() else { return "Lost foreground after fullscreen" }
    report["overflow"] = overflow()
    for menu in ["wide", "short"] {
        guard local.focused(), idle() else { return "Focus or input changed after overflow" }
        local.send(menu)
        pause(1.8)
        guard local.focused(), idle(), record(menu == "wide" ? "wide" : "restore", local) else { return "Menu change unavailable" }
    }
    if fixtures.count == 2 {
        let remote = fixtures[1]
        for _ in 0..<3 {
            guard switchTo(remote), switchTo(local) else { return "Could not confirm alternating monitor focus" }
        }
        scanned.removeAll()
        guard switchTo(remote), fullscreen(remote, center), switchTo(local) else { return "Remote fullscreen interrupted" }
    }
    return nil
}
func run() {
    do { if let reason = try drive() { report["blocked"] = reason } }
    catch { report["blocked"] = "Could not launch test window" }
    if !fixtures.isEmpty {
        if let pointer, idle() && lastPoint != pointer { move(pointer) }
        if foregroundIsOurs() {
            if let active = fixtures.first(where: { $0.focused(true) }) {
                active.send("fullscreen")
                _ = until(4) { active.focused() }
                pause(0.7)
            }
            if foregroundIsOurs() {
                previous?.activate(options: [])
                _ = until(1) { previous?.isActive == true }
            }
        }
        for f in fixtures { try? f.pipe.fileHandleForWriting.close() }
        _ = until(2, { fixtures.allSatisfy { !$0.process.isRunning } })
        for f in fixtures where f.process.isRunning { f.process.terminate() }
        pause(0.4)
        report["cleanup"] = ["windows": fixtures.allSatisfy { !$0.process.isRunning },
                             "focus": previous?.processIdentifier == workspace.frontmostApplication?.processIdentifier,
                             "pointer": idle() && lastPoint == pointer]
    }
    report["stages"] = stages
    report["moves"] = moves
    FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: report))
}
run()
