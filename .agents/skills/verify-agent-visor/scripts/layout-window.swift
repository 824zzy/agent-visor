// One process per display so a focus change also changes the foreground app.
import AppKit

let app = NSApplication.shared
let number = UInt32(CommandLine.arguments[1])!
guard let screen = NSScreen.screens.first(where: {
    ($0.deviceDescription[.init("NSScreenNumber")] as? UInt32) == number
}) else { exit(2) }
app.setActivationPolicy(.regular)
@MainActor func installMenu(wide: Bool) {
    let menu = NSMenu()
    let titles = ["AV", "File"] + (wide ? ["Edit", "View", "Navigate", "Tools", "Window", "Help"] : [])
    for title in titles {
        let item = menu.addItem(withTitle: title, action: nil, keyEquivalent: "")
        item.submenu = NSMenu(title: title)
    }
    menu.items.first?.submenu?.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    app.mainMenu = menu
}
DispatchQueue.main.async { installMenu(wide: false) }
let box = CGRect(x: screen.frame.midX - 190, y: screen.frame.midY - 90, width: 380, height: 180)
let window = NSWindow(contentRect: box, styleMask: [.titled, .resizable, .closable], backing: .buffered, defer: false)
window.title = "Agent Visor layout verification"
window.collectionBehavior = [.fullScreenPrimary]
window.contentView = NSTextField(labelWithString: "  Testing menu layout. Please leave the pointer and keyboard idle.")
window.setFrameOrigin(box.origin)
Timer.scheduledTimer(withTimeInterval: 100, repeats: false) { _ in app.terminate(nil) }
DispatchQueue.global().async {
    while let command = readLine() {
        DispatchQueue.main.async {
            switch command {
            case "focus":
                window.makeKeyAndOrderFront(nil)
                app.activate(ignoringOtherApps: true)
            case "wide", "short": installMenu(wide: command == "wide")
            case "fullscreen": window.toggleFullScreen(nil)
            default: break
            }
        }
    }
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
