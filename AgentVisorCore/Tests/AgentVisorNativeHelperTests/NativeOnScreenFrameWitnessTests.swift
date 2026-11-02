import AppKit
import CoreGraphics
import XCTest
@testable import AgentVisorNativeHelper

@MainActor
final class NativeOnScreenFrameWitnessTests: XCTestCase {
    func testReportsOnlyTheOwnedFixtureWindowServerFrameMatchingExpectedPhase() async throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw XCTSkip("Screen capture access is not already authorized; this test never requests it.")
        }

        _ = NSApplication.shared
        let view = FixturePillView(frame: CGRect(x: 0, y: 0, width: 120, height: 24))
        let window = FixtureWindow(contentView: view)
        window.orderFrontRegardless()

        let witness = NativeOnScreenFrameWitness(window: window)
        addTeardownBlock { @MainActor in
            await witness.stop()
            window.orderOut(nil)
            window.close()
        }
        var receipt: NativeOnScreenFrameReceipt?
        let changed = XCTestExpectation(description: "owned fixture frame is displayed")
        witness.onReceipt = { value in
            receipt = value
            changed.fulfill()
        }
        try await witness.start()
        try await waitUntil(label: "fixture frame primed", witness: witness, timeout: 2) { witness.isPrimed }

        let initialOrangeFingerprint = try XCTUnwrap(witness.latestFingerprint)
        view.fillColor = .systemGreen
        view.needsDisplay = true
        try await waitUntil(label: "green fixture repaint", witness: witness, timeout: 2) {
            witness.latestFingerprint != initialOrangeFingerprint
        }
        view.fillColor = .systemOrange
        view.needsDisplay = true
        try await waitUntil(label: "orange fixture repaint", witness: witness, timeout: 2) {
            witness.latestPhaseMarker == .working
        }
        view.fillColor = .systemYellow
        view.needsDisplay = true
        try await waitUntil(label: "yellow fixture repaint", witness: witness, timeout: 2) {
            witness.latestPhaseMarker == .needsYou
        }
        let readySourceEvidenceAt = NativeMachClock.nowTicks()
        witness.beginPresentation(
            revision: "fixture-ready",
            expectedPhaseMarker: .ready,
            sourceEvidenceAtMachTicks: readySourceEvidenceAt
        )
        view.fillColor = .systemGreen
        view.needsDisplay = true

        await fulfillment(of: [changed], timeout: 2)
        let value = try XCTUnwrap(receipt)
        XCTAssertEqual(value.revision, "fixture-ready")
        XCTAssertEqual(value.surface, .windowServerFrame)
        XCTAssertTrue(value.provesOnScreenCompositor)
        XCTAssertEqual(value.windowID, CGWindowID(window.windowNumber))
        XCTAssertGreaterThan(value.displayTimeMachTicks, 0)
        XCTAssertNotNil(value.elapsedNanoseconds)
        XCTAssertEqual(value.phaseMarker, .ready)
        XCTAssertGreaterThanOrEqual(value.displayTimeMachTicks, readySourceEvidenceAt)
    }

    private func waitUntil(
        label: String,
        witness: NativeOnScreenFrameWitness,
        timeout: TimeInterval,
        condition: @escaping @MainActor () -> Bool
    ) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() >= deadline {
                throw WitnessTestError.timedOut(
                    "\(label) frames=\(witnessFrameDiagnostics(witness))"
                )
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    private func witnessFrameDiagnostics(_ witness: NativeOnScreenFrameWitness) -> String {
        "primed=\(witness.isPrimed) parsed=\(witness.parsedFrameCount) "
            + "fingerprint=\(String(describing: witness.latestFingerprint)) "
            + "phase=\(String(describing: witness.latestPhaseMarker)) "
            + "diagnostics=\(String(describing: witness.latestMarkerDiagnostics))"
    }
}

private enum WitnessTestError: Error {
    case timedOut(String)
}

private final class FixtureWindow: NSPanel {
    init(contentView: NSView) {
        super.init(
            contentRect: CGRect(x: 80, y: 80, width: 120, height: 24),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = true
        backgroundColor = .clear
        hasShadow = false
        level = .floating
        self.contentView = contentView
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class FixturePillView: NSView {
    var fillColor = NSColor.systemOrange

    override func draw(_ dirtyRect: NSRect) {
        fillColor.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8).fill()
    }
}
