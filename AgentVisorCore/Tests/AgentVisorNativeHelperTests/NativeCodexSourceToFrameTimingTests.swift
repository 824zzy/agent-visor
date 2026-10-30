import AgentVisorCore
import AppKit
import CoreGraphics
import Foundation
import XCTest
@testable import AgentVisorNativeHelper

/// Exercises the real fixture Codex rollout -> SessionRepository ->
/// menuPresentation -> native-helper request -> NativeMenuController path.
/// The bridge uses synthetic process/database identities and a temporary
/// rollout only; it never reads or changes a live provider or terminal.
@MainActor
final class NativeCodexSourceToFrameTimingTests: XCTestCase {
    func testCodexLifecycleReachesTheExpectedNativeFrameWithoutHidingIntermediates() async throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw XCTSkip("Screen capture access is not already authorized; this test never requests it.")
        }

        _ = NSApplication.shared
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
            root: fixtureRoot
        )
        defer {
            bridge.stop()
            try? FileManager.default.removeItem(at: fixtureRoot)
        }

        guard let visibleFrame = NSScreen.main?.visibleFrame else {
            throw XCTSkip("The fixture needs an on-screen display; this test never creates a headless window.")
        }
        let fixtureFrame = CGRect(
            x: visibleFrame.minX + 80,
            y: visibleFrame.minY + 80,
            width: 260,
            height: 24
        )
        let controller = NativeMenuController(fixtureFrame: fixtureFrame)
        let options = NativeMenuPresentationOptions()
        controller.present(
            pills: [seedPill], navigatorPills: [], usageGlances: [],
            shortcutModifierFamily: options.shortcutModifierFamily,
            pillScreen: options.pillScreen,
            fullScreenPolicy: options.fullScreenPolicy,
            hotkeyTrigger: options.hotkeyTrigger,
            customHotkeyCombo: options.customHotkeyCombo
        )
        let panel = try XCTUnwrap(controller.fixtureWindow(for: seedPill.id))
        panel.displayIfNeeded()
        panel.contentView?.displayIfNeeded()

        let witness = NativeOnScreenFrameWitness(window: panel)
        var observedFrames: [(NativeRenderedPhaseMarker?, UInt64)] = []
        witness.onFrame = { marker, fingerprint in
            observedFrames.append((marker, fingerprint))
        }
        defer {
            Task { await witness.stop() }
            panel.orderOut(nil)
            panel.close()
        }
        try await witness.start()
        try await waitUntil(label: "seed frame", timeout: 2) {
            witness.isPrimed && witness.latestFingerprint != nil
        }
        var previousFingerprint = try XCTUnwrap(witness.latestFingerprint)
        XCTAssertEqual(witness.latestPhaseMarker, .ready, witness.latestMarkerDiagnostics ?? "no marker diagnostics")

        for transition in [Transition(phase: "working", revision: "r1"), Transition(phase: "ready", revision: "r2")] {
            let response = try await bridge.send(phase: transition.phase, revision: transition.revision)
            guard case .presentPills(
                let requestID, let pills, let navigatorPills, let usageGlances,
                let shortcutModifierFamily, let pillScreen, let fullScreenPolicy,
                let hotkeyTrigger, let customHotkeyCombo, let menuBarIconEnabled
            ) = response.request else {
                return XCTFail("fixture response did not contain a present_pills request")
            }
            XCTAssertEqual(requestID, response.correlationID)
            XCTAssertEqual(pills.first?.id, response.sessionID)
            XCTAssertEqual(pills.first?.title, response.pillTitle)
            XCTAssertEqual(pills.first?.phase, transition.nativePhase)
            XCTAssertEqual(pills.first?.title.contains(transition.revision), true)

            controller.present(
                pills: pills,
                navigatorPills: navigatorPills,
                usageGlances: usageGlances,
                shortcutModifierFamily: shortcutModifierFamily,
                pillScreen: pillScreen,
                fullScreenPolicy: fullScreenPolicy,
                hotkeyTrigger: hotkeyTrigger,
                customHotkeyCombo: customHotkeyCombo,
                menuBarIconEnabled: menuBarIconEnabled
            )
            try await waitUntil(label: "\(transition.phase) \(transition.revision) render", timeout: 2) {
                witness.latestPhaseMarker == transition.nativePhase
                    && witness.latestFingerprint != previousFingerprint
            }
            let expectedFingerprint = try XCTUnwrap(witness.latestFingerprint)
            XCTAssertNotEqual(expectedFingerprint, previousFingerprint,
                "the source revision must change displayed pixels")
            previousFingerprint = expectedFingerprint

            let receiptExpectation = XCTestExpectation(description: "\(transition.phase) \(transition.revision) receipt")
            var receipt: NativeOnScreenFrameReceipt?
            witness.onReceipt = { value in
                receipt = value
                receiptExpectation.fulfill()
            }
            witness.beginPresentation(
                revision: response.revision,
                expectedFingerprint: expectedFingerprint,
                sourceEvidenceAtMachTicks: response.sourceEvidenceAtMachTicks
            )
            await fulfillment(of: [receiptExpectation], timeout: 2)
            let value = try XCTUnwrap(receipt)
            XCTAssertEqual(value.revision, response.revision)
            XCTAssertEqual(value.fingerprint, expectedFingerprint)
            XCTAssertEqual(value.phaseMarker, transition.nativePhase)
            XCTAssertGreaterThanOrEqual(value.displayTimeMachTicks, response.sourceEvidenceAtMachTicks)
            XCTAssertTrue(value.provesOnScreenCompositor)
            XCTAssertNotNil(value.elapsedNanoseconds)
            XCTAssertLessThan(value.elapsedNanoseconds ?? .max, 50_000_000,
                "fixture source-to-displayed-frame upper bound exceeded 50 ms")
        }

        // Keep the full frame trace visible to the assertion: a transient
        // stale phase must not be hidden by waiting only for the expected one.
        XCTAssertTrue(observedFrames.contains { $0.0 == .working }, "frame trace: \(observedFrames)")
        XCTAssertGreaterThanOrEqual(observedFrames.filter { $0.0 == .ready }.count, 2,
            "frame trace: \(observedFrames)")
    }

    private var seedPill: NativeHelperPill {
        NativeHelperPill(id: "fixture-session", title: "fixture-seed-r0", phase: .ready,
            priority: 0, accessibilityLabel: "fixture-seed-r0")
    }

    private func waitUntil(
        label: String,
        timeout: TimeInterval,
        condition: @escaping @MainActor () -> Bool
    ) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() >= deadline { throw SourceToFrameTimingError.timedOut(label) }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }
}

private struct Transition {
    let phase: String
    let revision: String

    var nativePhase: NativeRenderedPhaseMarker {
        phase == "working" ? .working : .ready
    }
}

private struct NativeMenuPresentationOptions {
    let shortcutModifierFamily: SessionShortcutModifierFamily? = .off
    let pillScreen: NativeHelperPillScreen? = nil
    let fullScreenPolicy: FullScreenPillPolicy? = .alwaysShow
    let hotkeyTrigger: NativeHelperHotkeyTrigger? = .off
    let customHotkeyCombo: KeyCombo? = nil
}

private enum SourceToFrameTimingError: Error {
    case timedOut(String)
    case processExited(String)
    case malformedResponse
}

private struct FixtureNativeSourceResponse {
    let correlationID: String
    let request: NativeHelperRequest
    let sessionID: String
    let revision: String
    let pillTitle: String
    let sourceEvidenceAtMachTicks: UInt64
}

private final class FixtureNativeSourceBridge {
    private let process: Process
    private let input: Pipe
    private let output: Pipe
    private var buffer = Data()
    private var pending: [String: CheckedContinuation<FixtureNativeSourceResponse, Error>] = [:]
    private var sourceEvidence: [String: UInt64] = [:]
    private var stopped = false

    init(script: URL, root: URL) throws {
        process = Process()
        input = Pipe()
        output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", script.path, root.path]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = Pipe()
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else {
                self?.fail(SourceToFrameTimingError.processExited("fixture bridge closed stdout"))
                return
            }
            self?.receive(data)
        }
        process.terminationHandler = { [weak self] process in
            guard process.terminationStatus != 0 else { return }
            self?.fail(SourceToFrameTimingError.processExited("fixture bridge exited \(process.terminationStatus)"))
        }
        try process.run()
    }

    func send(phase: String, revision: String) async throws -> FixtureNativeSourceResponse {
        let correlationID = "fixture-\(UUID().uuidString)"
        let command = try JSONSerialization.data(withJSONObject: [
            "correlationId": correlationID, "phase": phase, "revision": revision,
        ]) + Data([0x0a])
        return try await withCheckedThrowingContinuation { continuation in
            pending[correlationID] = continuation
            sourceEvidence[correlationID] = NativeMachClock.nowTicks()
            input.fileHandleForWriting.write(command)
        }
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        output.fileHandleForReading.readabilityHandler = nil
        fail(SourceToFrameTimingError.processExited("fixture bridge stopped"))
        if process.isRunning { process.terminate() }
        process.waitUntilExit()
        input.fileHandleForWriting.closeFile()
        output.fileHandleForReading.closeFile()
    }

    private func receive(_ data: Data) {
        buffer.append(data)
        while let newline = buffer.firstIndex(of: 0x0a) {
            let line = buffer.prefix(upTo: newline)
            buffer.removeSubrange(...newline)
            guard let response = try? decode(Data(line)) else {
                fail(SourceToFrameTimingError.malformedResponse)
                continue
            }
            guard let continuation = pending.removeValue(forKey: response.correlationID) else { continue }
            sourceEvidence[response.correlationID] = nil
            continuation.resume(returning: response)
        }
    }

    private func decode(_ data: Data) throws -> FixtureNativeSourceResponse {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["ok"] as? Bool == true,
              let correlationID = object["correlationId"] as? String,
              let sessionID = object["sessionId"] as? String,
              let revision = object["revision"] as? String,
              let pillTitle = object["pillTitle"] as? String,
              let payload = object["payload"] as? String,
              let payloadData = Data(base64Encoded: payload),
              let sourceEvidenceAtMachTicks = sourceEvidence[correlationID] else {
            throw SourceToFrameTimingError.malformedResponse
        }
        return FixtureNativeSourceResponse(
            correlationID: correlationID,
            request: try NativeHelperRequest.decode(payloadData),
            sessionID: sessionID,
            revision: revision,
            pillTitle: pillTitle,
            sourceEvidenceAtMachTicks: sourceEvidenceAtMachTicks
        )
    }

    private func fail(_ error: Error) {
        let continuations = pending.values
        pending.removeAll()
        sourceEvidence.removeAll()
        for continuation in continuations { continuation.resume(throwing: error) }
    }
}
