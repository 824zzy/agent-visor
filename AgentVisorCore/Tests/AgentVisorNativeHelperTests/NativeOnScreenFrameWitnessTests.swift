import AppKit
import CoreGraphics
import XCTest
@testable import AgentVisorNativeHelper

@MainActor
final class NativeOnScreenFrameWitnessTests: XCTestCase {
    func testReportsOnlyTheOwnedFixtureWindowServerFrameMatchingExpectedPixels() async throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw XCTSkip("Screen capture access is not already authorized; this test never requests it.")
        }

        _ = NSApplication.shared
        let view = FixturePillView(frame: CGRect(x: 0, y: 0, width: 120, height: 24))
        let window = FixtureWindow(contentView: view)
        defer {
            window.orderOut(nil)
            window.close()
        }
        window.orderFrontRegardless()

        let witness = NativeOnScreenFrameWitness(window: window)
        defer {
            Task { await witness.stop() }
        }
        var receipt: NativeOnScreenFrameReceipt?
        let changed = XCTestExpectation(description: "owned fixture frame is displayed")
        witness.onReceipt = { value in
            receipt = value
            changed.fulfill()
        }
        try await witness.start()
        try await waitUntil(timeout: 2) { witness.isPrimed }

        let initialOrangeFingerprint = try XCTUnwrap(witness.latestFingerprint)
        view.fillColor = .systemGreen
        view.needsDisplay = true
        try await waitUntil(timeout: 2) {
            witness.latestFingerprint != initialOrangeFingerprint
        }
        let expectedGreenFingerprint = try XCTUnwrap(witness.latestFingerprint)

        view.fillColor = .systemOrange
        view.needsDisplay = true
        try await waitUntil(timeout: 2) {
            witness.latestFingerprint == initialOrangeFingerprint
        }
        let readySourceEvidenceAt = NativeMachClock.nowTicks()
        witness.beginPresentation(
            revision: "fixture-ready",
            expectedFingerprint: expectedGreenFingerprint,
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
        XCTAssertEqual(value.fingerprint, expectedGreenFingerprint)
        XCTAssertGreaterThanOrEqual(value.displayTimeMachTicks, readySourceEvidenceAt)
    }

    private func waitUntil(
        timeout: TimeInterval,
        condition: @escaping @MainActor () -> Bool
    ) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() >= deadline { throw WitnessTestError.timedOut }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }
}

private enum WitnessTestError: Error {
    case timedOut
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
