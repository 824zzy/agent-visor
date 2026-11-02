import AgentVisorCore
import AppKit
import CoreGraphics
import Darwin
import Foundation
import XCTest
@testable import AgentVisorNativeHelper

/// Exercises the real fixture Codex rollout watcher -> SessionRepository ->
/// menuPresentation -> native-helper request -> NativeMenuController path.
/// The bridge uses synthetic process/database identities and a temporary
/// rollout only; it never reads or changes a live provider or terminal.
@MainActor
final class NativeCodexSourceToFrameTimingTests: XCTestCase {
    func testCodexCLIReachesExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "cli")
    }

    func testCodexDesktopReachesExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "desktop")
    }

    func testClaudeDirectHooksReachExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "claude-direct")
    }

    func testClaudeMetadataReachesExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "claude-metadata")
    }

    func testClaudeDesktopReachesExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "claude-gui")
    }

    func testClaudeBackgroundReachesExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "claude-background")
    }

    func testPaseoClaudeReachesExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "paseo-claude")
    }

    func testPaseoCopilotReachesExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "paseo-copilot")
    }

    func testPiHooksReachExpectedNativeFramesAcrossStartAndFinishCohorts() async throws {
        try await runLifecycle(frontend: "pi")
    }

    func testPackagedCandidateSourceToVisibleFrames() async throws {
        guard let app = ProcessInfo.processInfo.environment["AV_FRESHNESS_PACKAGED_APP"], app.hasPrefix("/") else {
            throw XCTSkip("Set AV_FRESHNESS_PACKAGED_APP to an isolated candidate; the installed app is never used.")
        }
        if let hold = ProcessInfo.processInfo.environment["AV_FRESHNESS_PACKAGED_HOLD"] {
            guard ["hover", "press", "shortcut", "popover"].contains(hold) else {
                return XCTFail("Unknown diagnostic interaction hold")
            }
            try await runPackagedLifecycle(frontend: "claude-metadata", interaction: hold)
            return
        }
        for source in ["cli", "codex-hook", "desktop", "claude-direct", "claude-metadata", "claude-gui", "claude-gui-native", "claude-background",
                       "paseo-claude", "paseo-copilot", "paseo-legacy-claude", "paseo-legacy-copilot", "pi", "auggie"] {
            try await runPackagedLifecycle(frontend: source)
        }
        for hold in ["hover", "press", "shortcut", "popover"] {
            try await runPackagedLifecycle(frontend: "claude-metadata", interaction: hold)
        }
    }

    private func runPackagedLifecycle(frontend: String, interaction: String? = nil) async throws {
        guard CGPreflightScreenCaptureAccess() else { throw XCTSkip("Screen capture is not already authorized.") }
        let repositoryRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("av-packaged-freshness-\(UUID())")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let bridge = try FixtureNativeSourceBridge(script: repositoryRoot.appendingPathComponent("scripts/native-freshness-fixture.mjs"),
            root: root, frontend: frontend, interaction: interaction, packaged: true)
        addTeardownBlock { @MainActor in await bridge.stop(); try? FileManager.default.removeItem(at: root) }
        let initial = try await bridge.waitForReady()
        let windowID = try XCTUnwrap(initial.fixtureWindowID)
        let pid = try XCTUnwrap(initial.fixtureOwnerPID)
        try await waitUntil(label: "owned \(frontend) helper baseline window \(windowID) pid \(pid)", timeout: 3) {
            guard let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowID) as? [[String: Any]] else { return false }
            return info.first?[kCGWindowOwnerPID as String] as? pid_t == pid
                && info.first?[kCGWindowIsOnscreen as String] as? Bool == true
        }
        let witness = NativeOnScreenFrameWitness(fixtureWindowID: windowID, ownerPID: pid)
        var frames: [(NativeRenderedPhaseMarker?, UInt64, UInt64)] = []
        witness.onFrame = { phase, fingerprint, ticks in frames.append((phase, fingerprint, ticks)) }
        addTeardownBlock { @MainActor in await witness.stop() }
        try await witness.start()
        try await waitUntil(label: "packaged \(frontend) Ready baseline", timeout: 3) {
            witness.isPrimed && witness.latestPhaseMarker == .ready
        }
        let baselineBounds = fixtureWindowBounds(windowID)
        var starts: [UInt64] = []
        var finishes: [UInt64] = []
        // A short scheduling disturbance can dominate a 20-sample cohort.
        // Keep every sample and the same strict 95%/50ms acceptance boundary.
        let sampleCount = 100
        for index in 0..<sampleCount {
            var startReceipt: NativeOnScreenFrameReceipt?
            witness.onReceipt = { startReceipt = $0 }
            let start = try await bridge.send(phase: "working", revision: "packaged-\(index)-start", beforeWrite: { ticks in
                witness.beginPresentation(revision: "\(index)-start", expectedPhaseMarker: .working, sourceEvidenceAtMachTicks: ticks)
            })
            try await waitUntil(label: "packaged \(frontend) start frame", timeout: 2) { startReceipt != nil }
            let started = try XCTUnwrap(startReceipt)
            XCTAssertTrue(started.provesOnScreenCompositor)
            XCTAssertEqual(started.windowID, windowID)
            starts.append(try XCTUnwrap(started.elapsedNanoseconds))
            assertVisibleTransition(frames, sourceEvidenceAtMachTicks: start.matched.sourceEvidenceAtMachTicks,
                receiptDisplayTimeMachTicks: started.displayTimeMachTicks, expected: .working, label: "packaged start")
            let progress = try await bridge.send(phase: "progress", revision: "packaged-\(index)-progress")
            XCTAssertEqual(progress.matched.phase, "working")
            var finishReceipt: NativeOnScreenFrameReceipt?
            witness.onReceipt = { finishReceipt = $0 }
            let finish = try await bridge.send(phase: "ready", revision: "packaged-\(index)-finish", beforeWrite: { ticks in
                witness.beginPresentation(revision: "\(index)-finish", expectedPhaseMarker: .ready, sourceEvidenceAtMachTicks: ticks)
            })
            try await waitUntil(label: "packaged \(frontend) finish frame", timeout: 2) { finishReceipt != nil }
            let finished = try XCTUnwrap(finishReceipt)
            XCTAssertEqual(finished.windowID, windowID)
            finishes.append(try XCTUnwrap(finished.elapsedNanoseconds))
            assertNoFrame(frames, phase: .ready, afterDisplayTimeMachTicks: started.displayTimeMachTicks,
                beforeDisplayTimeMachTicks: finish.matched.sourceEvidenceAtMachTicks, label: "packaged ongoing turn")
            assertVisibleTransition(frames, sourceEvidenceAtMachTicks: finish.matched.sourceEvidenceAtMachTicks,
                receiptDisplayTimeMachTicks: finished.displayTimeMachTicks, expected: .ready, label: "packaged finish")
            if let interaction {
                XCTAssertEqual(fixtureWindowBounds(windowID), baselineBounds, "\(interaction) changed the held window frame")
            }
        }
        XCTAssertEqual(starts.count, sampleCount); XCTAssertEqual(finishes.count, sampleCount)
        let label = "packaged \(frontend)" + (interaction.map { " held-\($0)" } ?? "")
        assertP95(starts, label: "\(label) start")
        assertP95(finishes, label: "\(label) finish")
        await witness.stop()
        await bridge.stop()
        try FileManager.default.removeItem(at: root)
    }

    private func fixtureWindowBounds(_ id: CGWindowID) -> CGRect? {
        guard let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]],
              let bounds = rows.first?[kCGWindowBounds as String] as? NSDictionary else { return nil }
        return CGRect(dictionaryRepresentation: bounds)
    }

    private func runLifecycle(frontend: String) async throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw XCTSkip("Screen capture access is not already authorized; this test never requests it.")
        }

        // Keep XCTest's AppKit context accessory-only, matching the helper's
        // nonactivating native-panel environment without activating or
        // focusing any user-facing application.
        let application = NSApplication.shared
        _ = application.setActivationPolicy(.accessory)
        let repositoryRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let fixtureRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("agent-visor-native-freshness-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: fixtureRoot, withIntermediateDirectories: true)
        let bridge = try FixtureNativeSourceBridge(
            script: repositoryRoot.appendingPathComponent("scripts/native-freshness-fixture.mjs"),
            root: fixtureRoot,
            frontend: frontend
        )
        addTeardownBlock { @MainActor in
            await bridge.stop()
            try? FileManager.default.removeItem(at: fixtureRoot)
        }

        guard let visibleFrame = NSScreen.main?.visibleFrame else {
            throw XCTSkip("The fixture needs an on-screen display; this test never creates a headless window.")
        }
        let fixtureFrame = CGRect(
            x: visibleFrame.minX + 80, y: visibleFrame.minY + 80, width: 260, height: 24
        )
        let initial = try await bridge.waitForReady()
        let controller = NativeMenuController(fixtureFrame: fixtureFrame)
        try present(initial, on: controller)

        let panel = try XCTUnwrap(controller.fixtureWindow(for: initial.sessionID))
        panel.displayIfNeeded()
        panel.contentView?.displayIfNeeded()

        let witness = NativeOnScreenFrameWitness(window: panel)
        var frameTrace: [(NativeRenderedPhaseMarker?, UInt64, UInt64)] = []
        witness.onFrame = { phase, fingerprint, displayTimeMachTicks in
            frameTrace.append((phase, fingerprint, displayTimeMachTicks))
        }
        addTeardownBlock { @MainActor in
            await witness.stop()
            panel.orderOut(nil)
            panel.close()
        }
        try await witness.start()
        // The initial controller presentation may have been composed before
        // ScreenCaptureKit became live. Invalidate and display only this
        // owned fixture panel once after capture starts so warmup observes a
        // post-capture AppKit paint. This is outside every timed cohort.
        panel.contentView?.needsLayout = true
        panel.contentView?.layoutSubtreeIfNeeded()
        panel.contentView?.needsDisplay = true
        for view in panel.contentView?.subviews ?? [] {
            view.needsDisplay = true
            view.displayIfNeeded()
        }
        panel.contentView?.displayIfNeeded()
        panel.displayIfNeeded()
        do {
            try await waitUntil(label: "initial ready frame", timeout: 2) {
                if witness.latestPhaseMarker != .ready {
                    // Capture startup can precede the first composed content.
                    // Only warmup repaints this owned panel; timed transitions
                    // still rely entirely on the normal presentation path.
                    panel.contentView?.needsDisplay = true
                    for view in panel.contentView?.subviews ?? [] {
                        view.needsDisplay = true
                        view.displayIfNeeded()
                    }
                    panel.contentView?.displayIfNeeded()
                    panel.displayIfNeeded()
                }
                return witness.isPrimed
                    && witness.latestPhaseMarker == .ready
            }
        } catch {
            throw SourceToFrameTimingError.timedOut(
                "initial ready frame primed=\(witness.isPrimed) phase=\(String(describing: witness.latestPhaseMarker)) "
                + "panel=\(fixturePanelDiagnostics(panel)) "
                + "diagnostics=\(witness.latestMarkerDiagnostics ?? "nil") trace=\(frameTrace) error=\(error)"
            )
        }
        var responses: [FixtureNativeSourceResponse] = [initial]
        var startLatencies: [UInt64] = []
        var finishLatencies: [UInt64] = []
        let cohortCount = 20
        for cohort in 1...cohortCount {
            let startBatch = try await bridge.send(phase: "working", revision: "cohort-\(cohort)-start")
            responses.append(contentsOf: startBatch.emissions)
            assertEmissionPhases(startBatch.emissions, expected: .working, label: "start")
            let startReceipt = try await renderBatch(
                startBatch, expectedPhase: .working, controller: controller, witness: witness,
                predecessor: .ready, bridge: bridge
            )
            assertVisibleTransition(
                frameTrace,
                sourceEvidenceAtMachTicks: startBatch.matched.sourceEvidenceAtMachTicks,
                receiptDisplayTimeMachTicks: startReceipt.displayTimeMachTicks,
                expected: .working,
                label: "\(frontend) cohort \(cohort) start"
            )
            if let elapsed = startReceipt.elapsedNanoseconds { startLatencies.append(elapsed) }

            let progressBatch = try await bridge.send(phase: "progress", revision: "cohort-\(cohort)-progress")
            responses.append(contentsOf: progressBatch.emissions)
            assertEmissionPhases(progressBatch.emissions, expected: .working, label: "progress")
            let progressReceipt = try await renderBatch(
                progressBatch, expectedPhase: .working, controller: controller, witness: witness,
                predecessor: .working, bridge: bridge
            )
            assertVisibleTransition(
                frameTrace,
                sourceEvidenceAtMachTicks: progressBatch.matched.sourceEvidenceAtMachTicks,
                receiptDisplayTimeMachTicks: progressReceipt.displayTimeMachTicks,
                expected: .working,
                label: "\(frontend) cohort \(cohort) progress"
            )

            let finishBatch = try await bridge.send(phase: "ready", revision: "cohort-\(cohort)-finish")
            responses.append(contentsOf: finishBatch.emissions)
            assertEmissionPhases(finishBatch.emissions, expected: .ready, label: "finish")
            assertNoFrame(
                frameTrace,
                phase: .ready,
                afterDisplayTimeMachTicks: startReceipt.displayTimeMachTicks,
                beforeDisplayTimeMachTicks: finishBatch.matched.sourceEvidenceAtMachTicks,
                label: "\(frontend) cohort \(cohort) ready gap after start"
            )
            let finishReceipt = try await renderBatch(
                finishBatch, expectedPhase: .ready, controller: controller, witness: witness,
                predecessor: .working, bridge: bridge
            )
            assertVisibleTransition(
                frameTrace,
                sourceEvidenceAtMachTicks: finishBatch.matched.sourceEvidenceAtMachTicks,
                receiptDisplayTimeMachTicks: finishReceipt.displayTimeMachTicks,
                expected: .ready,
                label: "\(frontend) cohort \(cohort) finish"
            )
            if let elapsed = finishReceipt.elapsedNanoseconds { finishLatencies.append(elapsed) }
        }

        XCTAssertEqual(startLatencies.count, cohortCount, "missing start receipts")
        XCTAssertEqual(finishLatencies.count, cohortCount, "missing finish receipts")
        // Give the readability handler one main-actor turn to deliver any
        // trailing watcher emissions, then render them before asserting that
        // the global emission cursor is fully consumed. This is a delivery
        // drain, not a timing filter or quiet-window acceptance rule.
        await Task.yield()
        let trailing = bridge.takeUndeliveredEmissions()
        responses.append(contentsOf: trailing)
        for emission in trailing {
            guard let expectedPhase = NativeRenderedPhaseMarker(rawValue: emission.phase) else {
                XCTFail("unrecognised trailing phase: \(emission.phase)")
                continue
            }
            _ = try await renderAndReceive(
                emission, expectedPhase: expectedPhase, measureLatency: false,
                controller: controller, witness: witness, panel: panel
            )
        }
        assertP95(startLatencies, label: "\(frontend) start")
        assertP95(finishLatencies, label: "\(frontend) finish")

        XCTAssertFalse(frameTrace.isEmpty, "native frame trace was empty")
        XCTAssertEqual(Set(bridge.emissions.compactMap(\.correlationID)).count, cohortCount * 3,
            "each source append must receive one watcher-backed matched emission")
        XCTAssertGreaterThanOrEqual(bridge.emissions.count, cohortCount * 3,
            "all repository emissions must remain observable")
        XCTAssertEqual(
            bridge.consumedEmissionCount, bridge.emissions.count,
            "every watcher emission must be rendered, including emissions received between commands"
        )
        XCTAssertTrue(responses.dropFirst().allSatisfy { $0.sessionID == initial.sessionID })
        XCTAssertTrue(responses.dropFirst().allSatisfy { $0.pillTitle == initial.pillTitle },
            "source revisions must not be encoded by rewriting the conversation title")
        XCTAssertEqual(Set(responses.map(\.sessionID)).count, 1,
            "native rendering must remain attached to the real source session ID")
    }

    private func assertEmissionPhases(
        _ emissions: [FixtureNativeSourceResponse], expected: NativeRenderedPhaseMarker, label: String
    ) {
        XCTAssertFalse(emissions.isEmpty, "\(label) command produced no repository emissions")
        XCTAssertTrue(
            emissions.allSatisfy { $0.phase == expected.rawValue },
            "\(label) emission trace contained an unexpected phase: \(emissions.map(\.phase))"
        )
    }

    private func assertVisibleTransition(
        _ frames: [(NativeRenderedPhaseMarker?, UInt64, UInt64)],
        sourceEvidenceAtMachTicks: UInt64,
        receiptDisplayTimeMachTicks: UInt64,
        expected: NativeRenderedPhaseMarker,
        label: String
    ) {
        XCTAssertLessThanOrEqual(
            sourceEvidenceAtMachTicks, receiptDisplayTimeMachTicks,
            "\(label) receipt predates its source evidence"
        )
        let interval = frames.filter {
            $0.2 >= sourceEvidenceAtMachTicks && $0.2 <= receiptDisplayTimeMachTicks
        }
        let displayTimes = interval.map { $0.2 }
        XCTAssertEqual(
            displayTimes, displayTimes.sorted(),
            "\(label) frame display times were not ordered: \(displayTimes)"
        )
        XCTAssertTrue(
            interval.contains { $0.0 == expected },
            "\(label) had no expected \(expected.rawValue) frame in interval: \(interval)"
        )
    }

    private func assertNoFrame(
        _ frames: [(NativeRenderedPhaseMarker?, UInt64, UInt64)],
        phase: NativeRenderedPhaseMarker,
        afterDisplayTimeMachTicks: UInt64,
        beforeDisplayTimeMachTicks: UInt64,
        label: String
    ) {
        XCTAssertLessThan(
            afterDisplayTimeMachTicks, beforeDisplayTimeMachTicks,
            "\(label) has no positive display-time interval"
        )
        let interval = frames.filter {
            $0.2 > afterDisplayTimeMachTicks && $0.2 < beforeDisplayTimeMachTicks
        }
        XCTAssertFalse(
            interval.contains { $0.0 == phase },
            "\(label) contained \(phase.rawValue) after the start receipt and before the finish source command: \(interval)"
        )
    }

    private func renderBatch(
        _ batch: FixtureNativeSourceBatch,
        expectedPhase: NativeRenderedPhaseMarker,
        controller: NativeMenuController,
        witness: NativeOnScreenFrameWitness,
        predecessor: NativeRenderedPhaseMarker,
        bridge: FixtureNativeSourceBridge
    ) async throws -> NativeOnScreenFrameReceipt {
        XCTAssertEqual(
            witness.latestPhaseMarker, predecessor,
            "\(expectedPhase.rawValue) transition did not begin from \(predecessor.rawValue)"
        )
        var matchedReceipt: NativeOnScreenFrameReceipt?
        for emission in batch.emissions {
            let receipt = try await renderAndReceive(
                emission,
                expectedPhase: expectedPhase,
                measureLatency: emission.correlationID == batch.matched.correlationID,
                controller: controller,
                witness: witness,
                panel: try XCTUnwrap(controller.fixtureWindow(for: emission.sessionID))
            )
            if emission.correlationID == batch.matched.correlationID { matchedReceipt = receipt }
        }
        bridge.markEmissionsConsumed(batch.emissionEndIndex)
        guard let matchedReceipt else {
            throw SourceToFrameTimingError.timedOut("matched emission was not rendered")
        }
        return matchedReceipt
    }

    private func renderAndReceive(
        _ response: FixtureNativeSourceResponse,
        expectedPhase: NativeRenderedPhaseMarker,
        measureLatency: Bool,
        controller: NativeMenuController,
        witness: NativeOnScreenFrameWitness,
        panel: NSWindow
    ) async throws -> NativeOnScreenFrameReceipt {
        let receiptExpectation = XCTestExpectation(description: "\(response.commandPhase ?? response.phase) visible frame")
        var receipt: NativeOnScreenFrameReceipt?
        witness.onReceipt = { value in receipt = value; receiptExpectation.fulfill() }
        witness.beginPresentation(
            revision: response.revision,
            expectedPhaseMarker: expectedPhase,
            sourceEvidenceAtMachTicks: measureLatency ? response.sourceEvidenceAtMachTicks : nil
        )
        try present(response, on: controller)
        await fulfillment(of: [receiptExpectation], timeout: 2)
        guard let value = receipt else {
            throw SourceToFrameTimingError.timedOut(
                "\(response.commandPhase ?? response.phase) frame phase=\(String(describing: witness.latestPhaseMarker)) "
                    + "diagnostics=\(String(describing: witness.latestMarkerDiagnostics))"
            )
        }
        XCTAssertEqual(value.revision, response.revision)
        XCTAssertEqual(value.phaseMarker, expectedPhase)
        XCTAssertTrue(value.provesOnScreenCompositor)
        XCTAssertEqual(value.windowID, CGWindowID(panel.windowNumber))
        XCTAssertTrue(panel.isVisible, "owned fixture panel is not visible: \(fixturePanelDiagnostics(panel))")
        XCTAssertGreaterThan(panel.alphaValue, 0, "owned fixture panel is transparent")
        XCTAssertTrue(
            panelCGWindowIsOnScreen(panel),
            "WindowServer reported the owned fixture panel off-screen: \(fixturePanelDiagnostics(panel))"
        )
        if witness.catalogWindowIsOnScreen == false {
            // ScreenCaptureKit can report false for an inactive, nonactivating
            // XCTest process even while the exact CGWindow is on-screen and
            // emits a complete display-time frame. The CGWindow assertion
            // above is the strict visibility boundary for this fixture.
            print("native freshness ScreenCaptureKit catalog isOnScreen=false; CGWindow isOnScreen=true")
        }
        if measureLatency {
            XCTAssertGreaterThanOrEqual(value.displayTimeMachTicks, response.sourceEvidenceAtMachTicks)
        }
        return value
    }

    private func fixturePanelDiagnostics(_ panel: NSWindow) -> String {
        let subviews = panel.contentView?.subviews.map { view in
            "\(type(of: view)) frame=\(view.frame) hidden=\(view.isHidden) alpha=\(view.alphaValue)"
        }.joined(separator: ";") ?? "none"
        return "frame=\(panel.frame) visible=\(panel.isVisible) alpha=\(panel.alphaValue) "
            + "number=\(panel.windowNumber) content=\(String(describing: panel.contentView?.frame)) "
            + "subviews=\(subviews)"
    }

    private func panelCGWindowIsOnScreen(_ panel: NSWindow) -> Bool {
        guard panel.windowNumber > 0,
              let values = CGWindowListCopyWindowInfo(
                [.optionIncludingWindow], CGWindowID(panel.windowNumber)
              ) as? [[String: Any]],
              let onScreen = values.first?[kCGWindowIsOnscreen as String] as? Bool else {
            return false
        }
        return onScreen
    }

    private func present(_ response: FixtureNativeSourceResponse, on controller: NativeMenuController) throws {
        guard case .presentPills(
            let requestID, let pills, let navigatorPills, let usageGlances,
            let shortcutModifierFamily, let pillScreen, let fullScreenPolicy,
            let hotkeyTrigger, let customHotkeyCombo, let menuBarIconEnabled
        ) = response.request else {
            throw SourceToFrameTimingError.malformedResponse
        }
        XCTAssertEqual(requestID, response.requestID)
        let target = try XCTUnwrap(pills.first(where: { $0.id == response.sessionID }))
        XCTAssertEqual(target.phase.rawValue, response.phase)
        controller.present(
            pills: pills, navigatorPills: navigatorPills, usageGlances: usageGlances,
            shortcutModifierFamily: shortcutModifierFamily ?? .off, pillScreen: pillScreen,
            fullScreenPolicy: fullScreenPolicy ?? .alwaysShow, hotkeyTrigger: hotkeyTrigger ?? .off,
            customHotkeyCombo: customHotkeyCombo, menuBarIconEnabled: menuBarIconEnabled
        )
    }

    private func assertP95(_ values: [UInt64], label: String) {
        guard values.count >= 20 else { return XCTFail("\(label) requires at least 20 samples") }
        let sorted = values.sorted()
        let index = min(sorted.count - 1, Int(ceil(Double(sorted.count) * 0.95)) - 1)
        let p95 = sorted[index]
        let underTarget = values.filter { $0 < 50_000_000 }.count
        let requiredUnderTarget = Int(ceil(Double(values.count) * 0.95))
        let outliers = values.enumerated().compactMap { index, value in
            value >= 50_000_000 ? "#\(index + 1)=\(value)ns" : nil
        }
        print(
            "native freshness \(label): samples=\(values.count) p95_ns=\(p95) "
                + "under50=\(underTarget)/\(values.count) required=\(requiredUnderTarget) "
                + "max_ns=\(sorted.last ?? 0) outliers=[\(outliers.joined(separator: ", "))]"
        )
        XCTAssertLessThan(p95, 50_000_000, "\(label) p95 was \(p95) ns")
        XCTAssertGreaterThanOrEqual(
            underTarget, requiredUnderTarget,
            "\(label) had only \(underTarget)/\(values.count) samples below 50 ms; outliers: \(outliers)"
        )
    }

    private func waitUntil(
        label: String, timeout: TimeInterval, condition: @escaping @MainActor () -> Bool
    ) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() >= deadline { throw SourceToFrameTimingError.timedOut(label) }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }
}

private enum SourceToFrameTimingError: Error {
    case timedOut(String)
    case processExited(String)
    case processOutputLimitExceeded(stream: String)
    case malformedResponse
}

private struct FixtureNativeSourceResponse {
    let kind: String
    let emissionIndex: Int
    let correlationID: String?
    let requestID: String
    let request: NativeHelperRequest
    let sessionID: String
    let phase: String
    let commandPhase: String?
    let revision: String
    let turnID: String
    let pillTitle: String
    let sourceEvidenceAtMachTicks: UInt64
    let fixtureWindowID: CGWindowID?
    let fixtureOwnerPID: pid_t?
}

private struct FixtureNativeSourceBatch {
    let matched: FixtureNativeSourceResponse
    let emissions: [FixtureNativeSourceResponse]
    let emissionEndIndex: Int
}

@MainActor
private final class FixtureNativeSourceBridge {
    private static let maxStdoutBufferBytes = 1_024 * 1_024
    private static let maxStderrCaptureBytes = 64 * 1_024
    private static let processExitGraceNanoseconds: UInt64 = 1_000_000_000

    private let process: Process
    private let input: Pipe
    private let output: Pipe
    private let errorOutput: Pipe
    private var buffer = Data()
    private var stderr = Data()
    private var pending: [String: CheckedContinuation<FixtureNativeSourceBatch, Error>] = [:]
    private var pendingEmissionStarts: [String: Int] = [:]
    private var sourceEvidence: [String: UInt64] = [:]
    private var timeoutTasks: [String: Task<Void, Never>] = [:]
    private var readyResponse: FixtureNativeSourceResponse?
    private var readyWaiter: CheckedContinuation<FixtureNativeSourceResponse, Error>?
    private var readyTimeoutTask: Task<Void, Never>?
    private(set) var emissions: [FixtureNativeSourceResponse] = []
    private(set) var consumedEmissionCount = 0
    private var stopped = false
    private let packaged: Bool

    init(script: URL, root: URL, frontend: String, interaction: String? = nil, packaged: Bool = false) throws {
        self.packaged = packaged
        process = Process()
        input = Pipe()
        output = Pipe()
        errorOutput = Pipe()
        if packaged, let app = ProcessInfo.processInfo.environment["AV_FRESHNESS_PACKAGED_APP"] {
            process.executableURL = URL(fileURLWithPath: app).appendingPathComponent("Contents/MacOS/Agent Visor")
            process.arguments = [script.path, root.path, frontend]
            process.environment = ProcessInfo.processInfo.environment.merging(["ELECTRON_RUN_AS_NODE": "1"]) { _, new in new }
            if let interaction { process.environment?["AGENT_VISOR_TEST_HELPER_HOLD"] = interaction }
        } else {
            process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            process.arguments = ["node", script.path, root.path, frontend]
            // A full suite may also enable packaged acceptance. Ordinary
            // tests render in their own controller and must not spawn a
            // second helper/auxiliary publisher through that environment.
            process.environment = ProcessInfo.processInfo.environment.filter { $0.key != "AV_FRESHNESS_PACKAGED_APP" }
        }
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errorOutput
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                Task { @MainActor in self?.fail(SourceToFrameTimingError.processExited("fixture bridge closed stdout")) }
            } else {
                Task { @MainActor in self?.receive(data) }
            }
        }
        errorOutput.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            Task { @MainActor in self?.receiveStderr(data) }
        }
        process.terminationHandler = { [weak self] process in
            guard process.terminationStatus != 0 else { return }
            Task { @MainActor in self?.fail(SourceToFrameTimingError.processExited("fixture bridge exited \(process.terminationStatus)")) }
        }
        try process.run()
    }

    func waitForReady() async throws -> FixtureNativeSourceResponse {
        if let readyResponse { return readyResponse }
        return try await withCheckedThrowingContinuation { continuation in
            readyWaiter = continuation
            readyTimeoutTask = Task { @MainActor [weak self] in
                let deadline: UInt64 = self?.packaged == true ? 10_000_000_000 : 2_000_000_000
                try? await Task.sleep(nanoseconds: deadline)
                guard !Task.isCancelled else { return }
                self?.fail(SourceToFrameTimingError.timedOut("fixture ready handshake"))
            }
        }
    }

    func send(phase: String, revision: String, beforeWrite: ((UInt64) -> Void)? = nil) async throws -> FixtureNativeSourceBatch {
        let correlationID = "fixture-\(UUID().uuidString)"
        let command = try JSONSerialization.data(withJSONObject: [
            "correlationId": correlationID, "phase": phase, "revision": revision,
        ]) + Data([0x0a])
        return try await withCheckedThrowingContinuation { continuation in
            pending[correlationID] = continuation
            // Keep the cursor at the last rendered emission so events that
            // arrive between commands are included in the next batch rather
            // than silently skipped.
            pendingEmissionStarts[correlationID] = consumedEmissionCount
            sourceEvidence[correlationID] = NativeMachClock.nowTicks()
            beforeWrite?(sourceEvidence[correlationID]!)
            timeoutTasks[correlationID] = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard !Task.isCancelled else { return }
                self?.timeout(correlationID)
            }
            input.fileHandleForWriting.write(command)
        }
    }

    func markEmissionsConsumed(_ endIndex: Int) {
        consumedEmissionCount = max(consumedEmissionCount, min(endIndex, emissions.count))
    }

    func takeUndeliveredEmissions() -> [FixtureNativeSourceResponse] {
        guard consumedEmissionCount < emissions.count else { return [] }
        let values = Array(emissions[consumedEmissionCount...])
        consumedEmissionCount = emissions.count
        return values
    }

    func stop() async {
        guard !stopped else { return }
        stopped = true
        readyTimeoutTask?.cancel()
        for task in timeoutTasks.values { task.cancel() }
        timeoutTasks.removeAll()
        pendingEmissionStarts.removeAll()
        output.fileHandleForReading.readabilityHandler = nil
        errorOutput.fileHandleForReading.readabilityHandler = nil
        fail(SourceToFrameTimingError.processExited("fixture bridge stopped"))
        // EOF lets the fixture close its socket/watchers and remove its own
        // temporary hook directory before bounded signal fallback is needed.
        input.fileHandleForWriting.closeFile()
        await waitForProcessExit()
        if process.isRunning {
            process.terminate()
            await waitForProcessExit()
        }
        if process.isRunning {
            kill(process.processIdentifier, SIGKILL)
            await waitForProcessExit()
        }
        output.fileHandleForReading.closeFile()
        errorOutput.fileHandleForReading.closeFile()
    }

    private func receive(_ data: Data) {
        guard !stopped else { return }
        buffer.append(data)
        guard buffer.count <= Self.maxStdoutBufferBytes else {
            buffer.removeAll()
            output.fileHandleForReading.readabilityHandler = nil
            fail(SourceToFrameTimingError.processOutputLimitExceeded(stream: "stdout"))
            if process.isRunning { process.terminate() }
            return
        }
        while let newline = buffer.firstIndex(of: 0x0a) {
            let line = buffer.prefix(upTo: newline)
            buffer.removeSubrange(...newline)
            do { handle(try decode(Data(line))) }
            catch { fail(error) }
        }
    }

    private func receiveStderr(_ data: Data) {
        guard !stopped else { return }
        let remaining = max(0, Self.maxStderrCaptureBytes - stderr.count)
        if remaining > 0 { stderr.append(data.prefix(remaining)) }
    }

    private func waitForProcessExit() async {
        let deadline = Date().addingTimeInterval(
            Double(Self.processExitGraceNanoseconds) / 1_000_000_000
        )
        while process.isRunning && Date() < deadline {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    private func handle(_ response: FixtureNativeSourceResponse) {
        if response.kind == "ready" {
            readyResponse = response
            readyTimeoutTask?.cancel()
            readyWaiter?.resume(returning: response)
            readyWaiter = nil
            return
        }
        emissions.append(response)
        guard let correlationID = response.correlationID,
              let continuation = pending.removeValue(forKey: correlationID) else { return }
        timeoutTasks.removeValue(forKey: correlationID)?.cancel()
        let start = pendingEmissionStarts.removeValue(forKey: correlationID) ?? max(0, emissions.count - 1)
        let batch = FixtureNativeSourceBatch(
            matched: response,
            emissions: Array(emissions[start...]),
            emissionEndIndex: emissions.count
        )
        sourceEvidence[correlationID] = nil
        continuation.resume(returning: batch)
    }

    private func decode(_ data: Data) throws -> FixtureNativeSourceResponse {
        if let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
           object["ok"] as? Bool == false {
            throw SourceToFrameTimingError.processExited("fixture source: \(object["error"] as? String ?? "unknown error")")
        }
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["ok"] as? Bool == true,
              let kind = object["kind"] as? String,
              let requestID = object["requestID"] as? String,
              let emissionIndex = object["emissionIndex"] as? Int,
              let sessionID = object["sessionId"] as? String,
              let phase = object["phase"] as? String,
              let revision = object["revision"] as? String,
              let turnID = object["turnId"] as? String,
              let pillTitle = object["pillTitle"] as? String,
              let payload = object["payload"] as? String,
              let payloadData = Data(base64Encoded: payload) else {
            throw SourceToFrameTimingError.malformedResponse
        }
        let correlationID = object["correlationId"] as? String
        let evidence = correlationID.flatMap { sourceEvidence[$0] } ?? 0
        return FixtureNativeSourceResponse(
            kind: kind, emissionIndex: emissionIndex, correlationID: correlationID, requestID: requestID,
            request: try NativeHelperRequest.decode(payloadData), sessionID: sessionID,
            phase: phase, commandPhase: object["commandPhase"] as? String,
            revision: revision, turnID: turnID, pillTitle: pillTitle,
            sourceEvidenceAtMachTicks: evidence,
            fixtureWindowID: (object["fixtureWindow"] as? [String: Any])?["windowId"] as? CGWindowID,
            fixtureOwnerPID: (object["fixtureWindow"] as? [String: Any])?["pid"] as? pid_t
        )
    }

    private func timeout(_ correlationID: String) {
        guard let continuation = pending.removeValue(forKey: correlationID) else { return }
        sourceEvidence[correlationID] = nil
        pendingEmissionStarts.removeValue(forKey: correlationID)
        timeoutTasks.removeValue(forKey: correlationID)
        continuation.resume(throwing: SourceToFrameTimingError.timedOut("watcher response \(correlationID)"))
    }

    private func fail(_ error: Error) {
        if let readyWaiter { self.readyWaiter = nil; readyWaiter.resume(throwing: error) }
        for continuation in pending.values { continuation.resume(throwing: error) }
        pending.removeAll()
        pendingEmissionStarts.removeAll()
        sourceEvidence.removeAll()
    }
}
