#!/usr/bin/swift
// Read identifiers over stdin. Output contains only array indices and fixed evidence labels.
import AppKit
import ApplicationServices

struct Candidate: Decodable {
    let id, title: String
    let local, parent: String?
    let eligible: Bool
}
struct Request: Decodable {
    let key: String
    let pid, helper, electron: Int32
    let rows: [Candidate]
}
let input = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
let rows = input.rows
let owner = AXUIElementCreateApplication(input.pid)
let helper = AXUIElementCreateApplication(input.helper)
let switcher = AXUIElementCreateApplication(input.electron)
let original = NSWorkspace.shared.frontmostApplication
let startPoint = CGEvent(source: nil)?.location

func front() -> Int32 {
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.015))
    return NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
}
func attr(_ e: AXUIElement, _ k: String) -> CFTypeRef? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(e, k as CFString, &value)
    return value
}
func text(_ e: AXUIElement, _ k: String) -> String { attr(e, k) as? String ?? "" }
func children(_ e: AXUIElement, _ k: String = "AXChildren") -> [AXUIElement] {
    attr(e, k) as? [AXUIElement] ?? []
}
func press(_ e: AXUIElement) -> Bool {
    // A press can dismiss its own popover before Accessibility acknowledges it.
    // Never retry a dispatch on that basis. Require a correlated navigation trace.
    let result = AXUIElementPerformAction(e, "AXPress" as CFString)
    return result == .success || result == .cannotComplete || result == .invalidUIElement
}
func wait(_ seconds: Double, _ test: () -> Bool) -> Bool {
    let end = ProcessInfo.processInfo.systemUptime + seconds
    repeat {
        if test() { return true }
        usleep(120000)
    } while ProcessInfo.processInfo.systemUptime < end
    return false
}
func tree(_ root: AXUIElement, depth: Int = 24, stopAtWebArea: Bool = false) -> [AXUIElement] {
    var queue = [(root, 0)], result: [AXUIElement] = []
    while let (e, d) = queue.popLast(), result.count < 2200 {
        result.append(e)
        if d < depth && !(stopAtWebArea && text(e,"AXRole") == "AXWebArea") {
            queue += children(e).reversed().map { ($0, d + 1) }
        }
    }
    return result
}
func enableWeb(_ app: AXUIElement) {
    // Ask Electron to materialize its accessibility tree for this client.
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
}

// Use the active document, never a sidebar link or the dispatcher's success reply.
struct Page: Equatable {
    let kind: String
    var index: Int? = nil
    var url: URL? = nil
}
func page() -> Page? {
    let windows = children(owner, "AXWindows")
    guard windows.count == 1 else { return nil }
    let areas = tree(windows[0], depth: 15, stopAtWebArea: true).filter { text($0,"AXRole") == "AXWebArea" }
    var pages = [Page]()
    for e in areas {
        guard let url = attr(e,"AXURL") as? URL else { continue }
        switch input.key {
        case "codex":
            let title = text(e,"AXTitle")
            let hits = rows.indices.filter { rows[$0].title == title }
            if hits.count == 1 { pages.append(Page(kind:"uniqueWebAreaTitle", index:hits[0])) }
            // An attached thread shares its main tab. Only use this group to
            // return to the original tab, never as positive destination proof.
            else if let main = hits.first(where: {rows[$0].parent == nil}),
                    hits.allSatisfy({ $0 == main || rows[$0].parent == rows[main].id }) {
                pages.append(Page(kind:"sharedTab", index:main))
            }
        case "antigravity":
            guard url.scheme == "http", ["localhost","127.0.0.1"].contains(url.host),
                  url.pathComponents.count == 3, url.pathComponents[1] == "c" else { continue }
            if let i = rows.firstIndex(where: { $0.id == url.lastPathComponent }) {
                pages.append(Page(kind:"conversationURL", index:i))
            }
        case "claude":
            guard url.host == "claude.ai" else { continue }
            if let i = rows.firstIndex(where: { $0.local == url.lastPathComponent }),
               ["/epitaxy","/code"].contains(url.deletingLastPathComponent().path) {
                pages.append(Page(kind:"localSessionURL", index:i))
            } else if url.path == "/new" { pages.append(Page(kind:"newChat")) }
            else if url.path.hasPrefix("/chat/") { pages.append(Page(kind:"regularChat", url:url)) }
        default: break
        }
    }
    return pages.count == 1 ? pages[0] : nil
}
func observe(_ index: Int) -> [String:Any] {
    enableWeb(owner)
    var result: [String:Any] = ["index":index, "frontmost":false, "readback":"unavailable"]
    var last: Page?, stable = 0
    _ = wait(5) {
        guard front() == input.pid, let current = page() else {
            stable = 0
            result["frontmost"] = front() == input.pid
            result["readback"] = "unavailable"
            return false
        }
        stable = last == current ? stable + 1 : 1
        last = current
        result["frontmost"] = true
        result["readback"] = stable < 3 ? "unavailable" :
            (current.index == nil || current.index == index ? current.kind : "otherConversation")
        return stable >= 3 && current.index == index
    }
    return result
}

func idleKeys() -> Bool {
    CGEventSource.flagsState(.combinedSessionState)
        .intersection([.maskShift,.maskControl,.maskCommand,.maskAlternate]).isEmpty
}
func key(_ code: CGKeyCode) -> Bool {
    guard front() == input.electron, idleKeys() else { return false }
    for down in [true,false] {
        guard let event = CGEvent(keyboardEventSource:nil, virtualKey:code, keyDown:down) else { return false }
        event.flags = []
        event.postToPid(input.electron)
        usleep(20000)
    }
    usleep(90000)
    return true
}
func showSwitcher() -> Bool {
    guard idleKeys(), front() != input.electron else { return false }
    for _ in 0..<2 {
        for down in [true,false] {
            guard let e = CGEvent(keyboardEventSource:nil,virtualKey:56,keyDown:down) else { return false }
            e.type = .flagsChanged
            e.flags = down ? [.maskShift] : []
            e.post(tap:.cghidEventTap)
            usleep(65000)
        }
    }
    guard wait(2, { front() == input.electron }) else { return false }
    enableWeb(switcher)
    return wait(5) {
        if switcherRows() != nil { return true }
        enableWeb(switcher)
        return false
    }
}
func switcherRows() -> [(String,Bool)]? {
    let windows = children(switcher,"AXWindows")
    guard windows.count == 1, front() == input.electron else { return nil }
    let elements = tree(windows[0])
    guard elements.contains(where: { text($0,"AXRole") == "AXComboBox" &&
        (text($0,"AXDescription") + text($0,"AXPlaceholderValue")).contains("Search sessions") }) else { return nil }
    let items = elements.compactMap { e -> (String,Bool)? in
        let id = text(e,"AXDOMIdentifier")
        guard id.hasPrefix("session-row-") else { return nil }
        return (String(id.dropFirst("session-row-".count)), attr(e,"AXSelected") as? Bool == true)
    }
    return items.filter { $0.1 }.count == 1 ? items : nil
}
func choose(_ options: [Int]) -> Int? {
    guard showSwitcher() else { return nil }
    var submitted = false
    defer { if !submitted && switcherRows() != nil { _ = key(53) } }
    guard let initial = switcherRows(),
          let index = options.first(where: { i in initial.contains { $0.0 == rows[i].id } }) ?? options.first else { return nil }
    let target = rows[index].id
    // Move by ID in the current results. Typing a title would persist a
    // search across future openings and could hide the next provider.
    guard wait(2, { switcherRows()?.contains(where:{ $0.0 == target }) == true }) else { return nil }
    for _ in 0..<65 {
        guard let list = switcherRows(), let current = list.firstIndex(where: { $0.1 }),
              let destination = list.firstIndex(where: { $0.0 == target }) else { return nil }
        if current == destination {
            guard list.filter({ $0.0 == target }).count == 1, key(36) else { return nil }
            submitted = true
            return index
        }
        guard key(current < destination ? 125 : 126) else { return nil }
    }
    return nil
}

// Click only after hit testing the live control and re-reading its ID.
func clickPill(_ button: AXUIElement, id: String) -> Bool {
    guard idleKeys(), let p = attr(button,"AXPosition"), let s = attr(button,"AXSize"),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return false }
    var point = CGPoint.zero, size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue,.cgSize,&size),
          (18...34).contains(size.height) else { return false }
    point.x += size.width/2
    point.y += size.height/2
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
          let hit, CFEqual(hit,button), text(button,"AXIdentifier") == id else { return false }
    for type in [CGEventType.leftMouseDown,.leftMouseUp] {
        CGEvent(mouseEventSource:nil,mouseType:type,mouseCursorPosition:point,mouseButton:.left)?.post(tap:.cghidEventTap)
        usleep(30000)
    }
    if let startPoint { CGWarpMouseCursorPosition(startPoint) }
    return true
}
func menu(_ options:[Int]) -> (String,Int)? {
    let buttons = children(helper)
    for i in options {
        if let button = buttons.first(where: { text($0,"AXIdentifier") == rows[i].id }) {
            if clickPill(button,id:rows[i].id) { return ("pill",i) }
            if text(button,"AXIdentifier") == rows[i].id && press(button) { return ("pillAXPress",i) }
            return nil
        }
    }
    guard let more = buttons.first(where:{ text($0,"AXIdentifier") == "overflow" }),
          children(more).isEmpty, press(more) else { return nil }
    var selected = false
    defer { if !selected && !children(more).isEmpty { _ = press(more) } }
    guard wait(2, { tree(more).contains { text($0,"AXRole") == "AXTextField" } }) else { return nil }
    let source = ["codex":"Codex","claude":"Claude Code","antigravity":"Antigravity"][input.key]!
    func match(_ i:Int) -> AXUIElement? {
        let hits = tree(more).filter { e in
            guard text(e,"AXRole") == "AXButton" else { return false }
            let label = text(e,"AXDescription")
            return label.hasPrefix(rows[i].title + ", ") && label.components(separatedBy:", ").contains(source)
        }
        return hits.count == 1 ? hits[0] : nil
    }
    for i in options {
        if let row = match(i) { _ = press(row); selected = true; return ("overflow",i) }
    }
    if let i = options.first,
       let field = tree(more).first(where:{ text($0,"AXRole") == "AXTextField" }),
       AXUIElementSetAttributeValue(field,"AXValue" as CFString,rows[i].title as CFString) == .success {
        usleep(450000)
        if let row = match(i) { _ = press(row); selected = true; return ("overflowSearch",i) }
    }
    return nil
}
func reset(_ before:Page) -> Bool {
    if page() == before { return true }
    if let index = before.index {
        if input.key == "antigravity", let window = children(owner,"AXWindows").first {
            // Recovery only. Never use this link as evidence of a successful action.
            let links = tree(window,depth:34).filter { element in
                guard text(element,"AXRole") == "AXLink", let url = attr(element,"AXURL") as? URL else { return false }
                return url.scheme == "http" && ["localhost","127.0.0.1"].contains(url.host) &&
                    url.path == "/c/" + rows[index].id
            }
            guard links.count == 1, press(links[0]) else { return false }
        } else if let button = children(helper).first(where:{ text($0,"AXIdentifier") == rows[index].id }) {
            _ = press(button)
        } else if choose([index]) != index { return false }
        return wait(4) { front() == input.pid && page() == before }
    }
    if before.kind == "regularChat", front() == input.pid, page()?.kind == "newChat" {
        let back = tree(owner).filter { text($0,"AXRole") == "AXButton" && text($0,"AXTitle") == "Back" }
        if back.count == 1 && press(back[0]) { return wait(3) { page() == before } }
    }
    return false
}
func drive() -> [String:Any] {
    for app in [owner,helper,switcher] { AXUIElementSetMessagingTimeout(app,0.6) }
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess(), idleKeys(), front() != input.electron,
          !tree(helper).contains(where:{ text($0,"AXRole") == "AXPopover" }) else {
        return ["blocked":"Close popovers and the switcher, release modifiers and check Accessibility"]
    }
    enableWeb(owner)
    guard wait(3, { page() != nil }), let before = page() else {
        return ["blocked":"Need a single readable provider window with an unambiguous starting page"]
    }
    let options = rows.indices.filter { rows[$0].eligible && $0 != before.index }
    guard !options.isEmpty else { return ["blocked":"No other eligible recent conversation"] }
    var output: [String:Any] = ["startingPage":before.kind]
    if let (route,i) = menu(options) {
        output[route] = observe(i)
    }
    usleep(650000)
    if let current = page(), [input.pid, original?.processIdentifier].contains(front()) {
        var candidates = options.filter { $0 != current.index }
        if let index = before.index, index != current.index, before.kind != "sharedTab" { candidates.insert(index, at:0) }
        if let i = choose(candidates) { output["switcher"] = observe(i) }
    }
    if front() == input.electron, original?.processIdentifier != input.electron,
       let w = children(switcher,"AXWindows").first, tree(w).contains(where:{text($0,"AXRole") == "AXComboBox"}) {
        _ = key(53)
        if front() == input.electron && switcherRows() != nil { _ = key(53) }
    }
    if [input.pid, original?.processIdentifier].contains(front()) {
        output["selectionRestored"] = reset(before)
        if let original, front() == input.pid { _ = original.activate(options:[]) }
    }
    output["focusRestored"] = wait(2) { front() == original?.processIdentifier }
    return output
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:drive()))
