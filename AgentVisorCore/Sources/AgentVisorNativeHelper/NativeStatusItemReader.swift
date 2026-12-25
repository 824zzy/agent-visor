import AppKit
import ApplicationServices

/// Reads other apps' status item frames through Accessibility, off the main thread.
///
/// From macOS 27 status items are drawn into the menu bar window, so the window
/// list no longer reports them. Each app's `AXExtrasMenuBar` still does. Asking
/// every running app takes over a second, so a full scan only records which
/// processes own status items; later reads ask just those owners again.
/// Layout uses the last published frames and never waits on Accessibility.
final class NativeStatusItemReader: @unchecked Sendable {
    private enum Reading {
        case items([CGRect])
        /// The app did not answer in time, or answered with an error.
        case unreadable
    }

    /// A full scan also runs this often, for apps that add an item while running.
    private let fullScanInterval: TimeInterval
    private let messagingTimeout: Float = 0.05
    private let queue = DispatchQueue(
        label: "com.824zzy.AgentVisor.native-helper.status-items",
        qos: .utility
    )
    /// Runs on the main queue when a read changes the published frames.
    private let framesChanged: @Sendable () -> Void
    private let lock = NSLock()

    // Guarded by `lock`.
    private var publishedFrames: [CGRect] = []
    private var readInFlight = false
    private var fullScanRequested = true

    // Used only on `queue`.
    private var framesByOwner: [pid_t: [CGRect]] = [:]
    private var lastFullScan = Date.distantPast

    init(fullScanInterval: TimeInterval = 15, framesChanged: @escaping @Sendable () -> Void) {
        self.fullScanInterval = fullScanInterval
        self.framesChanged = framesChanged
    }

    /// Frames from the latest completed read, in CoreGraphics global coordinates.
    var frames: [CGRect] {
        lock.lock()
        defer { lock.unlock() }
        return publishedFrames
    }

    /// Starts a read unless one is already running.
    func refresh() {
        lock.lock()
        guard !readInFlight else {
            lock.unlock()
            return
        }
        readInFlight = true
        let fullScan = fullScanRequested
        fullScanRequested = false
        lock.unlock()
        queue.async { [self] in
            let frames = read(fullScan: fullScan)
            lock.lock()
            let changed = frames != publishedFrames
            publishedFrames = frames
            readInFlight = false
            lock.unlock()
            if changed { DispatchQueue.main.async(execute: framesChanged) }
        }
    }

    /// The set of status item owners may have changed (an app launched or quit).
    func requestFullScan() {
        lock.lock()
        fullScanRequested = true
        lock.unlock()
    }

    private func read(fullScan: Bool) -> [CGRect] {
        guard AXIsProcessTrusted() else {
            framesByOwner = [:]
            return []
        }
        let now = Date()
        if fullScan || now.timeIntervalSince(lastFullScan) >= fullScanInterval {
            // The helper's own icon is known in-process, and Accessibility
            // requests to this process would wait on its main thread.
            let ownPID = ProcessInfo.processInfo.processIdentifier
            var owners: [pid_t: [CGRect]] = [:]
            for pid in NSWorkspace.shared.runningApplications.map(\.processIdentifier) where pid != ownPID {
                switch statusItemFrames(of: pid) {
                case .items(let frames) where !frames.isEmpty: owners[pid] = frames
                case .items: break
                // A busy app keeps its last known items, so the tray never
                // looks emptier than it is.
                case .unreadable: if let known = framesByOwner[pid] { owners[pid] = known }
                }
            }
            framesByOwner = owners
            lastFullScan = now
        } else {
            for pid in Array(framesByOwner.keys) {
                if case .items(let frames) = statusItemFrames(of: pid) {
                    framesByOwner[pid] = frames
                }
            }
        }
        return framesByOwner.keys.sorted().flatMap { framesByOwner[$0] ?? [] }
    }

    private func statusItemFrames(of pid: pid_t) -> Reading {
        let application = AXUIElementCreateApplication(pid)
        var extrasValue: CFTypeRef?
        switch copyAttribute(application, "AXExtrasMenuBar", into: &extrasValue) {
        case .success: break
        // The app has no status items.
        case .noValue, .attributeUnsupported: return .items([])
        default: return .unreadable
        }
        guard let extrasValue, CFGetTypeID(extrasValue) == AXUIElementGetTypeID() else {
            return .unreadable
        }
        var childrenValue: CFTypeRef?
        guard copyAttribute(extrasValue as! AXUIElement, kAXChildrenAttribute, into: &childrenValue) == .success,
              let items = childrenValue as? [AXUIElement] else { return .unreadable }
        var frames: [CGRect] = []
        for item in items {
            guard let frame = frame(of: item) else { return .unreadable }
            frames.append(frame)
        }
        return .items(frames)
    }

    /// Each element carries its own timeout, so set it before every request.
    private func copyAttribute(_ element: AXUIElement, _ name: String, into value: inout CFTypeRef?) -> AXError {
        AXUIElementSetMessagingTimeout(element, messagingTimeout)
        return AXUIElementCopyAttributeValue(element, name as CFString, &value)
    }

    private func frame(of element: AXUIElement) -> CGRect? {
        var positionValue: CFTypeRef?
        var sizeValue: CFTypeRef?
        guard copyAttribute(element, kAXPositionAttribute, into: &positionValue) == .success,
              copyAttribute(element, kAXSizeAttribute, into: &sizeValue) == .success,
              let positionValue, let sizeValue,
              CFGetTypeID(positionValue) == AXValueGetTypeID(),
              CFGetTypeID(sizeValue) == AXValueGetTypeID() else { return nil }
        var position = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &position),
              AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) else { return nil }
        return CGRect(origin: position, size: size)
    }
}
