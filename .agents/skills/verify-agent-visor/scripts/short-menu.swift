import AppKit

// A normal foreground window frees menu space without changing screen settings.
let app = NSApplication.shared
let previous = NSWorkspace.shared.frontmostApplication
app.setActivationPolicy(.regular)
let menu = NSMenu()
let item = NSMenuItem()
menu.addItem(item)
item.submenu = NSMenu(title: "AV")
item.submenu?.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
let file = NSMenuItem(title: "File", action: nil, keyEquivalent: "")
file.submenu = NSMenu(title: "File")
menu.addItem(file)
app.mainMenu = menu
let window = NSWindow(contentRect:NSRect(x:40,y:80,width:285,height:60), styleMask:[.titled],
                      backing:.buffered, defer:false)
window.title = "Agent Visor verification"
window.contentView = NSTextField(labelWithString:"  Checking available menu bar space…")
DispatchQueue.main.asyncAfter(deadline:.now()+0.25) {
    window.makeKeyAndOrderFront(nil)
    app.activate(ignoringOtherApps:true)
}
func finish() {
    if app.isActive { previous?.activate(options:[]) }
    app.terminate(nil)
}
Timer.scheduledTimer(withTimeInterval:210, repeats:false) { _ in finish() }
FileHandle.standardInput.readabilityHandler = { input in
    if input.availableData.isEmpty {
        input.readabilityHandler = nil
        DispatchQueue.main.async { finish() }
    }
}
app.run()
