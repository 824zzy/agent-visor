import AppKit
import CoreGraphics
import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

@MainActor
final class NativeMenuRenderedTimingTests: XCTestCase {
    func testOverflowReplacementRetiresTheOldPanelBeforeShowingTheNext() async throws {
        let screen = try XCTUnwrap(NSScreen.main)
        let controller = NativeMenuController(fixtureFrame: CGRect(x: screen.visibleFrame.minX + 80,
            y: screen.visibleFrame.minY + 80, width: 185, height: 24))
        func show(_ first: String) {
            let pills = ["first", "other"].map { id in
                NativeHelperPill(id: id, title: "Window fixture", phase: .working,
                    priority: id == first ? 0 : 1, accessibilityLabel: id)
            }
            controller.present(pills: pills, navigatorPills: [], usageGlances: [],
                shortcutModifierFamily: .off, pillScreen: nil, fullScreenPolicy: .alwaysShow,
                hotkeyTrigger: .off, customHotkeyCombo: nil)
        }
        show("first")
        let first = try XCTUnwrap(controller.fixtureWindow(for: "first"))
        XCTAssertNil(controller.fixtureWindow(for: "other"))
        // An ordered-out window may remain in the compositor even after
        // AppKit reports isVisible == false. Verify the policy on every Mac,
        // including those where system animations are currently disabled.
        XCTAssertEqual(first.animationBehavior, .none)
        try await Task.sleep(nanoseconds: 250_000_000)
        let number = CGWindowID(first.windowNumber)
        show("other")
        try await waitUntil(label: "Session moved out of overflow", timeout: 2) {
            controller.fixtureWindow(for: "other") != nil
        }
        let other = try XCTUnwrap(controller.fixtureWindow(for: "other"))
        defer { first.close(); other.close() }
        XCTAssertFalse(first.isVisible)
        XCTAssertEqual(first.frame, other.frame)
        XCTAssertEqual(controller.fixtureHitTarget(at: CGPoint(x: other.frame.midX, y: other.frame.midY)),
                       .session("other"))
        let windows = try XCTUnwrap(CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID)
            as? [[String: Any]])
        XCTAssertFalse(windows.contains { $0["kCGWindowNumber"] as? CGWindowID == number
            && ($0["kCGWindowAlpha"] as? Double ?? 0) > 0.01 })
    }

    func testSavedUnopenedCompletionPaintsGreenThenNeutralAfterReviewInItsOwnedPanel() async throws {
        guard CGPreflightScreenCaptureAccess(), let screen = NSScreen.main else {
            throw XCTSkip("An already authorized owned-window fixture is required.")
        }
        let controller = NativeMenuController(fixtureFrame: CGRect(x: screen.visibleFrame.minX + 80,
            y: screen.visibleFrame.minY + 80, width: 240, height: 24))
        func show(_ unseen: Bool) {
            let saved = NativeHelperPill(id: "saved-fixture", title: "Saved result", owner: "Codex",
                phase: .history, lifecycleStatus: .saved, attentionTier: unseen ? .ready : .history,
                completionUnseen: unseen, priority: 0, accessibilityLabel: "Saved result, Saved")
            controller.present(pills: [saved], navigatorPills: [], usageGlances: [],
                shortcutModifierFamily: .off, pillScreen: nil, fullScreenPolicy: .alwaysShow,
                hotkeyTrigger: .off, customHotkeyCombo: nil)
        }
        show(true)
        let panel = try XCTUnwrap(controller.fixtureWindow(for: "saved-fixture"))
        let frame = panel.frame
        let witness = NativeOnScreenFrameWitness(window: panel)
        addTeardownBlock { @MainActor in await witness.stop(); panel.close() }
        try await witness.start()
        try await waitUntil(label: "Saved unopened green", timeout: 3) { witness.latestPhaseMarker == .ready }
        let greenFrame = try XCTUnwrap(witness.latestFingerprint)
        show(false)
        // The frame witness classifies chromatic status pixels only; neutral
        // gray has no marker. Require an actual changed frame, not no capture.
        try await waitUntil(label: "Saved reviewed neutral", timeout: 3) {
            witness.latestFingerprint != nil && witness.latestFingerprint != greenFrame
                && witness.latestPhaseMarker == nil
        }
        XCTAssertEqual(panel.frame, frame)
        XCTAssertEqual(controller.fixtureHitTarget(at: CGPoint(x: frame.midX, y: frame.midY)), .session("saved-fixture"))
    }

    func testAppearanceUpdatesWithoutMovingHeldFramesOrHitTargets() async throws {
        guard CGPreflightScreenCaptureAccess(), let screen = NSScreen.main else {
            throw XCTSkip("An authorized on-screen fixture is required.")
        }
        let controller = NativeMenuController(fixtureFrame: CGRect(x: screen.visibleFrame.minX + 80,
            y: screen.visibleFrame.minY + 80, width: 500, height: 24))
        func show(_ phase: NativeHelperPillPhase, reversed: Bool = false) {
            let primary = pill(title: "held fixture", phase: phase)
            let other = NativeHelperPill(id: "other", title: "second fixture", phase: .working,
                priority: reversed ? -1 : 1, accessibilityLabel: "other")
            controller.present(pills: [primary, other], navigatorPills: [],
                usageGlances: [], shortcutModifierFamily: .off, pillScreen: nil,
                fullScreenPolicy: .alwaysShow, hotkeyTrigger: .off, customHotkeyCombo: nil)
        }
        show(.ready)
        let panel = try XCTUnwrap(controller.fixtureWindow(for: "fixture-session"))
        panel.displayIfNeeded()
        panel.contentView?.displayIfNeeded()
        let heldFrame = panel.frame
        let point = CGPoint(x: heldFrame.midX, y: heldFrame.midY)
        let witness = NativeOnScreenFrameWitness(window: panel)
        addTeardownBlock { @MainActor in
            await witness.stop()
            panel.close()
            controller.fixtureWindow(for: "other")?.close()
        }
        try await witness.start()
        try await waitUntil(label: "held baseline", timeout: 3) {
            if witness.latestPhaseMarker != .ready {
                panel.contentView?.needsDisplay = true
                panel.contentView?.displayIfNeeded()
                panel.displayIfNeeded()
            }
            return witness.latestPhaseMarker == .ready
        }
        for hold in ["hover", "press", "shortcut", "popover"] {
            show(.ready)
            controller.setFixtureInteraction(hold)
            for (phase, marker) in [(NativeHelperPillPhase.working, NativeRenderedPhaseMarker.working),
                                    (.needsYou, .needsYou), (.ready, .ready)] {
                show(phase, reversed: true)
                try await waitUntil(label: "\(hold) appearance \(marker)", timeout: 2) { witness.latestPhaseMarker == marker }
                // Outlast the normal 120 ms layout settle interval so this
                // proves an interaction hold, rather than the initial grace.
                try await Task.sleep(nanoseconds: 180_000_000)
                XCTAssertEqual(panel.frame, heldFrame, "\(hold) moved the selected pill")
                XCTAssertEqual(controller.fixtureHitTarget(at: point), .session("fixture-session"))
            }
        }
    }

    func testPresentRendersTheExpectedPhaseAndRevisionInTheOwnedPanelFrame() async throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw XCTSkip("Screen capture access is not already authorized; this test never requests it.")
        }

        _ = NSApplication.shared
        guard let visibleFrame = NSScreen.main?.visibleFrame else {
            throw XCTSkip("The fixture needs an on-screen display; this test never creates a headless window.")
        }
        let fixtureFrame = CGRect(
            x: visibleFrame.minX + 80,
            y: visibleFrame.minY + 80,
            width: 220,
            height: 24
        )
        let controller = NativeMenuController(fixtureFrame: fixtureFrame)
        let ready = pill(title: "fixture-ready-r17", phase: .ready)
        let working = pill(title: "fixture-working-r18", phase: .working)
        let options = NativeMenuPresentationOptions()

        controller.present(
            pills: [ready], navigatorPills: [], usageGlances: [],
            shortcutModifierFamily: options.shortcutModifierFamily,
            pillScreen: options.pillScreen,
            fullScreenPolicy: options.fullScreenPolicy,
            hotkeyTrigger: options.hotkeyTrigger,
            customHotkeyCombo: options.customHotkeyCombo
        )
        let panel = try XCTUnwrap(controller.fixtureWindow(for: ready.id))
        panel.displayIfNeeded()
        panel.contentView?.displayIfNeeded()
        let witness = NativeOnScreenFrameWitness(window: panel)
        var receipt: NativeOnScreenFrameReceipt?
        let expectedFrame = XCTestExpectation(description: "expected ready revision is displayed")
        witness.onReceipt = { value in
            receipt = value
            expectedFrame.fulfill()
        }
        addTeardownBlock { @MainActor in
            await witness.stop()
            panel.orderOut(nil)
            panel.close()
        }

        try await witness.start()
        do {
            try await waitUntil(label: "initial ready frame", timeout: 2) {
                witness.isPrimed
                    && witness.latestFingerprint != nil
                    && witness.latestPhaseMarker == .ready
            }
        } catch {
            XCTFail(
                "Initial frame metadata: \(windowMetadata(for: panel)); "
                    + "catalogOnScreen=\(String(describing: witness.catalogWindowIsOnScreen)) "
                    + "parsedFrames=\(witness.parsedFrameCount)"
            )
            throw error
        }
        let initialReadyFingerprint = try XCTUnwrap(witness.latestFingerprint)
        XCTAssertEqual(
            witness.latestPhaseMarker,
            .ready,
            witness.latestMarkerDiagnostics ?? "no marker diagnostics"
        )

        let revisedReady = pill(title: "fixture-ready-r18", phase: .ready)
        controller.present(
            pills: [revisedReady], navigatorPills: [], usageGlances: [],
            shortcutModifierFamily: options.shortcutModifierFamily,
            pillScreen: options.pillScreen,
            fullScreenPolicy: options.fullScreenPolicy,
            hotkeyTrigger: options.hotkeyTrigger,
            customHotkeyCombo: options.customHotkeyCombo
        )
        try await waitUntil(label: "ready revision repaint", timeout: 2) {
            witness.latestFingerprint != initialReadyFingerprint
                && witness.latestPhaseMarker == .ready
        }
        let revisedReadyFingerprint = try XCTUnwrap(witness.latestFingerprint)
        XCTAssertEqual(
            witness.latestPhaseMarker,
            .ready,
            witness.latestMarkerDiagnostics ?? "no marker diagnostics"
        )
        XCTAssertNotEqual(
            revisedReadyFingerprint,
            initialReadyFingerprint,
            "The revision must be represented by changed title pixels"
        )

        controller.present(
            pills: [working], navigatorPills: [], usageGlances: [],
            shortcutModifierFamily: options.shortcutModifierFamily,
            pillScreen: options.pillScreen,
            fullScreenPolicy: options.fullScreenPolicy,
            hotkeyTrigger: options.hotkeyTrigger,
            customHotkeyCombo: options.customHotkeyCombo
        )
        try await waitUntil(label: "working phase repaint", timeout: 2) {
            witness.latestFingerprint != revisedReadyFingerprint
                && witness.latestPhaseMarker == .working
        }
        XCTAssertEqual(
            witness.latestPhaseMarker,
            .working,
            witness.latestMarkerDiagnostics ?? "no marker diagnostics"
        )

        let pending = pill(title: "fixture-pending", phase: .needsYou)
        controller.present(
            pills: [pending], navigatorPills: [], usageGlances: [],
            shortcutModifierFamily: options.shortcutModifierFamily,
            pillScreen: options.pillScreen,
            fullScreenPolicy: options.fullScreenPolicy,
            hotkeyTrigger: options.hotkeyTrigger,
            customHotkeyCombo: options.customHotkeyCombo
        )
        try await waitUntil(label: "yellow pending phase repaint", timeout: 2) {
            witness.latestPhaseMarker == .needsYou
        }

        let sourceEvidenceAt = NativeMachClock.nowTicks()
        witness.beginPresentation(
            revision: "fixture-ready-r17",
            expectedFingerprint: initialReadyFingerprint,
            sourceEvidenceAtMachTicks: sourceEvidenceAt
        )
        controller.present(
            pills: [ready], navigatorPills: [], usageGlances: [],
            shortcutModifierFamily: options.shortcutModifierFamily,
            pillScreen: options.pillScreen,
            fullScreenPolicy: options.fullScreenPolicy,
            hotkeyTrigger: options.hotkeyTrigger,
            customHotkeyCombo: options.customHotkeyCombo
        )

        await fulfillment(of: [expectedFrame], timeout: 2)
        let value = try XCTUnwrap(receipt)
        XCTAssertEqual(value.revision, "fixture-ready-r17")
        XCTAssertEqual(value.fingerprint, initialReadyFingerprint)
        XCTAssertEqual(
            value.phaseMarker,
            .ready,
            witness.latestMarkerDiagnostics ?? "no marker diagnostics"
        )
        XCTAssertGreaterThanOrEqual(value.displayTimeMachTicks, sourceEvidenceAt)
        XCTAssertEqual(value.surface, .windowServerFrame)
        XCTAssertEqual(value.windowID, CGWindowID(panel.windowNumber))
        XCTAssertTrue(value.provesOnScreenCompositor)
        XCTAssertNotNil(value.elapsedNanoseconds)
    }

    private func waitUntil(
        label: String,
        timeout: TimeInterval,
        condition: @escaping @MainActor () -> Bool
    ) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() >= deadline { throw RenderedTimingTestError.timedOut(label) }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    private func pill(title: String, phase: NativeHelperPillPhase) -> NativeHelperPill {
        NativeHelperPill(
            id: "fixture-session",
            title: title,
            phase: phase,
            priority: 0,
            accessibilityLabel: title
        )
    }

    private func windowMetadata(for window: NSWindow) -> String {
        let matching = (CGWindowListCopyWindowInfo(
            [.optionIncludingWindow],
            CGWindowID(window.windowNumber)
        ) as? [[String: Any]])?.first
        let isOnscreen = matching?[kCGWindowIsOnscreen as String] as? Bool
        let layer = matching?[kCGWindowLayer as String] as? Int
        let alpha = matching?[kCGWindowAlpha as String] as? Double
        let bounds = matching?[kCGWindowBounds as String] as? NSDictionary
        return "windowNumber=\(window.windowNumber) visible=\(window.isVisible) alpha=\(window.alphaValue) screen=\(String(describing: window.screen)) cgOnscreen=\(String(describing: isOnscreen)) layer=\(String(describing: layer)) cgAlpha=\(String(describing: alpha)) bounds=\(String(describing: bounds))"
    }
}

private struct NativeMenuPresentationOptions {
    let shortcutModifierFamily: SessionShortcutModifierFamily? = .off
    let pillScreen: NativeHelperPillScreen? = nil
    let fullScreenPolicy: FullScreenPillPolicy? = .alwaysShow
    let hotkeyTrigger: NativeHelperHotkeyTrigger? = .off
    let customHotkeyCombo: KeyCombo? = nil
}

private enum RenderedTimingTestError: Error {
    case timedOut(String)
}
