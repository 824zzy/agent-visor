import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

final class NativeCursorClaudeTabControllerTests: XCTestCase {
    func testRestoredTabsRequireFocusInTheRequestedConversationsMessageInput() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":1,"count":2,"title":"knowledge-phase-2"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else { return XCTFail("Expected a tab request") }
        var selected = false
        var inputBelongsToTarget = false
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Codes", document: "/fixture/Codes")] },
            tabs: { _, _ in [
                .init(handle: 20, title: "Other restored conversation", selected: !selected),
                .init(handle: 21, title: "knowledge-phase-2", selected: selected),
            ] },
            selectedSessionMatches: { _ in selected },
            raise: { _ in }, isFocused: { _ in true },
            select: { _, handle, stillBound in
                guard handle == 21, stillBound() else { return false }
                selected = true
                return true
            },
            wait: { $0() },
            focusComposer: { _, stillSelected in
                XCTAssertTrue(stillSelected())
                return inputBelongsToTarget
            }
        )
        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
        inputBelongsToTarget = true
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
    }

    func testReportsWindowAndAccessibilityBindingFailuresWithoutSelectingAnything() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":0,"count":1,"title":"knowledge-phase-2"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else { return XCTFail("Expected focus request") }
        let window = NativeCursorClaudeTabController.Window(handle: 1, title: "Codes", document: "/fixture/Codes/main.py")
        typealias Failure = NativeCursorClaudeTabController.Failure
        let cases: [([NativeCursorClaudeTabController.Window], Failure?, String)] = [
            ([], nil, "cursor_window_missing"),
            ([.init(handle: 1, title: "Other", document: "/fixture/Other/main.py")], nil, "cursor_workspace_title_mismatch"),
            ([.init(handle: 1, title: "Codes", document: "/other/Codes/main.py")], nil, "cursor_workspace_document_mismatch"),
            ([.init(handle: 1, title: "Codes", document: nil), .init(handle: 2, title: "Codes", document: nil)],
                nil, "cursor_window_ambiguous"),
            ([window], .tabScanDeadline, "cursor_tab_scan_deadline"),
            ([window], .tabScanBudget, "cursor_tab_scan_budget"),
            ([window], .tabGroupMissing, "cursor_tab_group_missing"),
            ([window], .tabGroupAmbiguous, "cursor_tab_group_ambiguous"),
            ([window], .tabChildrenInvalid, "cursor_tab_children_invalid"),
        ]
        for (windows, failure, expected) in cases {
            let environment = NativeCursorClaudeTabController.Environment(
                workerMatches: { true }, windows: { windows }, tabs: { _, _ in [] },
                selectedSessionMatches: { _ in false },
                raise: { _ in XCTFail("A failed binding cannot raise a window") }, isFocused: { _ in false },
                select: { _, _, _ in XCTFail("A failed binding cannot click a tab"); return false },
                wait: { $0() }, focusComposer: { _, _ in XCTFail("A failed binding cannot focus a composer"); return false },
                tabReadFailure: { _ in failure }
            )
            let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
            guard case .error(_, _, _, let reason, _) = response else { return XCTFail("Expected a bounded failure") }
            XCTAssertEqual(reason, expected)
        }
    }

    func testReportsTheSpecificTabFingerprintCheckThatFailed() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":1,"count":2,"title":"knowledge-phase-2"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else { return XCTFail("Expected focus request") }
        let cases: [([NativeCursorClaudeTabController.Tab], String)] = [
            ([.init(handle: 1, title: "knowledge-phase-2", selected: false)], "cursor_tab_count_mismatch"),
            ([.init(handle: 1, title: "knowledge-phase-2", selected: false),
              .init(handle: 2, title: "Neighbor", selected: true)], "cursor_tab_index_mismatch"),
            ([.init(handle: 1, title: "Neighbor", selected: true),
              .init(handle: 2, title: "Old title", selected: false)], "cursor_tab_title_missing"),
            ([.init(handle: 1, title: "knowledge-phase-2", selected: true),
              .init(handle: 2, title: "knowledge-phase-2", selected: false)], "cursor_tab_title_ambiguous"),
        ]
        for (tabs, expected) in cases {
            let environment = NativeCursorClaudeTabController.Environment(
                workerMatches: { true },
                windows: { [.init(handle: 1, title: "Codes", document: "/fixture/Codes/main.py")] },
                tabs: { _, _ in tabs }, selectedSessionMatches: { _ in false },
                raise: { _ in XCTFail("An unbound tab cannot raise its window") }, isFocused: { _ in false },
                select: { _, _, _ in XCTFail("An unbound tab cannot be clicked"); return false },
                wait: { $0() }, focusComposer: { _, _ in XCTFail("An unbound session cannot focus its composer"); return false }
            )
            let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
            guard case .error(_, _, _, let reason, _) = response else { return XCTFail("Expected a bounded failure") }
            XCTAssertEqual(reason, expected)
        }
    }

    func testSelectsTheExistingConversationWhenItsTabIsClippedByTheTabStrip() throws {
        try assertSelectsExistingTab(clippedWidth: 1)
    }

    func testSelectsTheExistingConversationWhenTheClippedTabHitLandsOnTheToolbar() throws {
        try assertSelectsExistingTab(clippedWidth: 16)
    }

    private func assertSelectsExistingTab(clippedWidth: CGFloat) throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":1,"count":3,"title":"ibm-support"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        let clipped = CGRect(x: -666, y: -1375, width: clippedWidth, height: 35)
        let visible = CGRect(x: -269, y: -1375, width: 141, height: 35)
        let exactHit = CGPoint(x: -245, y: -1357.5)
        var requestedReveal = false
        var readsAfterReveal = 0
        var selected = false
        var focusedWindow: Int?
        var clicked: [CGPoint] = []
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Codes", document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in [
                .init(handle: 20, title: "Hidden neighbor", selected: false),
                .init(handle: 21, title: "ibm-support", selected: selected),
                .init(handle: 22, title: "Visible neighbor", selected: !selected),
            ] },
            selectedSessionMatches: { _ in false },
            raise: { focusedWindow = $0 },
            isFocused: { focusedWindow == $0 },
            select: { window, tab, isCurrent in
                XCTAssertEqual(window, 2)
                XCTAssertEqual(tab, 21)
                return NativeCursorClaudeTabController.selectTab(using: .init(
                    frame: {
                        guard requestedReveal else { return clipped }
                        readsAfterReveal += 1
                        return readsAfterReveal == 1 ? clipped : visible
                    },
                    reveal: { requestedReveal = true; return true },
                    hitsTab: { $0 == exactHit }
                ), isCurrent: isCurrent) { clicked.append($0); selected = true; return true }
            },
            wait: { $0() },
            focusComposer: { _, selectionStillMatches in selectionStillMatches() }
        )

        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(clicked, [exactHit])
    }

    func testRevealingAClippedTabNeverClicksANeighborOrAStaleTarget() {
        for targetMoved in [false, true] {
            var revealed = false
            let clipped = CGRect(x: -666, y: -1375, width: 1, height: 35)
            let visible = CGRect(x: -269, y: -1375, width: 141, height: 35)
            NativeCursorClaudeTabController.selectTab(using: .init(
                frame: { revealed ? visible : clipped },
                reveal: { revealed = true; return true },
                hitsTab: { _ in targetMoved }
            ), isCurrent: { !revealed || !targetMoved }) { _ in
                XCTFail("The tab must still be the exact live target and own the hit"); return false
            }
            XCTAssertTrue(revealed)
        }
    }

    func testFocusesAnAlreadySelectedExactSessionWhileItsRenamedTabLabelIsStale() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":2,"index":0,"count":1,"title":"cc-mcp"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        var focusedWindow: Int?
        var composerFocus: [Int] = []
        var tabReads = 0
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Previous title — Codes", document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in
                tabReads += 1
                return [.init(handle: 20, title: "Previous title", selected: true)]
            },
            selectedSessionMatches: { $0 == 2 },
            raise: { focusedWindow = $0 },
            isFocused: { focusedWindow == $0 },
            select: { _, _, _ in XCTFail("An already selected exact session must not click a title-mismatched tab"); return false },
            wait: { condition in condition() },
            focusComposer: { window, sessionStillMatches in
                guard sessionStillMatches() else { return false }
                composerFocus.append(window)
                return true
            }
        )

        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(tabReads, 1)
        XCTAssertEqual(composerFocus, [2])
    }

    func testRenameFallbackStillFailsClosedWithoutAnExposedExactSession() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":2,"index":0,"count":1,"title":"cc-mcp"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Previous title — Codes", document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in [.init(handle: 20, title: "Previous title", selected: false)] },
            selectedSessionMatches: { _ in false },
            raise: { _ in XCTFail("An unverified renamed tab must not raise a window") },
            isFocused: { _ in false },
            select: { _, _, _ in XCTFail("An unverified renamed tab must not be clicked"); return false },
            wait: { condition in condition() },
            focusComposer: { _, _ in XCTFail("An unverified renamed session must not focus its composer"); return false }
        )

        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
    }

    func testRenameFallbackRevalidatesTheExactSessionAfterRaisingCursor() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":2,"index":0,"count":1,"title":"cc-mcp"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        var exactSessionIsSelected = true
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Previous title — Codes", document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in [.init(handle: 20, title: "Previous title", selected: true)] },
            selectedSessionMatches: { _ in exactSessionIsSelected },
            raise: { _ in exactSessionIsSelected = false },
            isFocused: { _ in true },
            select: { _, _, _ in XCTFail("A renamed session must not use title-only selection"); return false },
            wait: { condition in condition() },
            focusComposer: { _, _ in XCTFail("A changed session must not focus its composer"); return false }
        )

        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
    }

    func testFocusesTheExistingTabAfterATransientEmptyWindowObservation() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":2,"index":0,"count":1,"title":"Luma Slack CJA MCP block…",
          "windowFrame":{"x":20,"y":20,"width":900,"height":700}
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        var windowReads = 0
        var focusedWindow: Int?
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: {
                windowReads += 1
                guard windowReads > 1 else { return [] }
                return [.init(handle: 2, title: "Luma Slack CJA MCP block… — Codes",
                    document: "/fixture/Codes/main.py")]
            },
            tabs: { _, _ in [.init(handle: 20, title: "Luma Slack CJA MCP block…", selected: true)] },
            selectedSessionMatches: { _ in false },
            raise: { focusedWindow = $0 },
            isFocused: { focusedWindow == $0 },
            select: { _, _, _ in XCTFail("The existing tab is already selected"); return false },
            wait: { condition in condition() || condition() },
            focusComposer: { _, selectionStillMatches in selectionStillMatches() }
        )

        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
    }

    func testFocusesTheExistingTabAfterATransientEmptyTabObservation() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":2,"index":0,"count":1,"title":"Luma Slack CJA MCP block…",
          "windowFrame":{"x":20,"y":20,"width":900,"height":700}
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        var tabReads = 0
        var focusedWindow: Int?
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Luma Slack CJA MCP block… — Codes",
                document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in
                tabReads += 1
                guard tabReads > 1 else { return [] }
                return [.init(handle: 20, title: "Luma Slack CJA MCP block…", selected: true)]
            },
            selectedSessionMatches: { _ in false },
            raise: { focusedWindow = $0 },
            isFocused: { focusedWindow == $0 },
            select: { _, _, _ in XCTFail("The existing tab is already selected"); return false },
            wait: { condition in condition() || condition() },
            focusComposer: { _, selectionStillMatches in selectionStillMatches() }
        )

        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
    }

    func testFocusesTheUniqueExactTabWhenThePersistedWindowFrameIsStale() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":2,"index":1,"count":3,"title":"Luma Slack CJA MCP block…",
          "windowFrame":{"x":1280,"y":30,"width":1280,"height":1410}
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        var focusedWindow: Int?
        var selected = false
        var selectedHandles: [Int] = []
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Computer use MCP access — Codes", document: nil,
                frame: CGRect(x: 0, y: 39, width: 2056, height: 1290))] },
            tabs: { _, _ in [
                .init(handle: 20, title: "codes-cleanup", selected: false),
                .init(handle: 21, title: "Luma Slack CJA MCP block…", selected: selected),
                .init(handle: 22, title: "Computer use MCP access", selected: !selected),
            ] },
            selectedSessionMatches: { _ in false },
            raise: { focusedWindow = $0 },
            isFocused: { focusedWindow == $0 },
            select: { _, handle, _ in selectedHandles.append(handle); selected = true; return true },
            wait: { condition in condition() },
            focusComposer: { _, selectionStillMatches in selectionStillMatches() }
        )

        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(selectedHandles, [21])
    }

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
            .init(handle: 2, title: "main.py — Codes — Untracked", document: "/fixture/Codes/main.py"),
        ]
        var focusedWindow: Int?
        var selected = false
        var confirmsSelection = false
        var activatesWindow = true
        var canPostClick = true
        var reordersOnRaise = false
        var reordered = false
        var loseFocusAfterClick = false
        var workerMatches = true
        var actions: [Int] = []
        var composerFocus: [Int] = []
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { workerMatches },
            windows: { windows },
            tabs: { window, _ in
                let tabs: [NativeCursorClaudeTabController.Tab] = [
                    .init(handle: window * 10, title: "codes-cleanup", selected: selected),
                    .init(handle: window * 10 + 1, title: "Claude Code", selected: !selected),
                ]
                return reordered ? Array(tabs.reversed()) : tabs
            },
            selectedSessionMatches: { _ in false },
            raise: {
                focusedWindow = activatesWindow ? $0 : nil
                reordered = reordersOnRaise
            },
            isFocused: { focusedWindow == $0 },
            select: { _, tab, _ in
                guard canPostClick else { return false }
                actions.append(tab)
                selected = confirmsSelection
                if loseFocusAfterClick { focusedWindow = nil }
                return true
            },
            wait: { condition in condition() },
            focusComposer: { window, selectionStillMatches in
                guard selectionStillMatches() else { return false }
                composerFocus.append(window)
                return true
            }
        )

        func rejectionReason() -> String? {
            let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
            guard case .error(_, _, _, let reason, _) = response else {
                XCTFail("Cursor navigation should fail closed")
                return nil
            }
            return reason
        }

        activatesWindow = false
        XCTAssertEqual(rejectionReason(), "activation_failed")
        XCTAssertTrue(actions.isEmpty)
        activatesWindow = true
        canPostClick = false
        XCTAssertEqual(rejectionReason(), "cursor_tab_hit_unavailable")
        XCTAssertTrue(actions.isEmpty)
        canPostClick = true
        XCTAssertEqual(rejectionReason(), "cursor_selection_unconfirmed")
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
        XCTAssertEqual(rejectionReason(), "cursor_tab_binding_unavailable")
        XCTAssertEqual(actions, [20, 20])

        // Cursor's window document can disappear while a Claude webview owns
        // focus. A unique exact tab fingerprint still binds the same window.
        windows = [.init(handle: 2, title: "Untitled — Codes", document: nil)]
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20])
        XCTAssertEqual(composerFocus, [2, 2, 2])

        // A stale saved frame must not override that exact live tab evidence.
        windows = [.init(handle: 2, title: "Untitled — Codes", document: nil,
            frame: CGRect(x: 0, y: 39, width: 2056, height: 1290))]
        selected = false
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20, 20])
        XCTAssertEqual(composerFocus, [2, 2, 2, 2])

        // Two undocumented windows with the same exact tab fingerprint are
        // ambiguous when the saved frame identifies neither one.
        windows.append(.init(handle: 3, title: "Other — Codes", document: nil,
            frame: CGRect(x: 2200, y: 39, width: 2056, height: 1290)))
        selected = false
        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20, 20])

        windows = [.init(handle: 2, title: "Untitled — Codes", document: nil,
            frame: CGRect(x: 0, y: 39, width: 2056, height: 1290))]
        selected = false
        reordersOnRaise = true
        XCTAssertEqual(rejectionReason(), "cursor_tab_index_mismatch")
        XCTAssertEqual(actions, [20, 20, 20])
        XCTAssertEqual(composerFocus, [2, 2, 2, 2])

        reordersOnRaise = false
        reordered = false
        loseFocusAfterClick = true
        XCTAssertEqual(rejectionReason(), "cursor_window_focus_lost")
        XCTAssertEqual(actions, [20, 20, 20, 20])
        XCTAssertEqual(composerFocus, [2, 2, 2, 2])

        workerMatches = false
        XCTAssertEqual(rejectionReason(), "cursor_worker_changed")
        XCTAssertEqual(actions, [20, 20, 20, 20])
    }
}
