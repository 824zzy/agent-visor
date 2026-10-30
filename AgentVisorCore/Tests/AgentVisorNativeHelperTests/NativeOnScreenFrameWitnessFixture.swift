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

struct NativeOnScreenFrameReceipt: Equatable, Sendable {
    let revision: String
    let surface: NativeRenderedAppearanceSurface
    let windowID: CGWindowID
    let fingerprint: UInt64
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
/// is delivered only when a complete frame's pixels differ from the previous
/// complete frame and its WindowServer `displayTime` is available.
///
/// This type never requests TCC access, activates the app, or moves focus.
@MainActor
final class NativeOnScreenFrameWitness {
    private struct PendingPresentation {
        let revision: String
        let sourceEvidenceAtMachTicks: UInt64?
    }

    private let window: NSWindow
    private let frameQueue = DispatchQueue(
        label: "com.824zzy.AgentVisor.fixture-frame-witness",
        qos: .userInitiated
    )
    private var stream: SCStream?
    private var output: NativeOnScreenFrameOutput?
    private var capturedWindowID: CGWindowID?
    private var lastFingerprint: UInt64?
    private var pendingPresentation: PendingPresentation?

    private(set) var isPrimed = false
    var onReceipt: ((NativeOnScreenFrameReceipt) -> Void)?

    init(window: NSWindow) {
        self.window = window
    }

    func start() async throws {
        guard #available(macOS 14.4, *) else {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }
        guard CGPreflightScreenCaptureAccess() else {
            throw NativeOnScreenFrameWitnessError.screenCaptureUnavailable
        }
        guard window.windowNumber > 0, window.isVisible else {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }

        let content: SCShareableContent
        do {
            content = try await SCShareableContent.currentProcess
        } catch {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }
        let windowID = CGWindowID(window.windowNumber)
        guard let shareableWindow = content.windows.first(where: {
            $0.windowID == windowID && $0.isOnScreen
        }) else {
            throw NativeOnScreenFrameWitnessError.fixtureWindowUnavailable
        }
        let filter = SCContentFilter(desktopIndependentWindow: shareableWindow)
        let scale = max(CGFloat(filter.pointPixelScale), 1)
        let configuration = SCStreamConfiguration()
        configuration.width = max(Int(filter.contentRect.width * scale), 1)
        configuration.height = max(Int(filter.contentRect.height * scale), 1)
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
            throw NativeOnScreenFrameWitnessError.streamStartFailed
        }

        self.stream = stream
        self.output = output
        capturedWindowID = windowID
    }

    func beginPresentation(revision: String, sourceEvidenceAtMachTicks: UInt64? = nil) {
        guard !revision.isEmpty else { return }
        pendingPresentation = PendingPresentation(
            revision: revision,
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
        self.lastFingerprint = nil
        self.isPrimed = false
    }

    private func accept(_ frame: NativeOnScreenFrameRawFrame) {
        guard let capturedWindowID else { return }
        guard let previous = lastFingerprint else {
            lastFingerprint = frame.fingerprint
            isPrimed = true
            return
        }
        guard previous != frame.fingerprint else { return }
        lastFingerprint = frame.fingerprint
        guard let pendingPresentation else { return }
        self.pendingPresentation = nil
        onReceipt?(
            NativeOnScreenFrameReceipt(
                revision: pendingPresentation.revision,
                surface: .windowServerFrame,
                windowID: capturedWindowID,
                fingerprint: frame.fingerprint,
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
              let frame = Self.frame(from: sampleBuffer) else { return }
        receive(frame)
    }

    private static func frame(from sampleBuffer: CMSampleBuffer) -> NativeOnScreenFrameRawFrame? {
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
              let fingerprint = fingerprint(of: imageBuffer) else { return nil }
        return NativeOnScreenFrameRawFrame(
            fingerprint: fingerprint,
            displayTimeMachTicks: displayTime
        )
    }

    private static func fingerprint(of imageBuffer: CVPixelBuffer) -> UInt64? {
        CVPixelBufferLockBaseAddress(imageBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(imageBuffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(imageBuffer) else { return nil }

        let height = CVPixelBufferGetHeight(imageBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(imageBuffer)
        guard height > 0, bytesPerRow > 0 else { return nil }

        var hash: UInt64 = 1_469_598_103_934_665_603
        let bytes = base.assumingMemoryBound(to: UInt8.self)
        for index in 0..<(height * bytesPerRow) {
            hash ^= UInt64(bytes[index])
            hash &*= 1_099_511_628_211
        }
        return hash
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
