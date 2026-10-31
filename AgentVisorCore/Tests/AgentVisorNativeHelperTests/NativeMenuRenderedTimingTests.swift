import AppKit
import CoreGraphics
import AgentVisorCore
import XCTest
@testable import AgentVisorNativeHelper

@MainActor
final class NativeMenuRenderedTimingTests: XCTestCase {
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
