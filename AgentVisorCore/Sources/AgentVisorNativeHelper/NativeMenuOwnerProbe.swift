import AppKit
import ApplicationServices

/// Identifies the application menu retained by a display, even when focus is elsewhere.
enum NativeMenuOwnerProbe {
    struct Hit {
        let pid: pid_t
        let role: String
    }

    enum Reading: Equatable {
        case owner(pid_t)
        case unavailable
        case conflict

        var pid: pid_t? {
            if case .owner(let pid) = self { return pid }
            return nil
        }
    }

    struct Measurement {
        let owner: Reading
        let edge: CGFloat?
    }

    static func measure(readOwner: () -> Reading, readEdge: (pid_t) -> CGFloat?) -> Measurement {
        let before = readOwner()
        guard let pid = before.pid else { return Measurement(owner: before, edge: nil) }
        let edge = readEdge(pid)
        // Recheck even when AX failed partway through reading the menu. A new
        // owner invalidates both the in-flight measurement and the old edge.
        let after = readOwner()
        if after == .unavailable { return Measurement(owner: before, edge: nil) }
        guard before == after else { return Measurement(owner: .conflict, edge: nil) }
        return Measurement(owner: before, edge: edge)
    }

    static func read(on screenRect: CGRect) -> Reading {
        guard AXIsProcessTrusted() else { return .unavailable }
        let system = AXUIElementCreateSystemWide()
        let result = read(on: screenRect) { point in
            var element: AXUIElement?
            guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &element)
                == .success, let element else { return nil }
            var pid: pid_t = 0
            var role: CFTypeRef?
            guard AXUIElementGetPid(element, &pid) == .success,
                  AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
                    == .success, let role = role as? String else { return nil }
            // Inactive menu bars may report the active display's frame. The hit-test
            // point, menu role and PID identify the local owner; its frame does not.
            return Hit(pid: pid, role: role)
        }
        guard let pid = result.pid else { return result }
        guard pid != getpid(),
              let app = NSRunningApplication(processIdentifier: pid),
              app.activationPolicy == .regular,
              !(app.bundleIdentifier?.isEmpty ?? true) else { return .unavailable }
        return result
    }

    static func ownerPID(on screenRect: CGRect, hitTest: (CGPoint) -> Hit?) -> pid_t? {
        read(on: screenRect, hitTest: hitTest).pid
    }

    static func read(on screenRect: CGRect, hitTest: (CGPoint) -> Hit?) -> Reading {
        guard [screenRect.minX, screenRect.minY, screenRect.width, screenRect.height]
            .allSatisfy(\.isFinite), screenRect.width > 60, screenRect.height > 18 else { return .unavailable }
        guard let appleMenu = hitTest(CGPoint(x: screenRect.minX + 20, y: screenRect.minY + 18)),
              let applicationMenu = hitTest(CGPoint(x: screenRect.minX + 60, y: screenRect.minY + 18)),
              appleMenu.pid > 0, applicationMenu.pid > 0,
              isApplicationMenu(appleMenu), isApplicationMenu(applicationMenu) else { return .unavailable }
        guard appleMenu.pid == applicationMenu.pid else { return .conflict }
        return .owner(appleMenu.pid)
    }

    // Focus can establish that the target is inactive. It can never supply
    // a menu width or tell us which app owns the target's retained menu.
    enum Focus: String {
        case local, elsewhere, unknown
    }

    static func focus(on target: CGRect, screens: [CGRect], focusedWindow: CGRect?) -> Focus {
        guard screens.count > 1, screens.contains(target) else { return .local }
        guard let focusedWindow, !focusedWindow.isEmpty, !focusedWindow.isInfinite,
              [focusedWindow.minX, focusedWindow.minY, focusedWindow.maxX, focusedWindow.maxY]
                .allSatisfy(\.isFinite) else { return .unknown }
        // A spanning window cannot prove that the menu on the target is inactive.
        if focusedWindow.intersects(target) { return .local }
        let center = CGPoint(x: focusedWindow.midX, y: focusedWindow.midY)
        return screens.contains { $0 != target && $0.contains(center) } ? .elsewhere : .unknown
    }

    private static func isApplicationMenu(_ hit: Hit) -> Bool {
        hit.role == kAXMenuBarRole as String || hit.role == kAXMenuBarItemRole as String
    }
}
