import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

final class NativeCursorClaudeTabControllerTests: XCTestCase {
    func testOnlyReportsSuccessAfterTheExistingTabInTheBoundWindowIsSelected() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":2,"index":0,"count":2,"title":"codes-cleanup",
          "windowFrame":{"x":20,"y":20,"width":900,"height":700}
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        var windows = [
            NativeCursorClaudeTabController.Window(handle: 1, title: "Untitled — Codes", document: "/other/Codes/main.py"),
            .init(handle: 2, title: "Untitled — Codes", document: "/fixture/Codes/main.py"),
        ]
        var focusedWindow: Int?
        var selected = false
        var confirmsSelection = false
        var reordersOnRaise = false
        var reordered = false
        var actions: [Int] = []
        var composerFocus: [Int] = []
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { windows },
            tabs: { window, _ in
                let tabs: [NativeCursorClaudeTabController.Tab] = [
                    .init(handle: window * 10, title: "codes-cleanup", selected: selected),
                    .init(handle: window * 10 + 1, title: "Claude Code", selected: !selected),
                ]
                return reordered ? Array(tabs.reversed()) : tabs
            },
            raise: {
                focusedWindow = $0
                reordered = reordersOnRaise
            },
            isFocused: { focusedWindow == $0 },
            select: { _, tab in actions.append(tab); selected = confirmsSelection },
            wait: { condition in condition() },
            focusComposer: { window, selectionStillMatches in
                if selectionStillMatches() { composerFocus.append(window) }
            }
        )

        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20])
        XCTAssertEqual(composerFocus, [])
        confirmsSelection = true
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20])
        XCTAssertEqual(composerFocus, [2])

        // The tab can already be selected while the editor holds keyboard focus.
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20])
        XCTAssertEqual(composerFocus, [2, 2])

        windows.append(.init(handle: 3, title: "Other — Codes", document: "/fixture/Codes/other.py"))
        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20])

        windows = [.init(handle: 2, title: "Untitled — Codes", document: nil)]
        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20])

        // Cursor's window document disappears when a webview owns focus.
        // Its saved workspace frame can still identify the open window.
        windows = [.init(handle: 2, title: "Untitled — Codes", document: nil,
            frame: CGRect(x: 20, y: 20, width: 900, height: 700))]
        selected = false
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20, 20])

        selected = false
        reordersOnRaise = true
        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20, 20])
        XCTAssertEqual(composerFocus, [2, 2, 2])
    }
}
