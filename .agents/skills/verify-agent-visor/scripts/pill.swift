#!/usr/bin/swift
// Return only usage fields, aggregate provider evidence and session comparison flags.
import AppKit
import ApplicationServices

func emit(_ object: [String: Any]) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: object)
    FileHandle.standardOutput.write(data)
    exit(0)
}

let checkingStatus = CommandLine.arguments.count == 3 && CommandLine.arguments.last == "--status"
let checkingSessions = checkingStatus || (CommandLine.arguments.count == 3 && CommandLine.arguments.last == "--sessions")
guard CommandLine.arguments.count == 2 || checkingSessions, let pid = Int32(CommandLine.arguments[1]),
      let app = NSRunningApplication(processIdentifier: pid),
      app.executableURL?.lastPathComponent == "AgentVisorNativeHelper" else {
    emit(["blocked": "Expected a running AgentVisorNativeHelper PID"])
}
guard AXIsProcessTrusted() else { emit(["blocked": "Accessibility is unavailable to the verifier"]) }

func attr(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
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

struct Session: Decodable {
    let id: String
    let title: String?
    let project: String?
}
struct Provider: Decodable {
    let pid: Int32
    let source: String
    let rows: [Session]
}

// Corroboration only. Background Electron windows may expose only their chrome.
// Do not toggle renderer accessibility, scroll, read text fields or activate a window.
func observe(_ provider: Provider) -> [String: Any] {
    let root = AXUIElementCreateApplication(provider.pid)
    AXUIElementSetMessagingTimeout(root, 0.3)
    let windows = attr(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
    var queue = Array(windows.reversed())
    let expected = Set(provider.rows.compactMap { $0.title })
    var matches = Set<String>()
    var visited = 0
    let cutoff = ProcessInfo.processInfo.systemUptime + 2
    while !queue.isEmpty && visited < 6000 && ProcessInfo.processInfo.systemUptime < cutoff {
        let element = queue.removeLast()
        visited += 1
        let role = attr(element, kAXRoleAttribute) as? String ?? ""
        if ["AXWindow", "AXButton", "AXLink", "AXStaticText", "AXRow", "AXHeading", "AXGroup", "AXCell"].contains(role) {
            let keys = role == "AXStaticText" ? ["AXValue"] : ["AXTitle", "AXDescription"]
            for key in keys {
                if let value = attr(element, key) as? String, expected.contains(value) {
                    matches.insert(value)
                }
            }
        }
        if role != "AXTextArea" && role != "AXTextField" {
            queue += (attr(element, kAXChildrenAttribute) as? [AXUIElement] ?? []).reversed()
        }
    }
    let bundle = NSRunningApplication(processIdentifier: provider.pid)?.bundleURL.flatMap(Bundle.init(url:))
    let version = bundle?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    return ["version": version ?? "unknown", "windows": windows.count, "elementsSampled": visited,
            "distinctTitleMatches": matches.count, "sampleLimited": !queue.isEmpty]
}

var providers = [String: Provider]()
if checkingSessions {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let data = try? JSONDecoder().decode([String: Provider].self, from: input) else {
        emit(["blocked": "Invalid session reference"])
    }
    providers = data
}
var pills = [[String: Any]]()
let root = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(root, 1)
guard var queue = attr(root, kAXChildrenAttribute) as? [AXUIElement], !queue.isEmpty,
      let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                            kCGNullWindowID) as? [[String: Any]] else {
    emit(["blocked": "Helper accessibility tree or window list unavailable"])
}
let panels = list.compactMap { window -> CGRect? in
    guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
          let alpha = window[kCGWindowAlpha as String] as? Double, alpha > 0.01,
          let raw = window[kCGWindowBounds as String] as? NSDictionary,
          let box = CGRect(dictionaryRepresentation: raw), (20...30).contains(box.height)
    else { return nil }
    return box
}
var controls = [[String: Any]]()
var inspected = 0
while let element = queue.popLast() {
    inspected += 1
    if inspected > 1000 { emit(["blocked": "Incomplete accessibility traversal"]) }
    let identifier = attr(element, kAXIdentifierAttribute) as? String
    if let id = identifier, id == "codex" || providers.values.contains(where: { p in p.rows.contains { $0.id == id } }) {
        let title = attr(element, kAXTitleAttribute) as? String ?? ""
        let description = attr(element, kAXDescriptionAttribute) as? String ?? ""
        guard let bounds = frame(element) else { emit(["blocked": "Pill geometry unavailable"]) }
        // AppKit's accessible button can extend one point past each panel edge.
        let visible = panels.first {
            abs($0.midX - bounds.midX) <= 1 && abs($0.midY - bounds.midY) <= 1 &&
            abs($0.width - bounds.width) <= 3 && abs($0.height - bounds.height) <= 3
        }
        if id != "codex" {
            for (key, provider) in providers {
                guard let index = provider.rows.firstIndex(where: { $0.id == id }) else { continue }
                let row = provider.rows[index]
                let name = row.title ?? ""
                let line = name.split(whereSeparator: { $0.isNewline })
                    .map { $0.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ") }
                    .first(where: { !$0.isEmpty }) ?? ""
                let shortened = line.count > 22 ? String(line.prefix(20)) + "..." : line
                let suffix = ", " + provider.source + (row.project.map { $0.isEmpty ? "" : ", " + $0 } ?? "")
                if checkingStatus {
                    // Extract only the lifecycle field, never a word in the title or project.
                    let prefix = String(name.prefix(256)) + ", "
                    let label = description.dropFirst(prefix.count).prefix(while: { $0 != "," })
                    let known = ["Working", "Ready", "Needs you", "Saved", "Closed", "Status unavailable"]
                    let valid = description.hasPrefix(prefix) && description.hasSuffix(suffix)
                    pills.append(["provider": key, "index": index, "visible": visible != nil,
                                  "phase": valid && known.contains(String(label)) ? String(label) : "unknown"])
                    continue
                }
                pills.append(["provider": key, "index": index, "visible": visible != nil,
                              "titleMatches": !name.isEmpty && title == shortened,
                              "descriptionMatches": description.hasPrefix(name + ", ") && description.hasSuffix(suffix)])
            }
        } else {
            var item: [String: Any] = [
                "label": title.range(of: #"^(5h [0-9]+% \| )?7d [0-9]+%$"#, options: .regularExpression) == nil
                    ? "missing or invalid weekly label" : title,
                "stale": description.localizedCaseInsensitiveContains("last known usage"),
                "visible": visible != nil
            ]
            if let range = description.range(of: #"weekly [0-9]+ percent remaining"#, options: .regularExpression) {
                item["weeklyDescription"] = String(description[range])
            }
            if let box = visible { item["panel"] = [box.minX, box.minY, box.width, box.height] }
            controls.append(item)
        }
    }
    queue += (attr(element, kAXChildrenAttribute) as? [AXUIElement] ?? []).reversed()
}
if checkingSessions {
    emit(["panelCount": panels.count, "pills": pills, "apps": checkingStatus ? [:] : providers.mapValues(observe)])
}
emit(["panelCount": panels.count, "controls": controls])
