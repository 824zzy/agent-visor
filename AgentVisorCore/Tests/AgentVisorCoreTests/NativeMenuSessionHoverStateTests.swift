import XCTest
@testable import AgentVisorCore

final class NativeMenuSessionHoverStateTests: XCTestCase {
    func testShowsSourceAndProfileAtTheTopOfTheExistingHoverDetails() throws {
        let json = #"{"version":1,"id":"hover-source","method":"present_pills","params":{"pills":[{"id":"paseo-work","title":"Copilot work","phase":"working","priority":0,"accessibilityLabel":"Copilot work, in progress","inspector":{"status":"Working","runtimeItems":["Claude Code · Paseo"],"detailRows":[{"label":"Profile","value":"claude-copilot"}],"projectPath":"~/Codes","activityAt":"2026-10-12T21:00:00.000Z"}}]}}"#
        let request = try NativeHelperRequest.decode(Data(json.utf8))
        guard case .presentPills(_, let pills, _, _, _, _, _, _, _, _) = request else {
            return XCTFail("Expected a pill presentation")
        }
        let pill = try XCTUnwrap(pills.first)
        var state = NativeMenuSessionHoverState()
        state.pointerEntered(pill.id, at: 10)
        let date = try XCTUnwrap(NativeHelperTimestamp.parse("2026-10-12T21:00:12.000Z"))
        let presentation = try XCTUnwrap(state.presentation(pills: [pill.id: pill], at: 10.35, date: date))

        XCTAssertEqual(presentation.title, "Copilot work")
        XCTAssertEqual(presentation.phase, .working)
        XCTAssertEqual(presentation.rows, [
            .init(label: "Source", value: "Claude Code · Paseo"),
            .init(label: "Profile", value: "claude-copilot"),
            .init(label: "Project", value: "~/Codes"),
            .init(label: "Activity", value: "12s ago"),
        ])
    }

    func testShowsSessionDetailsAfterDelayAndDismissesOnExit() {
        let pill = NativeHelperPill(
            id: "session-1",
            title: "Review migration",
            subtitle: "Ready to continue",
            source: "Pi",
            project: "agent-visor",
            owner: "Ghostty",
            phase: .ready,
            priority: 0,
            accessibilityLabel: "Review migration, ready"
        )
        var state = NativeMenuSessionHoverState()

        state.pointerEntered("session-1", at: 10)
        XCTAssertNil(state.presentation(pills: ["session-1": pill], at: 10.34))
        XCTAssertEqual(
            state.presentation(pills: ["session-1": pill], at: 10.35),
            NativeMenuSessionDetailPresentation(
                id: "session-1",
                title: "Review migration",
                status: "Ready",
                phase: .ready,
                rows: [
                    .init(label: "Source", value: "Pi"),
                    .init(label: "Project", value: "agent-visor"),
                    .init(label: "Opens in", value: "Ghostty"),
                ]
            )
        )

        state.pointerExited("session-1")
        XCTAssertNil(state.presentation(pills: ["session-1": pill], at: 11))
    }

    func testLegacyHoverWithoutInspectorUsesSharedLifecycleStatus() {
        let pill = NativeHelperPill(
            id: "legacy-ready",
            title: "Review migration",
            subtitle: "Ready to continue",
            source: "Pi",
            project: "agent-visor",
            owner: "Ghostty",
            phase: .ready,
            priority: 0,
            accessibilityLabel: "Review migration, Ready, Pi, agent-visor"
        )
        var state = NativeMenuSessionHoverState()

        state.pointerEntered(pill.id, at: 10)

        XCTAssertEqual(
            state.presentation(pills: [pill.id: pill], at: 10.35)?.status,
            "Ready"
        )
    }

    func testPresentsEveryAvailableSwiftInspectorElement() throws {
        let inspector = NativeHelperSessionInspector(
            status: "Ready",
            runtimeItems: ["Pi · Ghostty", "Claude Sonnet 4"],
            detailRows: [.init(label: "Reasoning", value: "High")],
            projectPath: "~/Codes/agent-visor",
            activityAt: "2026-08-22T21:02:18.000Z",
            context: .init(usedLabel: "84k", windowLabel: "200k", percentage: 42)
        )
        let pill = NativeHelperPill(
            id: "session-1",
            title: "Review migration",
            inspector: inspector,
            phase: .ready,
            priority: 0,
            accessibilityLabel: "Review migration, ready"
        )
        var state = NativeMenuSessionHoverState()
        state.pointerEntered("session-1", at: 10)
        let date = try XCTUnwrap(
            NativeHelperTimestamp.parse("2026-08-22T21:02:30.000Z")
        )

        XCTAssertEqual(
            state.presentation(
                pills: ["session-1": pill],
                at: 10.35,
                date: date,
                shortcutLabel: "⌥⌘3"
            ),
            NativeMenuSessionDetailPresentation(
                id: "session-1",
                title: "Review migration",
                status: "Ready",
                phase: .ready,
                rows: [
                    .init(label: "Source", value: "Pi · Ghostty · Claude Sonnet 4"),
                    .init(label: "Reasoning", value: "High"),
                    .init(label: "Project", value: "~/Codes/agent-visor"),
                    .init(label: "Activity", value: "12s ago"),
                ],
                context: .init(usedLabel: "84k", windowLabel: "200k", percentage: 42),
                shortcutLabel: "⌥⌘3"
            )
        )
    }

    func testHoverUsesExplicitLifecycleStatusInsteadOfLegacyInspectorCopy() throws {
        let json = #"{"id":"unknown","title":"Unverified","phase":"ready","priority":0,"accessibilityLabel":"Unverified, Status unavailable","lifecycleStatus":"unavailable","inspector":{"status":"Recent","runtimeItems":["Claude Code"],"detailRows":[],"projectPath":"~/Codes","activityAt":"2026-10-21T18:00:00.000Z"}}"#
        let pill = try JSONDecoder().decode(NativeHelperPill.self, from: Data(json.utf8))
        var state = NativeMenuSessionHoverState()
        state.pointerEntered(pill.id, at: 10)

        let presentation = state.presentation(pills: [pill.id: pill], at: 10.35)
        XCTAssertEqual(presentation?.status, "Status unavailable")
        XCTAssertEqual(presentation?.phase, .history)
    }

    func testOmitsProjectRowWhenInspectorProjectPathIsNilAndPreservesMultiFolderDetails() throws {
        let json = #"{"version":1,"id":"hover-optional-project","method":"present_pills","params":{"pills":[{"id":"ag-personal","title":"Weekend trip ideas","source":"Antigravity","owner":"Antigravity","phase":"ready","priority":0,"accessibilityLabel":"Weekend trip ideas, Ready, Antigravity","inspector":{"status":"Ready","runtimeItems":["Antigravity"],"detailRows":[],"activityAt":"2026-10-12T21:00:00.000Z"}},{"id":"ag-multi","title":"Cross-repo refactor","source":"Antigravity","project":"agent-visor +1","owner":"Antigravity","phase":"working","backgroundAgentCount":2,"priority":1,"accessibilityLabel":"Cross-repo refactor, Working, 2 agents running, Antigravity, agent-visor +1","inspector":{"status":"Working","runtimeItems":["Antigravity"],"detailRows":[{"label":"Agents","value":"2 running · explorer"}],"projectPath":"~/Codes/agent-visor","activityAt":"2026-10-12T21:00:00.000Z"}}]}}"#
        let request = try NativeHelperRequest.decode(Data(json.utf8))
        guard case .presentPills(_, let pills, _, _, _, _, _, _, _, _) = request else {
            return XCTFail("Expected a pill presentation")
        }
        let pillsByID = Dictionary(uniqueKeysWithValues: pills.map { ($0.id, $0) })
        let date = try XCTUnwrap(NativeHelperTimestamp.parse("2026-10-12T21:00:12.000Z"))
        var state = NativeMenuSessionHoverState()

        state.pointerEntered("ag-personal", at: 10)
        let personal = try XCTUnwrap(state.presentation(pills: pillsByID, at: 10.35, date: date))
        XCTAssertEqual(personal.rows, [
            .init(label: "Source", value: "Antigravity"),
            .init(label: "Activity", value: "12s ago"),
        ])

        state.pointerEntered("ag-multi", at: 20)
        let multi = try XCTUnwrap(state.presentation(pills: pillsByID, at: 20.35, date: date))
        XCTAssertEqual(multi.rows, [
            .init(label: "Source", value: "Antigravity"),
            .init(label: "Agents", value: "2 running · explorer"),
            .init(label: "Project", value: "~/Codes/agent-visor"),
            .init(label: "Activity", value: "12s ago"),
        ])
    }

    func testResolvesSharedTwoDotPresentationWhileKeepingCanonicalStatusAndCapsulePhase() throws {
        let json = #"{"version":1,"id":"hover-two-dot","method":"present_pills","params":{"pills":[{"id":"ag-main-ready","title":"Waiting on subagents","source":"Antigravity","owner":"Antigravity","phase":"working","lifecycleStatus":"working","backgroundAgentCount":2,"mainAgentReady":true,"priority":0,"accessibilityLabel":"Waiting on subagents, Working, Main ready, 2 agents running, Antigravity","inspector":{"status":"Working","runtimeItems":["Antigravity"],"detailRows":[{"label":"Agents","value":"Main ready · 2 running · explorer"}],"activityAt":"2026-10-12T21:00:00.000Z"}},{"id":"ag-main-busy","title":"Both busy","source":"Antigravity","owner":"Antigravity","phase":"working","lifecycleStatus":"working","backgroundAgentCount":1,"mainAgentReady":false,"priority":1,"accessibilityLabel":"Both busy, Working, 1 agent running, Antigravity","inspector":{"status":"Working","runtimeItems":["Antigravity"],"detailRows":[{"label":"Agents","value":"1 running · coder"}],"activityAt":"2026-10-12T21:00:00.000Z"}},{"id":"ag-needs-you","title":"Answer needed","source":"Antigravity","owner":"Antigravity","phase":"needs_you","lifecycleStatus":"needs_you","backgroundAgentCount":1,"priority":2,"accessibilityLabel":"Answer needed, Needs you, 1 agent running, Antigravity","inspector":{"status":"Needs you","runtimeItems":["Antigravity"],"detailRows":[{"label":"Agents","value":"1 running · explorer"}],"activityAt":"2026-10-12T21:00:00.000Z"}},{"id":"ag-single","title":"Plain working","source":"Antigravity","owner":"Antigravity","phase":"working","lifecycleStatus":"working","priority":3,"accessibilityLabel":"Plain working, Working, Antigravity","inspector":{"status":"Working","runtimeItems":["Antigravity"],"detailRows":[],"activityAt":"2026-10-12T21:00:00.000Z"}},{"id":"legacy-main-ready","title":"Legacy hover","source":"Claude Code","owner":"Ghostty","phase":"working","lifecycleStatus":"working","backgroundAgentCount":2,"mainAgentReady":true,"priority":4,"accessibilityLabel":"Legacy hover, Working, Main ready, 2 agents running, Claude Code"}]}}"#
        let request = try NativeHelperRequest.decode(Data(json.utf8))
        guard case .presentPills(_, let pills, _, _, _, _, _, _, _, _) = request else {
            return XCTFail("Expected a pill presentation")
        }
        let pillsByID = Dictionary(uniqueKeysWithValues: pills.map { ($0.id, $0) })
        let date = try XCTUnwrap(NativeHelperTimestamp.parse("2026-10-12T21:00:12.000Z"))
        var state = NativeMenuSessionHoverState()

        state.pointerEntered("ag-main-ready", at: 10)
        let mainReady = try XCTUnwrap(state.presentation(pills: pillsByID, at: 10.35, date: date))
        XCTAssertEqual(mainReady.status, "Working")
        XCTAssertEqual(mainReady.phase, .working)
        XCTAssertEqual(
            mainReady.dotPresentation,
            NativeMenuStatusDotPresentation(primaryTone: .ready, satelliteTone: .working)
        )
        XCTAssertTrue(mainReady.rows.contains(.init(label: "Agents", value: "Main ready · 2 running · explorer")))

        state.pointerEntered("ag-main-busy", at: 20)
        let mainBusy = try XCTUnwrap(state.presentation(pills: pillsByID, at: 20.35, date: date))
        XCTAssertEqual(mainBusy.status, "Working")
        XCTAssertEqual(mainBusy.phase, .working)
        XCTAssertEqual(
            mainBusy.dotPresentation,
            NativeMenuStatusDotPresentation(primaryTone: .working, satelliteTone: .working)
        )
        XCTAssertTrue(mainBusy.rows.contains(.init(label: "Agents", value: "1 running · coder")))

        state.pointerEntered("ag-needs-you", at: 30)
        let needsYou = try XCTUnwrap(state.presentation(pills: pillsByID, at: 30.35, date: date))
        XCTAssertEqual(needsYou.status, "Needs you")
        XCTAssertEqual(needsYou.phase, .needsYou)
        XCTAssertEqual(
            needsYou.dotPresentation,
            NativeMenuStatusDotPresentation(primaryTone: .needsYou, satelliteTone: .working)
        )

        state.pointerEntered("ag-single", at: 40)
        let single = try XCTUnwrap(state.presentation(pills: pillsByID, at: 40.35, date: date))
        XCTAssertEqual(single.status, "Working")
        XCTAssertEqual(single.phase, .working)
        XCTAssertEqual(
            single.dotPresentation,
            NativeMenuStatusDotPresentation(primaryTone: .working, satelliteTone: nil)
        )

        state.pointerEntered("legacy-main-ready", at: 50)
        let legacy = try XCTUnwrap(state.presentation(pills: pillsByID, at: 50.35, date: date))
        XCTAssertEqual(legacy.status, "Working")
        XCTAssertEqual(legacy.phase, .working)
        XCTAssertEqual(
            legacy.dotPresentation,
            NativeMenuStatusDotPresentation(primaryTone: .ready, satelliteTone: .working)
        )
    }
}
