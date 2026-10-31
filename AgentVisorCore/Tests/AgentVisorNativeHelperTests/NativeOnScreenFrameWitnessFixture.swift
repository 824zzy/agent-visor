import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ScreenCaptureKit
@testable import AgentVisorNativeHelper

/// The fixture-only endpoint used by the native timing capability probe.
///
/// This intentionally lives in the test target. It proves that an owned,
/// isolated fixture window can be observed at WindowServer display time; it is
/// not a production renderer or a claim about Agent Visor's menu pill path.
enum NativeRenderedAppearanceSurface: String, Equatable, Sendable {
    case windowServerFrame
}

enum NativeRenderedPhaseMarker: String, Equatable, Hashable, Sendable {
    case needsYou
    case ready
    case working
    case history
}

struct NativeOnScreenFrameReceipt: Equatable, Sendable {
    let revision: String
    let surface: NativeRenderedAppearanceSurface
    let windowID: CGWindowID
    let fingerprint: UInt64
    let phaseMarker: NativeRenderedPhaseMarker?
    let displayTimeMachTicks: UInt64
    let receiptMachTicks: UInt64
    let sourceEvidenceAtMachTicks: UInt64?

    var elapsedNanoseconds: UInt64? {
        guard let sourceEvidenceAtMachTicks,
              displayTimeMachTicks >= sourceEvidenceAtMachTicks else { return nil }
        return NativeMachClock.nanoseconds(
            from: sourceEvidenceAtMachTicks,
            to: displayTimeMachTicks
        )
    }

    var provesOnScreenCompositor: Bool { surface == .windowServerFrame }
}

private struct NativeOnScreenFrameRawFrame: Sendable {
    let fingerprint: UInt64
    let phaseMarker: NativeRenderedPhaseMarker?
    let markerDiagnostics: String
    let displayTimeMachTicks: UInt64
}

enum NativeOnScreenFrameWitnessError: Error, Equatable {
    case screenCaptureUnavailable
    case fixtureWindowUnavailable
    case streamStartFailed
}

/// A main-actor-owned fixture-only witness for one visible window.
///
/// Callers start the stream once, wait until `isPrimed`, then call
/// `beginPresentation` immediately after the fixture render update. A receipt
/// is delivered only when a complete frame matches the expected pixels and its
/// WindowServer `displayTime` is newer than the source evidence.
///
/// This type never requests TCC access, activates the app, or moves focus.
@MainActor
final class NativeOnScreenFrameWitness {
    private struct PendingPresentation {
        let revision: String
        let expectedFingerprint: UInt64?
        let expectedPhaseMarker: NativeRenderedPhaseMarker?
        let sourceEvidenceAtMachTicks: UInt64?
    }

    private let window: NSWindow?
    private let ownedExternalWindow: (id: CGWindowID, pid: pid_t)?
    private let frameQueue = DispatchQueue(
        label: "com.824zzy.AgentVisor.fixture-frame-witness",
        qos: .userInitiated
    )
    private var stream: SCStream?
    private var output: NativeOnScreenFrameOutput?
    private var capturedWindowID: CGWindowID?
    private var pendingPresentation: PendingPresentation?

    private(set) var isPrimed = false
    private(set) var latestFingerprint: UInt64?
    private(set) var latestPhaseMarker: NativeRenderedPhaseMarker?
    private(set) var latestMarkerDiagnostics: String?
    private(set) var catalogWindowIsOnScreen: Bool?
    private(set) var parsedFrameCount = 0
    /// Test-only trace of every parsed frame. Acceptance must inspect the
    /// complete sequence so an intermediate stale phase cannot be hidden by
    /// waiting only for the expected final marker.
    var onFrame: ((NativeRenderedPhaseMarker?, UInt64, UInt64) -> Void)?
    var onReceipt: ((NativeOnScreenFrameReceipt) -> Void)?

    init(window: NSWindow) {
        self.window = window
        self.ownedExternalWindow = nil
    }

    /// The identity must come from the owned helper's private fixture receipt.
    /// No other window's pixels are captured, retained, or examined.
    init(fixtureWindowID: CGWindowID, ownerPID: pid_t) {
        self.window = nil
        self.ownedExternalWindow = (fixtureWindowID, ownerPID)
    }

    func start() async throws {
        guard #available(macOS 14.4, *) else {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }
        guard CGPreflightScreenCaptureAccess() else {
            throw NativeOnScreenFrameWitnessError.screenCaptureUnavailable
        }
        guard window.map({ $0.windowNumber > 0 && $0.isVisible }) == true || ownedExternalWindow != nil else {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }

        let content: SCShareableContent
        do {
            if ownedExternalWindow != nil {
                content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            } else {
                content = try await SCShareableContent.currentProcess
            }
        } catch {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }
        let windowID = ownedExternalWindow?.id ?? CGWindowID(window!.windowNumber)
        // The controller's nonactivating main-menu-level panel can be visible
        // through AppKit while ScreenCaptureKit reports `isOnScreen == false`
        // for the inactive test runner. Exact window identity plus the
        // AppKit visibility guard above remains the safety boundary; the
        // stream itself must still yield a complete displayed frame.
        guard let shareableWindow = content.windows.first(where: {
            $0.windowID == windowID && (ownedExternalWindow == nil
                || $0.owningApplication?.processID == ownedExternalWindow?.pid)
        }) else {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }
        catalogWindowIsOnScreen = shareableWindow.isOnScreen
        let filter = SCContentFilter(desktopIndependentWindow: shareableWindow)
        let scale = max(CGFloat(filter.pointPixelScale), 1)
        // A newly mapped nonactivating panel can have a transient empty
        // contentRect. Never latch a 1x1 capture stream for its whole cohort.
        // The exact owned window's bounds provide the same capture extent;
        // a complete frame still has to contain the actual rendered pixels.
        let extent = filter.contentRect.width > 1 && filter.contentRect.height > 1
            ? filter.contentRect.size : window?.frame.size ?? shareableWindow.frame.size
        guard extent.width > 1, extent.height > 1 else {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }
        let configuration = SCStreamConfiguration()
        configuration.width = Int(extent.width * scale)
        configuration.height = Int(extent.height * scale)
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 60)
        configuration.queueDepth = 3
        configuration.showsCursor = false
        configuration.capturesAudio = false
        configuration.ignoreShadowsSingleWindow = true

        let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
        let output = NativeOnScreenFrameOutput { [weak self] raw in
            Task { @MainActor [weak self] in
                self?.accept(raw)
            }
        }
        // Publish the owned identity before capture starts. A visible panel
        // can deliver its first frame while `startCapture` is invoking its
        // completion callback; dropping those frames makes a static fixture
        // appear to have no rendered output.
        self.stream = stream
        self.output = output
        capturedWindowID = windowID
        do {
            try stream.addStreamOutput(
                output,
                type: .screen,
                sampleHandlerQueue: frameQueue
            )
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                stream.startCapture { error in
                    if let error { continuation.resume(throwing: error) }
                    else { continuation.resume() }
                }
            }
        } catch {
            self.stream = nil
            self.output = nil
            capturedWindowID = nil
            throw NativeOnScreenFrameWitnessError.streamStartFailed
        }
    }

    func beginPresentation(
        revision: String,
        expectedFingerprint: UInt64? = nil,
        expectedPhaseMarker: NativeRenderedPhaseMarker? = nil,
        sourceEvidenceAtMachTicks: UInt64? = nil
    ) {
        guard !revision.isEmpty else { return }
        pendingPresentation = PendingPresentation(
            revision: revision,
            expectedFingerprint: expectedFingerprint,
            expectedPhaseMarker: expectedPhaseMarker,
            sourceEvidenceAtMachTicks: sourceEvidenceAtMachTicks
        )
    }

    func stop() async {
        guard let stream else { return }
        if let output {
            try? stream.removeStreamOutput(output, type: .screen)
        }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            stream.stopCapture { _ in continuation.resume() }
        }
        self.stream = nil
        self.output = nil
        self.capturedWindowID = nil
        self.pendingPresentation = nil
        self.isPrimed = false
        self.latestFingerprint = nil
        self.latestPhaseMarker = nil
        self.latestMarkerDiagnostics = nil
        self.catalogWindowIsOnScreen = nil
        self.parsedFrameCount = 0
        self.onFrame = nil
        self.onReceipt = nil
    }

    private func accept(_ frame: NativeOnScreenFrameRawFrame) {
        guard let capturedWindowID else { return }
        parsedFrameCount += 1
        latestFingerprint = frame.fingerprint
        latestPhaseMarker = frame.phaseMarker
        latestMarkerDiagnostics = frame.markerDiagnostics
        onFrame?(frame.phaseMarker, frame.fingerprint, frame.displayTimeMachTicks)
        if !isPrimed {
            isPrimed = true
            return
        }
        guard let pendingPresentation else { return }
        if let expectedFingerprint = pendingPresentation.expectedFingerprint,
           frame.fingerprint != expectedFingerprint { return }
        if let expectedPhaseMarker = pendingPresentation.expectedPhaseMarker,
           frame.phaseMarker != expectedPhaseMarker { return }
        if let sourceEvidenceAtMachTicks = pendingPresentation.sourceEvidenceAtMachTicks,
           frame.displayTimeMachTicks < sourceEvidenceAtMachTicks {
            return
        }
        self.pendingPresentation = nil
        onReceipt?(
            NativeOnScreenFrameReceipt(
                revision: pendingPresentation.revision,
                surface: .windowServerFrame,
                windowID: capturedWindowID,
                fingerprint: frame.fingerprint,
                phaseMarker: frame.phaseMarker,
                displayTimeMachTicks: frame.displayTimeMachTicks,
                receiptMachTicks: NativeMachClock.nowTicks(),
                sourceEvidenceAtMachTicks: pendingPresentation.sourceEvidenceAtMachTicks
            )
        )
    }
}

private final class NativeOnScreenFrameOutput: NSObject, SCStreamOutput {
    private let receive: (NativeOnScreenFrameRawFrame) -> Void

    init(receive: @escaping (NativeOnScreenFrameRawFrame) -> Void) {
        self.receive = receive
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen,
              let frame = frame(from: sampleBuffer) else { return }
        receive(frame)
    }

    private func frame(from sampleBuffer: CMSampleBuffer) -> NativeOnScreenFrameRawFrame? {
        guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
              let attachments = CMSampleBufferGetSampleAttachmentsArray(
                sampleBuffer,
                createIfNecessary: false
              ) as? [[SCStreamFrameInfo: Any]],
              let attachment = attachments.first,
              let statusRaw = (attachment[.status] as? NSNumber)?.intValue,
              SCFrameStatus(rawValue: statusRaw) == .complete,
              let displayTime = (attachment[.displayTime] as? NSNumber)?.uint64Value,
              displayTime > 0,
              let sample = Self.sample(of: imageBuffer) else { return nil }
        return NativeOnScreenFrameRawFrame(
            fingerprint: sample.fingerprint,
            phaseMarker: sample.phaseMarker,
            markerDiagnostics: sample.markerDiagnostics,
            displayTimeMachTicks: displayTime
        )
    }

    private static func sample(of imageBuffer: CVPixelBuffer) -> (
        fingerprint: UInt64,
        phaseMarker: NativeRenderedPhaseMarker?, markerDiagnostics: String
    )? {
        CVPixelBufferLockBaseAddress(imageBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(imageBuffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(imageBuffer) else { return nil }

        let height = CVPixelBufferGetHeight(imageBuffer)
        let width = CVPixelBufferGetWidth(imageBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(imageBuffer)
        guard width > 0, height > 0, bytesPerRow > 0 else { return nil }

        var hash: UInt64 = 1_469_598_103_934_665_603
        var markerCounts = [NativeRenderedPhaseMarker: Int]()
        let bytes = base.assumingMemoryBound(to: UInt8.self)
        for index in 0..<(height * bytesPerRow) {
            hash ^= UInt64(bytes[index])
            hash &*= 1_099_511_628_211
        }
        // bytesPerRow may include padding; marker coordinates must use the
        // visible pixel width reported by CoreVideo.
        let pixelWidth = width
        let markerWidth = pixelWidth
        let markerStartRow = 0
        let markerEndRow = height
        var diagnosticColors = [String: Int]()
        for row in markerStartRow..<min(markerEndRow, height) {
            for column in 0..<markerWidth {
                let offset = row * bytesPerRow + column * 4
                let blue = Int(bytes[offset])
                let green = Int(bytes[offset + 1])
                let red = Int(bytes[offset + 2])
                if red + green + blue > 30 {
                    let key = "\(red),\(green),\(blue)"
                    diagnosticColors[key, default: 0] += 1
                }
                guard let marker = phaseMarker(
                    red: red, green: green, blue: blue
                ) else { continue }
                markerCounts[marker, default: 0] += 1
            }
        }
        let marker = markerCounts
            .filter { $0.value >= 4 }
            .max { lhs, rhs in lhs.value < rhs.value }?.key
        let diagnostics = diagnosticColors
            .sorted { lhs, rhs in lhs.value > rhs.value }
            .prefix(6)
            .map { "\($0.key)x\($0.value)" }
            .joined(separator: ";")
        return (hash, marker, "\(width)x\(height):\(diagnostics)")
    }

    private static func phaseMarker(
        red: Int,
        green: Int,
        blue: Int
    ) -> NativeRenderedPhaseMarker? {
        let brightness = red + green + blue
        guard brightness > 60 else { return nil }
        if green >= red + 8, green >= blue + 8 {
            return .ready
        }
        if red > 130, green > 100, blue < 100, green >= blue + 80, abs(red - green) < 100 {
            return .needsYou
        }
        if red >= green + 20, green >= blue + 5 {
            return .working
        }
        return nil
    }
}

enum NativeMachClock {
    static func nowTicks() -> UInt64 { mach_absolute_time() }

    static func nanoseconds(from start: UInt64, to end: UInt64) -> UInt64 {
        guard end >= start else { return 0 }
        let timebase = Self.timebase
        return (end - start) * UInt64(timebase.numer) / UInt64(timebase.denom)
    }

    private static let timebase: mach_timebase_info_data_t = {
        var value = mach_timebase_info_data_t()
        mach_timebase_info(&value)
        return value
    }()
}
