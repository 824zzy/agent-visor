import AppKit
import ApplicationServices

/// Reads other apps' status item frames through Accessibility, off the main thread.
///
/// From macOS 27 status items are drawn into the menu bar window, so the window
/// list no longer reports them. Each app's `AXExtrasMenuBar` still does. Asking
/// every running app takes over a second, so a full scan only records which
/// processes own status items; later reads check known owners and new apps.
/// Layout uses the last published frames and never waits on Accessibility.
final class NativeStatusItemReader: @unchecked Sendable {
    /// Some accessory apps have no workspace launch notification. Compare PIDs
    /// on every refresh and allow new apps time to install their first item.
    struct OwnerCache {
        private var previousPIDs: Set<pid_t> = []
        private var launchingUntil: [pid_t: TimeInterval] = [:]
        private var framesByOwner: [pid_t: [CGRect]] = [:]
        private var lastFullScan: TimeInterval?

        mutating func refresh(
            running: Set<pid_t>, now: TimeInterval, read: (pid_t) -> [CGRect]?
        ) -> [CGRect] {
            let fullScan = lastFullScan.map { now - $0 >= 15 } ?? true
            if lastFullScan != nil {
                for pid in running.subtracting(previousPIDs) {
                    launchingUntil[pid] = now + 3
                }
            }
            previousPIDs = running
            if fullScan { lastFullScan = now }
            launchingUntil = launchingUntil.filter { running.contains($0.key) && now < $0.value }
            framesByOwner = framesByOwner.filter { running.contains($0.key) }
            let candidates = fullScan ? running : Set(framesByOwner.keys).union(launchingUntil.keys)
            for pid in candidates {
                // A timeout keeps the previous frames. An empty result clears them.
                guard let frames = read(pid) else { continue }
                framesByOwner[pid] = frames.isEmpty ? nil : frames
            }
            return framesByOwner.keys.sorted().flatMap { framesByOwner[$0] ?? [] }
        }
    }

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

    // Used only on the serial reader queue.
    private var owners = OwnerCache()

    init(framesChanged: @escaping @Sendable () -> Void) {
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
        lock.unlock()
        queue.async { [self] in
            let frames = read()
            lock.lock()
            let changed = frames != publishedFrames
            publishedFrames = frames
            readInFlight = false
            lock.unlock()
            if changed { DispatchQueue.main.async(execute: framesChanged) }
        }
    }

    private func read() -> [CGRect] {
        guard AXIsProcessTrusted() else {
            owners = OwnerCache()
            return []
        }
        // The helper's icon is known in-process. AX requests to ourselves
        // would wait on the main thread.
        var running = Set(NSWorkspace.shared.runningApplications.map(\.processIdentifier))
        running.remove(ProcessInfo.processInfo.processIdentifier)
        return owners.refresh(
            running: running, now: ProcessInfo.processInfo.systemUptime, read: statusItemFrames
        )
    }

    /// nil means unreadable, while an empty array confirms there are no items.
    private func statusItemFrames(of pid: pid_t) -> [CGRect]? {
        let application = AXUIElementCreateApplication(pid)
        var extrasValue: CFTypeRef?
        switch copyAttribute(application, "AXExtrasMenuBar", into: &extrasValue) {
        case .success: break
        // The app has no status items.
        case .noValue, .attributeUnsupported: return []
        default: return nil
        }
        guard let extrasValue, CFGetTypeID(extrasValue) == AXUIElementGetTypeID() else {
            return nil
        }
        var childrenValue: CFTypeRef?
        guard copyAttribute(extrasValue as! AXUIElement, kAXChildrenAttribute, into: &childrenValue) == .success,
              let items = childrenValue as? [AXUIElement] else { return nil }
        var frames: [CGRect] = []
        for item in items {
            guard let frame = frame(of: item) else { return nil }
            frames.append(frame)
        }
        return frames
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
