import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

final class NativeCursorClaudeTabControllerTests: XCTestCase {
    func testWorkerlessRestoredRouteRequiresExplicitBindingAndExactInputFocus() throws {
        func request(_ binding: String) throws -> NativeHelperRequest {
            try NativeHelperRequest.decode(Data("""
            {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
              "pid":7,\(binding)"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":0,"count":1,"title":"knowledge-phase-2"
            }}}
            """.utf8))
        }
        XCTAssertThrowsError(try request(""))
        XCTAssertThrowsError(try request(#""restored":true,"workerPID":42,"#))
        guard case .focusCursorClaudeTab(_, let target) = try request(#""restored":true,"#) else {
            return XCTFail("Expected a restored tab request")
        }
        var processMatches = false
        var remainingColdReads = 2
        var composerAttempts = 0
        var raises = 0
        var selections = 0
        var selected = false
        let environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { processMatches },
            windows: { [.init(handle: 1, title: "Codes", document: "/fixture/Codes")] },
            tabs: { _, _ in [.init(handle: 2, title: "knowledge-phase-2", selected: selected)] },
            selectedSessionMatches: { _ in false }, raise: { _ in raises += 1 }, isFocused: { _ in true },
            select: { _, tab, stillBound in
                guard tab == 2, stillBound() else { return false }
                selections += 1
                selected = true
                return true
            },
            wait: { check in (0..<4).contains { _ in check() } },
            focusComposer: { _, stillBound in
                guard stillBound() else { return false }
                composerAttempts += 1
                if remainingColdReads == 0 { return true }
                remainingColdReads -= 1
                return false
            }
        )
        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertFalse(selected)
        processMatches = true
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(composerAttempts, 3)
        XCTAssertEqual(selections, 1)
        XCTAssertEqual(raises, 1)
    }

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
        var inputAttempts = 0
        var selections = 0
        var environment = NativeCursorClaudeTabController.Environment(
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
                selections += 1
                selected = true
                return true
            },
            wait: { $0() },
            focusComposer: { _, stillSelected in
                inputAttempts += 1
                XCTAssertTrue(stillSelected())
                return inputBelongsToTarget
            }
        )
        let reply = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
        guard case .error(_, _, let message, let reason, _, _, _, _, _) = reply else {
            return XCTFail("An unverified input must not acknowledge the click")
        }
        XCTAssertTrue(selected)
        XCTAssertEqual(reason, "cursor_input_focus_unconfirmed")
        XCTAssertEqual(message, "The tab is open in Cursor, but its message field didn’t respond. Click it to type. "
                       + "If the tab says Claude Code stopped responding, run “Developer: Restart Extension Host” in Cursor.")
        inputBelongsToTarget = true
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))

        inputBelongsToTarget = false
        inputAttempts = 0
        environment.waitForInput = { check in
            XCTAssertFalse(check())
            selected = false // The user switched to the other restored conversation.
            inputBelongsToTarget = true
            return check()
        }
        let switched = NativeCursorClaudeTabController.focusResponse(id: "switched", target: target, environment: environment)
        guard case .error(_, _, _, let switchedReason, _, _, _, _, _) = switched else {
            return XCTFail("Switching tabs must end the input retry")
        }
        XCTAssertEqual(switchedReason, "cursor_selection_unconfirmed")
        XCTAssertEqual(inputAttempts, 1)
        XCTAssertEqual(selections, 1)
        XCTAssertFalse(selected)
    }

    /// 2026-11-19: Cursor's extension host stopped, so the selected tab's message
    /// field never took focus, and Cursor lost focus during the wait. The tab was
    /// selected, so the dialog must not say selection could not be verified.
    func testSaysTheTabIsOpenWhenOnlyItsMessageFieldNeverResponds() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":1,"count":2,"title":"knowledge-phase-2"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else { return XCTFail("Expected a tab request") }
        var selected = false
        var cursorFocused = true
        var selections = 0
        var environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Codes", document: "/fixture/Codes")] },
            tabs: { _, _ in [
                .init(handle: 20, title: "Other restored conversation", selected: !selected),
                .init(handle: 21, title: "knowledge-phase-2", selected: selected),
            ] },
            selectedSessionMatches: { _ in selected },
            raise: { _ in }, isFocused: { _ in cursorFocused },
            select: { _, handle, stillBound in
                guard handle == 21, stillBound() else { return false }
                selections += 1
                selected = true
                return true
            },
            wait: { $0() },
            // A tab whose extension host stopped never takes input focus.
            focusComposer: { _, _ in false }
        )
        environment.retryPause = {}
        environment.waitForInput = { check in
            XCTAssertFalse(check())
            cursorFocused = false // The person clicked elsewhere while nothing happened.
            return check()
        }
        let reply = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
        guard case .error(_, _, let message, let reason, _, _, _, _, let retriedAfter) = reply else {
            return XCTFail("A message field that never responds must not acknowledge the click, got \(reply)")
        }
        XCTAssertEqual(reason, "cursor_window_focus_lost")
        XCTAssertTrue(message.hasPrefix("The tab is open in Cursor, but its message field didn’t respond."), message)
        XCTAssertTrue(message.contains("“Developer: Restart Extension Host”"), message)
        XCTAssertEqual(retriedAfter, [], "Selection was confirmed, so the tab must not be clicked again")
        XCTAssertEqual(selections, 1)

        // Losing Cursor before the tab is selected is still an unverified selection.
        selected = false
        cursorFocused = false
        let early = NativeCursorClaudeTabController.focusResponse(id: "early", target: target, environment: environment)
        guard case .error(_, _, let earlyMessage, _, _, _, _, _, _) = early else {
            return XCTFail("An unfocused Cursor must fail closed, got \(early)")
        }
        XCTAssertTrue(earlyMessage.contains("couldn’t verify selection"), earlyMessage)
        XCTAssertEqual(selections, 1)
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
            guard case .error(_, _, _, let reason, _, _, _, _, _) = response else { return XCTFail("Expected a bounded failure") }
            XCTAssertEqual(reason, expected)
        }
    }

    func testRejectsAReplacedTabElementAfterBindingEvenWithTheSameTitle() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":0,"count":2,"title":"ibm-support"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else { return XCTFail("Expected focus request") }

        for stage in ["revalidation", "post_selection"] {
            var tabs: [NativeCursorClaudeTabController.Tab] = [
                .init(handle: 1, title: "ibm-support", selected: false), .init(handle: 2, title: "Neighbor", selected: true),
            ]
            var clicks = 0
            let environment = NativeCursorClaudeTabController.Environment(
                workerMatches: { true },
                windows: { [.init(handle: 1, title: "Codes", document: "/fixture/Codes")] },
                tabs: { _, _ in tabs }, selectedSessionMatches: { _ in false },
                raise: { _ in if stage == "revalidation" { tabs[0] = .init(handle: 3, title: "ibm-support", selected: false) } },
                isFocused: { _ in true },
                select: { _, _, stillBound in
                    XCTAssertEqual(stage, "post_selection")
                    XCTAssertTrue(stillBound())
                    clicks += 1
                    tabs = [.init(handle: 2, title: "Neighbor", selected: false), .init(handle: 3, title: "ibm-support", selected: true)]
                    return true
                },
                wait: { $0() },
                focusComposer: { _, _ in XCTFail("A replaced tab must stop navigation"); return false }
            )
            let response = NativeCursorClaudeTabController.focusResponse(id: "click", target: target, environment: environment)
            guard case .error(_, _, _, let reason, _, _, _, _, _) = response else { return XCTFail("Expected a bounded failure") }
            XCTAssertEqual(reason, "cursor_tab_handle_changed")
            XCTAssertEqual(clicks, stage == "post_selection" ? 1 : 0)
        }
    }

    /// Cursor flushes `memento/workbench.parts.editor` about once a minute, so the
    /// saved ordinal and count lag every tab opened, closed or moved since then.
    /// The unique live title, then the bound AX element, identify the tab.
    func testSelectsTheUniqueLiveTitleWhenCursorsSavedTabLayoutIsStale() throws {
        typealias Tab = NativeCursorClaudeTabController.Tab
        let others = (0..<13).map { Tab(handle: 100 + $0, title: "neighbor-\($0)", selected: $0 == 0) }
        func live(_ tabs: [Tab], targetAt index: Int) -> [Tab] {
            var tabs = tabs
            tabs.insert(.init(handle: 50, title: "cc-mcp", selected: false), at: index)
            return tabs
        }
        let cases: [(savedIndex: Int, savedCount: Int, liveTabs: [Tab])] = [
            (10, 14, live(Array(others.prefix(12)), targetAt: 9)),  // 18:19 PST: a tab before it closed
            (10, 13, live(Array(others.prefix(13)), targetAt: 11)), // a tab opened before it
            (2, 3, live(Array(others.prefix(2)), targetAt: 0)),     // tabs reordered
        ]
        for scenario in cases {
            let request = try NativeHelperRequest.decode(Data("""
            {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
              "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,
              "index":\(scenario.savedIndex),"count":\(scenario.savedCount),"title":"cc-mcp"
            }}}
            """.utf8))
            guard case .focusCursorClaudeTab(_, let target) = request else { return XCTFail("Expected focus request") }
            var selectedHandle: Int?
            var focusedWindow: Int?
            var clicked: [Int] = []
            let environment = NativeCursorClaudeTabController.Environment(
                workerMatches: { true },
                windows: { [.init(handle: 1, title: "AGENTS.md — Codes", document: "/fixture/Codes/AGENTS.md")] },
                tabs: { _, _ in scenario.liveTabs.map { tab in
                    Tab(handle: tab.handle, title: tab.title, selected: selectedHandle.map { $0 == tab.handle } ?? tab.selected)
                } },
                selectedSessionMatches: { _ in false },
                raise: { focusedWindow = $0 },
                isFocused: { focusedWindow == $0 },
                select: { _, tab, stillBound in
                    guard stillBound() else { return false }
                    clicked.append(tab)
                    selectedHandle = tab
                    return true
                },
                wait: { $0() },
                focusComposer: { _, stillSelected in stillSelected() }
            )
            let reply = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
            guard case .accepted = reply else {
                return XCTFail("saved \(scenario.savedIndex)/\(scenario.savedCount) should still select cc-mcp: \(reply)")
            }
            XCTAssertEqual(clicked, [50])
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
            guard case .error(_, _, _, let reason, _, _, _, _, _) = response else { return XCTFail("Expected a bounded failure") }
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

    func testTraceNamesTheCheckThatRefusedTheClick() {
        typealias Step = NativeHelperCursorTabHitEvidence.Step
        let visible = CGRect(x: 619, y: -1375, width: 135, height: 35)
        let sliver = CGRect(x: 753, y: -1375, width: 1, height: 35)
        let cases: [(name: String, frame: CGRect?, reveals: Bool, hits: Bool, activates: Bool, step: Step, result: Bool)] = [
            ("frame unreadable", nil, true, true, true, .frameUnreadable, false),
            ("reveal rejected", sliver, false, true, true, .revealFailed, false),
            ("reveal changed nothing", sliver, true, true, true, .frameTooSmall, false),
            ("covered tab", visible, true, false, true, .hitMissed, false),
            ("activation refused", visible, true, true, false, .keyEventUnavailable, false),
            ("clicked", visible, true, true, true, .clickPosted, true),
        ]
        for item in cases {
            let trace = NativeCursorClaudeTabController.TabHitTrace()
            let result = NativeCursorClaudeTabController.selectTab(using: .init(
                frame: { item.frame },
                reveal: { item.reveals },
                hitsTab: { _ in item.hits }
            ), trace: trace, isCurrent: { true }) { _ in item.activates }
            XCTAssertEqual(result, item.result, item.name)
            XCTAssertEqual(trace.evidence.step, item.step, item.name)
            XCTAssertEqual(trace.evidence.tabFrame, item.frame.map(NativeHelperCursorTabHitEvidence.Frame.init), item.name)
        }
    }

    func testAttachesTabHitEvidenceWhenTheClickCannotBePosted() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":0,"count":1,"title":"swapnil-pr-review"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else {
            return XCTFail("Expected the exact Cursor tab focus request")
        }
        let evidence = NativeHelperCursorTabHitEvidence(
            step: .hitMissed, tabFrame: .init(CGRect(x: 619, y: -1375, width: 135, height: 35)), hitChecks: 17,
            lastHit: .init(error: nil, owner: .otherApp, ownerBundleId: "com.anthropic.claudefordesktop",
                           role: "AXGroup", stoppedRole: "AXWebArea", depth: 3, durationMs: 9),
            slowestHitMs: 121, revealError: nil, focusError: nil, elapsedMs: 1_017)
        var focusedWindow: Int?
        var environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Codes", document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in [.init(handle: 21, title: "swapnil-pr-review", selected: false)] },
            selectedSessionMatches: { _ in false },
            raise: { focusedWindow = $0 },
            isFocused: { focusedWindow == $0 },
            select: { _, _, _ in false },
            wait: { $0() },
            focusComposer: { _, _ in XCTFail("An unclicked tab has no composer to focus"); return false }
        )
        environment.tabHitEvidence = { evidence }

        let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
        guard case .error(_, _, _, let reason, _, _, let attached, _, _) = response else { return XCTFail("Expected a failure") }
        XCTAssertEqual(reason, "cursor_tab_hit_unavailable")
        XCTAssertEqual(attached, evidence)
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

    func testRevalidatesTheSameCursorWindowAfterActivation() throws {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":0,"count":1,"title":"swapnil-pr-review"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else { return XCTFail("Expected tab request") }
        typealias Window = NativeCursorClaudeTabController.Window
        let original = Window(handle: 2, title: "Codes", document: nil)
        let replaced = Window(handle: 3, title: "Codes", document: nil)
        let wrongWorkspace = Window(handle: 2, title: "Codes", document: "/other/Codes/file")
        let cases: [(observations: [[Window]], failure: String?)] = [
            ([[], [original]], nil),
            ([[], [], []], "cursor_window_missing"),
            ([[replaced], [original]], "cursor_window_binding_changed"),
            ([[wrongWorkspace], [original]], "cursor_workspace_document_mismatch"),
        ]
        for scenario in cases {
            var raised = false
            var observations = scenario.observations[...]
            var selected = false
            var selections = 0
            let environment = NativeCursorClaudeTabController.Environment(
                workerMatches: { true },
                windows: { raised ? observations.popFirst() ?? [original] : [original] },
                tabs: { _, _ in [.init(handle: 20, title: "swapnil-pr-review", selected: selected)] },
                selectedSessionMatches: { _ in false },
                raise: { _ in XCTAssertFalse(raised); raised = true },
                isFocused: { $0 == original.handle },
                select: { _, _, stillBound in
                    guard stillBound() else { return false }
                    selections += 1
                    selected = true
                    return true
                },
                wait: { check in (0..<3).contains { _ in check() } },
                focusComposer: { _, stillSelected in stillSelected() }
            )
            let reply = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
            if let reason = scenario.failure {
                guard case .error(_, _, _, let actual, _, _, _, _, _) = reply else { return XCTFail("Expected rejection") }
                XCTAssertEqual(actual, reason)
                XCTAssertEqual(selections, 0)
            } else {
                guard case .accepted = reply else { return XCTFail("The original window returned with the exact tab: \(reply)") }
                XCTAssertEqual(selections, 1)
            }
        }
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
        var environment = NativeCursorClaudeTabController.Environment(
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

        // One attempt at a time: each check below is what a single attempt decides.
        environment.attempts = 1

        func rejectionReason() -> String? {
            let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
            guard case .error(_, _, _, let reason, _, _, _, _, _) = response else {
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
        // A reorder moves the same bound tab element; it is still the target.
        selected = false
        reordersOnRaise = true
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(actions, [20, 20, 20, 20])
        XCTAssertEqual(composerFocus, [2, 2, 2, 2, 2])

        reordersOnRaise = false
        reordered = false
        selected = false
        loseFocusAfterClick = true
        XCTAssertEqual(rejectionReason(), "cursor_window_focus_lost")
        XCTAssertEqual(actions, [20, 20, 20, 20, 20])
        XCTAssertEqual(composerFocus, [2, 2, 2, 2, 2])

        workerMatches = false
        XCTAssertEqual(rejectionReason(), "cursor_worker_changed")
        XCTAssertEqual(actions, [20, 20, 20, 20, 20])
    }

    private func codesTarget() throws -> NativeHelperCursorClaudeTabTarget {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":0,"count":1,"title":"ibm-support"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else { throw XCTSkip("Expected focus request") }
        return target
    }

    /// A swapped-out Cursor can fail AXTitle reads for longer than the ordinary
    /// 0.4 s wait. An unread title is missing evidence, not a different workspace.
    func testWaitsPastUnreadableWindowTitlesInsteadOfReportingAWorkspaceMismatch() throws {
        let target = try codesTarget()
        let cannotComplete = Int32(-25204)
        var reads = 0
        var unreadableReads = 6
        var selected = false
        func environment(windowWait: Int?) -> NativeCursorClaudeTabController.Environment {
            var environment = NativeCursorClaudeTabController.Environment(
                workerMatches: { true },
                windows: {
                    reads += 1
                    if unreadableReads > 0 {
                        unreadableReads -= 1
                        return [.init(handle: 1, title: "", document: nil, titleError: cannotComplete),
                                .init(handle: 2, title: "cc-av — Gizmo", document: nil)]
                    }
                    return [.init(handle: 1, title: "ibm-support — Codes", document: nil),
                            .init(handle: 2, title: "cc-av — Gizmo", document: nil)]
                },
                tabs: { window, _ in window == 1 ? [.init(handle: 10, title: "ibm-support", selected: selected)] : [] },
                selectedSessionMatches: { _ in false }, raise: { _ in }, isFocused: { _ in true },
                select: { _, _, stillBound in selected = stillBound(); return selected },
                wait: { check in (0..<4).contains { _ in check() } },
                focusComposer: { _, stillSelected in stillSelected() }
            )
            if let windowWait { environment.waitForWindows = { check in (0..<windowWait).contains { _ in check() } } }
            return environment
        }

        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment(windowWait: 10)))
        XCTAssertTrue(selected)

        // Cursor never answers: report that instead of a workspace mismatch, with bounded evidence.
        reads = 0
        unreadableReads = .max
        selected = false
        let reply = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target,
                                                                  environment: environment(windowWait: 10))
        guard case .error(_, _, let message, let reason, _, let evidence, _, _, _) = reply else {
            return XCTFail("An unreadable Cursor window cannot be acknowledged")
        }
        XCTAssertEqual(reason, "cursor_window_unreadable")
        XCTAssertEqual(message, "Cursor didn’t respond in time. Try again in a moment.")
        XCTAssertFalse(selected)
        XCTAssertEqual(reads, 14)
        XCTAssertEqual(evidence?.verificationStage, .initialBinding)
        XCTAssertEqual(evidence?.windowReads, 14)
        XCTAssertNil(evidence?.windowListError)
        XCTAssertEqual(evidence?.windows, [
            .init(titleError: -25204, titleLength: 0, hasWorkspaceName: false, titleMatches: false),
            .init(titleError: nil, titleLength: 13, hasWorkspaceName: false, titleMatches: false),
        ])
        let wire = String(decoding: try reply.encoded(), as: UTF8.self)
        XCTAssertTrue(wire.contains(#""windowEvidence":{"#), wire)
        XCTAssertFalse(wire.contains("Gizmo"), wire)
        XCTAssertFalse(wire.contains("Codes"), wire)
    }

    func testAReadableNonMatchingTitleStillFailsAfterTheOrdinaryWaitWithEvidence() throws {
        let target = try codesTarget()
        var reads = 0
        var environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { reads += 1; return [.init(handle: 1, title: "Codes-archive — Other", document: nil)] },
            tabs: { _, _ in [] }, selectedSessionMatches: { _ in false },
            raise: { _ in XCTFail("A failed binding cannot raise a window") }, isFocused: { _ in false },
            select: { _, _, _ in false }, wait: { check in (0..<4).contains { _ in check() } },
            focusComposer: { _, _ in false }
        )
        environment.waitForWindows = { _ in XCTFail("A readable mismatch is not missing evidence"); return false }
        let reply = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
        guard case .error(_, _, _, let reason, _, let evidence, _, _, _) = reply else { return XCTFail("Expected a mismatch") }
        XCTAssertEqual(reason, "cursor_workspace_title_mismatch")
        XCTAssertEqual(reads, 4)
        XCTAssertEqual(evidence?.windows, [.init(titleError: nil, titleLength: 21, hasWorkspaceName: true, titleMatches: false)])
    }

    func testWaitsPastAnUnreadableWindowListAndReportsItsAccessibilityError() throws {
        let target = try codesTarget()
        var listError: Int32? = -25204
        var environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true }, windows: { [] }, tabs: { _, _ in [] }, selectedSessionMatches: { _ in false },
            raise: { _ in }, isFocused: { _ in false }, select: { _, _, _ in false },
            wait: { check in (0..<4).contains { _ in check() } }, focusComposer: { _, _ in false }
        )
        environment.windowListError = { listError }
        var extendedReads = 0
        environment.waitForWindows = { check in (0..<3).contains { _ in extendedReads += 1; return check() } }
        let reply = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
        guard case .error(_, _, _, let reason, _, let evidence, _, _, _) = reply else { return XCTFail("Expected a failure") }
        XCTAssertEqual(reason, "cursor_window_unreadable")
        XCTAssertEqual(extendedReads, 3)
        XCTAssertEqual(evidence?.windowListError, -25204)
        XCTAssertEqual(evidence?.windows, [])

        // A readable, empty window list is a missing window, reported after the ordinary wait.
        listError = nil
        extendedReads = 0
        let missing = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
        guard case .error(_, _, _, let missingReason, _, _, _, _, _) = missing else { return XCTFail("Expected a failure") }
        XCTAssertEqual(missingReason, "cursor_window_missing")
        XCTAssertEqual(extendedReads, 0)
    }

    func testRevalidationWaitsPastUnreadableTitlesAfterRaisingTheWindow() throws {
        let target = try codesTarget()
        var raised = false
        var unreadableAfterRaise = 5
        var selected = false
        var environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: {
                if raised, unreadableAfterRaise > 0 {
                    unreadableAfterRaise -= 1
                    return [.init(handle: 1, title: "", document: nil, titleError: -25204)]
                }
                return [.init(handle: 1, title: "ibm-support — Codes", document: nil)]
            },
            tabs: { _, _ in [.init(handle: 10, title: "ibm-support", selected: selected)] },
            selectedSessionMatches: { _ in false }, raise: { _ in raised = true }, isFocused: { _ in raised },
            select: { _, _, stillBound in selected = stillBound(); return selected },
            wait: { check in (0..<4).contains { _ in check() } },
            focusComposer: { _, stillSelected in stillSelected() }
        )
        environment.waitForWindows = { check in (0..<10).contains { _ in check() } }
        XCTAssertTrue(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertTrue(selected)
        XCTAssertEqual(unreadableAfterRaise, 0)
    }

    private func aifOnCallTarget() throws -> NativeHelperCursorClaudeTabTarget {
        let request = try NativeHelperRequest.decode(Data("""
        {"version":1,"id":"focus","method":"focus_cursor_claude_tab","params":{"target":{
          "pid":7,"workerPID":42,"processStartToken":"fixture","sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "cwd":"/fixture/Codes","workspace":"/fixture/Codes","group":1,"index":0,"count":2,"title":"aif-on-call"
        }}}
        """.utf8))
        guard case .focusCursorClaudeTab(_, let target) = request else { throw XCTSkip("Expected a tab request") }
        return target
    }

    /// Cursor can answer a tab-strip read with too little just after its window is raised.
    private func raisedWindowEnvironment(incompleteReads: Set<Int>, failure: NativeCursorClaudeTabController.Failure,
                                         selected: @escaping () -> Bool, select: @escaping () -> Void)
        -> NativeCursorClaudeTabController.Environment {
        var focusedWindow: Int?
        var readsAfterRaise = 0
        var lastReadIncomplete = false
        return .init(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Codes", document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in
                if focusedWindow != nil { readsAfterRaise += 1 }
                lastReadIncomplete = focusedWindow != nil && incompleteReads.contains(readsAfterRaise)
                return lastReadIncomplete ? [] : [
                    .init(handle: 20, title: "ibm-support", selected: !selected()),
                    .init(handle: 21, title: "aif-on-call", selected: selected()),
                ]
            },
            selectedSessionMatches: { _ in selected() },
            raise: { focusedWindow = $0 }, isFocused: { focusedWindow == $0 },
            select: { _, handle, stillBound in
                guard handle == 21, stillBound() else { return false }
                select()
                return true
            },
            wait: { check in (0..<4).contains { _ in check() } },
            focusComposer: { _, stillBound in stillBound() },
            tabReadFailure: { _ in lastReadIncomplete ? failure : nil }
        )
    }

    func testWaitsForATabStripThatIsIncompleteJustAfterRaisingTheWindow() throws {
        let target = try aifOnCallTarget()
        // Read 1 after the raise is the revalidation; read 2 is the bound tab's first readback.
        for (incompleteRead, failure) in [(1, NativeCursorClaudeTabController.Failure.tabGroupMissing),
                                          (2, .tabGroupMissing), (1, .tabChildrenInvalid), (1, .tabTitleMissing),
                                          (1, .tabScanDeadline)] {
            var selected = false
            let environment = raisedWindowEnvironment(incompleteReads: [incompleteRead], failure: failure,
                                                      selected: { selected }, select: { selected = true })
            let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
            guard case .accepted = response else {
                return XCTFail("Read \(incompleteRead) reporting \(failure.reason) should be retried, got \(response)")
            }
            XCTAssertTrue(selected)
        }
    }

    func testReportsTitleFreeTabStripEvidenceWhenTheStripStaysIncomplete() throws {
        let target = try aifOnCallTarget()
        var selected = false
        var environment = raisedWindowEnvironment(incompleteReads: Set(1...20), failure: .tabGroupMissing,
                                                  selected: { selected }, select: { selected = true })
        let read = NativeCursorClaudeTabController.TabStripRead(
            groupCount: 1,
            groups: [.init(children: 14, nonTabs: 0, unlabeled: 1, withoutGroup: 0, otherGroup: 0, titleMatches: 1)],
            readErrors: [-25204: 1], reusedBinding: true)
        environment.tabStripRead = { $0 == 2 ? read : nil }
        environment.attempts = 1

        let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
        guard case .error(_, _, _, let reason, _, _, let tabHit, let strip, _) = response, let strip else {
            return XCTFail("Expected a failure with tab-strip evidence, got \(response)")
        }
        XCTAssertEqual(reason, "cursor_tab_group_missing")
        XCTAssertNil(tabHit)
        XCTAssertFalse(selected)
        XCTAssertEqual(strip.stage, .revalidation)
        XCTAssertEqual(strip.reads, 5) // one initial binding read and four revalidation reads
        XCTAssertTrue(strip.reusedBinding)
        XCTAssertEqual(strip.groupCount, 1)
        XCTAssertEqual(strip.groups, read.groups)
        XCTAssertEqual(strip.readErrors, [.init(code: -25204, count: 1)])
    }

    /// Each transient failure seen in the field (Nov 18) clears on a fresh attempt:
    /// a dropped Space key, keyboard focus that did not land, a raise that did not
    /// take, focus lost after the click, and an incomplete tab strip.
    func testRetriesTheWholeFocusAfterATransientCursorFailure() throws {
        let target = try aifOnCallTarget()
        enum Glitch: CaseIterable { case droppedKey, keyboardFocus, raise, focusLostAfterClick, tabStrip }
        for glitch in Glitch.allCases {
            var selected = false
            var focusedWindow: Int?
            var raises = 0
            var clicks = 0
            var pauses = 0
            var stripMissing = glitch == .tabStrip
            var environment = NativeCursorClaudeTabController.Environment(
                workerMatches: { true },
                windows: { [.init(handle: 2, title: "Codes", document: "/fixture/Codes/main.py")] },
                tabs: { _, _ in stripMissing ? [] : [
                    .init(handle: 20, title: "ibm-support", selected: !selected),
                    .init(handle: 21, title: "aif-on-call", selected: selected),
                ] },
                selectedSessionMatches: { _ in selected },
                raise: { window in
                    raises += 1
                    focusedWindow = glitch == .raise && raises == 1 ? nil : window
                },
                isFocused: { focusedWindow == $0 },
                select: { _, handle, stillBound in
                    guard handle == 21, stillBound() else { return false }
                    clicks += 1
                    if clicks == 1 {
                        switch glitch {
                        case .droppedKey: return true // posted, but Cursor never selects the tab
                        case .keyboardFocus: return false // AXFocused never reached the tab control
                        case .focusLostAfterClick:
                            focusedWindow = nil
                            return true
                        case .raise, .tabStrip: break
                        }
                    }
                    selected = true
                    return true
                },
                wait: { check in (0..<4).contains { _ in check() } },
                focusComposer: { _, stillBound in stillBound() },
                tabReadFailure: { _ in stripMissing ? .tabGroupMissing : nil }
            )
            environment.retryPause = {
                pauses += 1
                stripMissing = false
            }
            let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
            guard case .accepted(_, let retriedAfter) = response else {
                return XCTFail("\(glitch) should clear on a fresh attempt, got \(response)")
            }
            XCTAssertTrue(selected, "\(glitch)")
            XCTAssertEqual(pauses, 1, "\(glitch)")
            XCTAssertEqual(retriedAfter.count, 1, "\(glitch)")
        }
    }

    func testStopsRetryingAfterTheAttemptLimitAndReportsEveryEarlierReason() throws {
        let target = try aifOnCallTarget()
        var focusedWindow: Int?
        var clicks = 0
        var environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { true },
            windows: { [.init(handle: 2, title: "Codes", document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in [.init(handle: 21, title: "aif-on-call", selected: false)] },
            selectedSessionMatches: { _ in false },
            raise: { focusedWindow = $0 }, isFocused: { focusedWindow == $0 },
            select: { _, _, _ in clicks += 1; return true },
            wait: { check in check() },
            focusComposer: { _, _ in true }
        )
        environment.retryPause = {}
        let response = NativeCursorClaudeTabController.focusResponse(id: "focus", target: target, environment: environment)
        guard case .error(_, _, let message, let reason, _, _, _, _, let retriedAfter) = response else {
            return XCTFail("A tab Cursor never selects must still fail closed, got \(response)")
        }
        XCTAssertEqual(reason, "cursor_selection_unconfirmed")
        XCTAssertTrue(message.contains("couldn’t verify selection"))
        XCTAssertEqual(retriedAfter, ["cursor_selection_unconfirmed", "cursor_selection_unconfirmed"])
        XCTAssertEqual(clicks, 3)
    }

    func testDoesNotRetryWhenTheTargetIsWrongRatherThanSlow() throws {
        let target = try aifOnCallTarget()
        var pauses = 0
        var focusedWindow: Int?
        var environment = NativeCursorClaudeTabController.Environment(
            workerMatches: { false },
            windows: { [.init(handle: 2, title: "Codes", document: "/fixture/Codes/main.py")] },
            tabs: { _, _ in [.init(handle: 21, title: "aif-on-call", selected: false)] },
            selectedSessionMatches: { _ in false },
            raise: { focusedWindow = $0 }, isFocused: { focusedWindow == $0 },
            select: { _, _, _ in XCTFail("A changed worker must not be clicked"); return false },
            wait: { check in check() },
            focusComposer: { _, _ in true }
        )
        environment.retryPause = { pauses += 1 }
        XCTAssertFalse(NativeCursorClaudeTabController.focus(target, environment: environment))
        XCTAssertEqual(pauses, 0)
    }
}
