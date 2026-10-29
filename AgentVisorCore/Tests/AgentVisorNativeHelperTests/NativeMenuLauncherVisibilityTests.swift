import AppKit
import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

final class NativeMenuLauncherVisibilityTests: XCTestCase {
    @MainActor
    func testLauncherCanBeHiddenAndRestoredWithoutClearingItsActionOrChangingLegacyPresentations() throws {
        _ = NSApplication.shared
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        defer { NSStatusBar.system.removeStatusItem(item) }
        item.isVisible = true // Start this owned fixture independently of macOS's remembered test-item state.
        let menu = NativeMenuController(statusItem: item)
        var openedSessions = false
        menu.emit = { event in
            if case .openSessions = event { openedSessions = true }
        }
        func present(_ enabled: Bool?) {
            menu.present(pills: [], navigatorPills: [], usageGlances: [],
                shortcutModifierFamily: .off, pillScreen: nil, fullScreenPolicy: .alwaysShow,
                hotkeyTrigger: .off, customHotkeyCombo: nil, menuBarIconEnabled: enabled)
        }
        XCTAssertTrue(item.isVisible)
        present(false)
        XCTAssertFalse(item.isVisible, "Turning the setting off hides the actual AppKit launcher")
        present(nil)
        XCTAssertFalse(item.isVisible, "A legacy presentation does not reset the saved choice")
        present(true)
        XCTAssertTrue(item.isVisible)
        let button = try XCTUnwrap(item.button)
        // A blank status item would still be clickable but would not show the launcher icon.
        XCTAssertNotNil(button.image)
        button.performClick(nil)
        XCTAssertTrue(openedSessions, "The restored launcher still opens Sessions")

        item.isVisible = false
        present(true)
        XCTAssertFalse(item.isVisible, "Routine refreshes respect an external visibility change")
    }
}
