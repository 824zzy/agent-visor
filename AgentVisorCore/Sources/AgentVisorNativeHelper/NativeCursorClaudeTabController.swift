import AgentVisorCore
import AppKit
import ApplicationServices
import Darwin
import Foundation

enum NativeCursorClaudeTabController {
    struct Window {
        let handle: Int
        let title: String
        let document: String?
        var frame: CGRect? = nil
        /// AXError raw value when AXTitle could not be read; `title` is then empty
        /// because Cursor did not answer, not because the window has no title.
        var titleError: Int32? = nil
    }

    struct Tab {
        let handle: Int
        let title: String
        let selected: Bool
    }

    struct Environment {
        let workerMatches: () -> Bool
        let windows: () -> [Window]
        let tabs: (Int, Int) -> [Tab]
        let selectedSessionMatches: (Int) -> Bool
        let raise: (Int) -> Void
        let isFocused: (Int) -> Bool
        let select: (Int, Int, () -> Bool) -> Bool
        let wait: (() -> Bool) -> Bool
        let focusComposer: (Int, () -> Bool) -> Bool
        var waitForInput: ((() -> Bool) -> Bool)?
        var tabReadFailure: (Int) -> Failure? = { _ in nil }
        /// AXError raw value when the last AXWindows read failed.
        var windowListError: () -> Int32? = { nil }
        /// The longer wait used only while window evidence is unreadable.
        var waitForWindows: ((() -> Bool) -> Bool)?
        /// What the last tab click attempt saw.
        var tabHitEvidence: () -> NativeHelperCursorTabHitEvidence? = { nil }
        /// What the last tab-strip read of a window saw.
        var tabStripRead: (Int) -> TabStripRead? = { _ in nil }
        /// Attempts per request. Each attempt re-verifies everything from a fresh read.
        var attempts = 3
        /// Lets Cursor settle before a fresh attempt.
        var retryPause: () -> Void = {}
    }

    /// One tab-strip read, without titles. The controller adds stage and timing.
    struct TabStripRead: Equatable {
        var groupCount = 0
        var groups: [NativeHelperCursorTabStripEvidence.Group] = []
        var readErrors: [Int32: Int] = [:]
        var reusedBinding = false
    }

    /// Where a request's tab-strip reads are, for the failure reply.
    private final class TabStripProgress {
        let started = ProcessInfo.processInfo.systemUptime
        var stage: NativeHelperCursorTabStripEvidence.Stage = .initialBinding
        var reads = 0
        var lastWindow: Int?
        /// Set once the exact tab is selected. After that the person may have
        /// moved on, so the request never starts over.
        var selectionConfirmed = false
    }

    struct TabPointer {
        let frame: () -> CGRect?
        let reveal: () -> Bool
        let hitsTab: (CGPoint) -> Bool
    }

    /// What one tab click attempt saw. The live layer fills hit and focus details.
    final class TabHitTrace {
        typealias Step = NativeHelperCursorTabHitEvidence.Step
        private let started = ProcessInfo.processInfo.systemUptime
        var step: Step = .tabNotCurrent
        var tabFrame: CGRect?
        var hitChecks = 0
        var lastHit: NativeHelperCursorTabHitEvidence.Hit?
        var slowestHitMs = 0
        var revealError: Int32?
        var focusError: Int32?

        func record(_ hit: NativeHelperCursorTabHitEvidence.Hit) {
            hitChecks += 1
            lastHit = hit
            slowestHitMs = max(slowestHitMs, hit.durationMs)
        }

        var evidence: NativeHelperCursorTabHitEvidence {
            .init(step: step, tabFrame: tabFrame.map(NativeHelperCursorTabHitEvidence.Frame.init), hitChecks: hitChecks,
                  lastHit: lastHit, slowestHitMs: slowestHitMs, revealError: revealError.map(Int.init),
                  focusError: focusError.map(Int.init),
                  elapsedMs: Int(((ProcessInfo.processInfo.systemUptime - started) * 1_000).rounded()))
        }
    }

    @discardableResult
    static func selectTab(using pointer: TabPointer, trace: TabHitTrace? = nil, isCurrent: () -> Bool,
                          activate: (CGPoint) -> Bool) -> Bool {
        func readFrame() -> CGRect? {
            let frame = pointer.frame()
            if let frame { trace?.tabFrame = frame }
            return frame
        }
        func verifiedClickLocation(_ frame: CGRect) -> CGPoint? {
            guard frame.width > 8, frame.height > 8, frame.minX.isFinite, frame.midY.isFinite else {
                trace?.step = .frameTooSmall
                return nil
            }
            let location = CGPoint(x: frame.minX + min(24, frame.width / 2), y: frame.midY)
            guard pointer.hitsTab(location) else {
                trace?.step = .hitMissed
                return nil
            }
            return location
        }
        func refuse(_ step: TabHitTrace.Step) -> Bool {
            trace?.step = step
            return false
        }
        guard isCurrent() else { return refuse(.tabNotCurrent) }
        guard let frame = readFrame() else { return refuse(.frameUnreadable) }
        guard frame.height > 8 else { return refuse(.frameTooSmall) }
        var location = verifiedClickLocation(frame)
        if location == nil {
            // Cursor leaves offscreen tabs in its AX tab group with a clipped
            // frame. A sliver can also be covered by the tab strip's toolbar.
            // Reveal the already-bound AX element and verify its new hit point.
            guard isCurrent() else { return refuse(.tabNotCurrent) }
            guard pointer.reveal() else { return refuse(.revealFailed) }
            // On timeout the trace keeps the check that refused last.
            guard waitFor({
                guard let frame = readFrame() else {
                    trace?.step = .frameUnreadable
                    return false
                }
                location = verifiedClickLocation(frame)
                return location != nil
            }) else { return false }
        }
        guard let location, isCurrent() else { return refuse(.tabNotCurrent) }
        guard pointer.hitsTab(location) else { return refuse(.hitMissed) }
        trace?.step = .clickPosted
        guard activate(location) else {
            // The activation closure names its own refusal; keep a default if it did not.
            if trace?.step == .clickPosted { trace?.step = .keyEventUnavailable }
            return false
        }
        return true
    }

    private enum Binding {
        case tab(Window, Tab)
        case selectedSession(Window)
    }

    struct Failure: Error, Equatable {
        let reason: String
        private(set) var windowEvidence: NativeHelperCursorWindowEvidence?
        private(set) var tabHitEvidence: NativeHelperCursorTabHitEvidence?
        private(set) var tabStripEvidence: NativeHelperCursorTabStripEvidence?

        private init(_ reason: String) {
            self.reason = reason
        }

        static func == (lhs: Self, rhs: Self) -> Bool { lhs.reason == rhs.reason }

        func with(_ evidence: NativeHelperCursorWindowEvidence) -> Self {
            var failure = self
            failure.windowEvidence = evidence
            return failure
        }

        func with(tabHit evidence: NativeHelperCursorTabHitEvidence?) -> Self {
            var failure = self
            failure.tabHitEvidence = evidence
            return failure
        }

        func with(tabStrip evidence: NativeHelperCursorTabStripEvidence?) -> Self {
            var failure = self
            failure.tabStripEvidence = evidence
            return failure
        }

        /// Failures decided by reading Cursor's editor tab strip.
        var isTabStripRead: Bool {
            [.tabScanDeadline, .tabScanBudget, .tabGroupMissing, .tabGroupAmbiguous, .tabChildrenInvalid,
             .tabTitleMissing, .tabTitleAmbiguous].contains(self)
        }

        /// Cursor was slow or not ready, rather than showing a different target:
        /// the raise did not take, keyboard focus or the Space key did not land,
        /// or the tab strip read came back short. A fresh attempt re-verifies
        /// window, workspace, worker and tab. A changed identity (replaced tab,
        /// another window, a different selected session), a mismatch or ambiguity
        /// never retries, and unreadable windows already had their long wait.
        var isTransient: Bool {
            [.activationFailed, .windowFocusLost, .tabHitUnavailable, .selectionUnconfirmed].contains(self)
                || isIncompleteTabStrip
        }

        /// A tab-strip read that saw too little rather than something different.
        /// Cursor can answer slowly or redraw the strip just after it is raised.
        var isIncompleteTabStrip: Bool {
            [.tabScanDeadline, .tabScanBudget, .tabGroupMissing, .tabChildrenInvalid, .tabTitleMissing].contains(self)
        }

        static let invalidTarget = Self("invalid_target")
        static let accessibilityUnavailable = Self("cursor_accessibility_unavailable")
        static let tabBindingUnavailable = Self("cursor_tab_binding_unavailable")
        static let activationFailed = Self("activation_failed")
        static let workerChanged = Self("cursor_worker_changed")
        static let windowBindingChanged = Self("cursor_window_binding_changed")
        static let windowFocusLost = Self("cursor_window_focus_lost")
        static let tabHandleChanged = Self("cursor_tab_handle_changed")
        static let selectedSessionChanged = Self("cursor_selected_session_changed")
        static let tabHitUnavailable = Self("cursor_tab_hit_unavailable")
        static let selectionUnconfirmed = Self("cursor_selection_unconfirmed")
        static let inputFocusUnconfirmed = Self("cursor_input_focus_unconfirmed")
        static let windowMissing = Self("cursor_window_missing")
        static let workspaceTitleMismatch = Self("cursor_workspace_title_mismatch")
        /// Cursor did not answer an AXWindows or AXTitle read: missing evidence.
        static let windowUnreadable = Self("cursor_window_unreadable")
        static let workspaceDocumentMismatch = Self("cursor_workspace_document_mismatch")
        static let windowAmbiguous = Self("cursor_window_ambiguous")
        static let tabScanDeadline = Self("cursor_tab_scan_deadline")
        static let tabScanBudget = Self("cursor_tab_scan_budget")
        static let tabGroupMissing = Self("cursor_tab_group_missing")
        static let tabGroupAmbiguous = Self("cursor_tab_group_ambiguous")
        static let tabChildrenInvalid = Self("cursor_tab_children_invalid")
        static let tabTitleMissing = Self("cursor_tab_title_missing")
        static let tabTitleAmbiguous = Self("cursor_tab_title_ambiguous")
    }

    static func focusResponse(id: String, target: NativeHelperCursorClaudeTabTarget, environment: Environment? = nil)
        -> NativeHelperResponse {
        let (failure, retried, selected) = focusAttempts(target, environment: environment)
        let retriedAfter = retried.map(\.reason)
        guard let failure else { return .accepted(id: id, retriedAfter: retriedAfter) }
        // The tab was selected and only its message field failed. When Claude Code's
        // extension host in Cursor has stopped, the tab still renders but its field
        // never takes focus, so say what worked and how to recover.
        let inputNotReady = failure == .inputFocusUnconfirmed || (selected && failure == .windowFocusLost)
        let message = if inputNotReady {
            "The tab is open in Cursor, but its message field didn’t respond. Click it to type. "
                + "If the tab says Claude Code stopped responding, run “Developer: Restart Extension Host” in Cursor."
        } else if failure == .windowUnreadable {
            "Cursor didn’t respond in time. Try again in a moment."
        } else {
            "Agent Visor couldn’t verify selection of this Claude Code tab in Cursor. Select it directly in Cursor."
        }
        return .error(id: id, code: .failed, message: message, reason: failure.reason,
                      windowEvidence: failure.windowEvidence, tabHitEvidence: failure.tabHitEvidence,
                      tabStripEvidence: failure.tabStripEvidence, retriedAfter: retriedAfter)
    }

    static func focus(_ target: NativeHelperCursorClaudeTabTarget, environment: Environment? = nil) -> Bool {
        focusAttempts(target, environment: environment).failure == nil
    }

    /// No new attempt starts this long after the request began, so the reply
    /// stays well inside the server's wait for it.
    private static let retryWindow: TimeInterval = 2.5

    /// Cursor answers Accessibility slowly, rebuilds its tab strip, or drops a key
    /// while it activates. Each of those clears within a moment, so run the whole
    /// verified focus again from fresh Accessibility state instead of asking the
    /// person to select the tab by hand. Returns the final failure, the earlier ones, and whether the last attempt selected the tab.
    private static func focusAttempts(_ target: NativeHelperCursorClaudeTabTarget, environment injected: Environment?)
        -> (failure: Failure?, retried: [Failure], selected: Bool) {
        guard target.isValid else { return (.invalidTarget, [], false) }
        let started = ProcessInfo.processInfo.systemUptime
        var retried: [Failure] = []
        while true {
            // A fresh live environment drops bound tab groups and cached elements.
            guard let environment = injected ?? liveEnvironment(target) else {
                return (.accessibilityUnavailable, retried, false)
            }
            let progress = TabStripProgress()
            let failure = focusFailure(target, environment: environment, progress: progress)
            guard let failure, failure.isTransient, !progress.selectionConfirmed, retried.count + 1 < environment.attempts,
                  ProcessInfo.processInfo.systemUptime - started < retryWindow else {
                return (failure, retried, progress.selectionConfirmed)
            }
            retried.append(failure)
            environment.retryPause()
        }
    }

    private static func focusFailure(_ target: NativeHelperCursorClaudeTabTarget, environment: Environment,
                                     progress: TabStripProgress) -> Failure? {
        let failure = focusFailure(target, in: environment, progress: progress)
        guard let failure, failure.isTabStripRead, failure.tabStripEvidence == nil,
              let window = progress.lastWindow, let read = environment.tabStripRead(window) else { return failure }
        return failure.with(tabStrip: .init(
            stage: progress.stage, reads: progress.reads, reusedBinding: read.reusedBinding,
            groupCount: read.groupCount, groups: read.groups,
            readErrors: read.readErrors.map { .init(code: Int($0.key), count: $0.value) },
            elapsedMs: Int(((ProcessInfo.processInfo.systemUptime - progress.started) * 1_000).rounded())))
    }

    private static func focusFailure(_ target: NativeHelperCursorClaudeTabTarget, in environment: Environment,
                                     progress: TabStripProgress) -> Failure? {
        let workspaceName = URL(fileURLWithPath: target.workspace).lastPathComponent
        let workspaceTitleSegment = " — " + workspaceName
        var bindingFailure: Failure = .windowMissing
        func titleMatches(_ title: String) -> Bool {
            // Cursor can append editor decorations after the workspace name.
            title == workspaceName || title.hasSuffix(workspaceTitleSegment) || title.contains(workspaceTitleSegment + " — ")
        }
        let started = ProcessInfo.processInfo.systemUptime
        var windowReads = 0
        var slowestRead: TimeInterval = 0
        var lastWindows: [Window] = []
        var lastWindowListError: Int32?
        func readWindows() -> [Window] {
            let readStarted = ProcessInfo.processInfo.systemUptime
            lastWindows = environment.windows()
            lastWindowListError = environment.windowListError()
            slowestRead = max(slowestRead, ProcessInfo.processInfo.systemUptime - readStarted)
            windowReads += 1
            return lastWindows
        }
        /// Window-stage failures carry what the last read saw, without titles or paths.
        func withWindowEvidence(_ failure: Failure, _ stage: NativeHelperCursorWindowEvidence.Stage) -> Failure {
            guard [.windowMissing, .windowUnreadable, .workspaceTitleMismatch, .workspaceDocumentMismatch,
                   .windowAmbiguous].contains(failure) else { return failure }
            let milliseconds = { (interval: TimeInterval) in Int((interval * 1_000).rounded()) }
            return failure.with(.init(
                verificationStage: stage, windowReads: windowReads,
                waitedMs: milliseconds(ProcessInfo.processInfo.systemUptime - started),
                slowestReadMs: milliseconds(slowestRead), windowListError: lastWindowListError.map(Int.init),
                windows: lastWindows.map { window in
                    .init(titleError: window.titleError.map(Int.init), titleLength: window.title.count,
                          hasWorkspaceName: window.title.contains(workspaceName), titleMatches: titleMatches(window.title))
                }
            ))
        }
        func compatibleWindows() -> [Window] {
            // A document path disambiguates windows with the same workspace
            // name. Keep windows with missing paths in the ambiguity check.
            let windows = readWindows()
            // An unanswered read is missing evidence, never a different workspace.
            let unreadable = lastWindowListError != nil || windows.contains { $0.titleError != nil }
            bindingFailure = unreadable ? .windowUnreadable : windows.isEmpty ? .windowMissing : .workspaceTitleMismatch
            return windows.filter { window in
                guard titleMatches(window.title) else { return false }
                bindingFailure = .workspaceDocumentMismatch
                guard let document = window.document else { return true }
                return document == target.workspace || document.hasPrefix(target.workspace + "/")
            }
        }
        func candidateWindows() -> (windows: [Window], ambiguous: Bool) {
            let compatible = compatibleWindows()
            guard !compatible.isEmpty else { return ([], false) }
            let documented = compatible.filter { $0.document != nil }
            if !documented.isEmpty { return (documented, false) }
            // Cursor drops AXDocument while a Claude webview owns focus. A
            // unique workspace-title candidate can still be bound by the
            // unique live tab title below. The saved
            // frame is only a disambiguator; it is not live identity and may
            // be stale after a display or window-layout change.
            if compatible.count == 1 { return (compatible, false) }
            guard let expected = target.windowFrame else { return ([], true) }
            let framed = compatible.filter { window in
                guard let live = window.frame else { return false }
                return abs(live.minX - expected.x) <= 2 && abs(live.minY - expected.y) <= 2
                    && abs(live.width - expected.width) <= 2 && abs(live.height - expected.height) <= 2
            }
            return framed.count == 1 ? (framed, false) : ([], true)
        }
        func exactBindings(in windows: [Window]) -> [(window: Window, tab: Tab)] {
            windows.compactMap { window in
                progress.reads += 1
                progress.lastWindow = window.handle
                let tabs = environment.tabs(window.handle, target.group)
                if let failure = environment.tabReadFailure(window.handle) {
                    bindingFailure = failure
                    return nil
                }
                switch liveTab(titled: target.title, in: tabs) {
                case .success(let tab): return (window, tab)
                case .failure(let failure):
                    bindingFailure = failure
                    return nil
                }
            }
        }
        func windowBindingFailure(_ window: Window) -> Failure? {
            let candidates = candidateWindows()
            guard !candidates.ambiguous else { return .windowAmbiguous }
            guard !candidates.windows.isEmpty else { return bindingFailure }
            guard candidates.windows.contains(where: { $0.handle == window.handle }) else {
                return .windowBindingChanged
            }
            let bindings = exactBindings(in: candidates.windows)
            if bindings.isEmpty, candidates.windows.count == 1 { return bindingFailure }
            guard bindings.count == 1, bindings[0].window.handle == window.handle else {
                return .windowBindingChanged
            }
            return nil
        }
        func selectedSessionWindow() -> Window? {
            let candidates = candidateWindows()
            guard !candidates.ambiguous else { return nil }
            let matches = candidates.windows.filter { environment.selectedSessionMatches($0.handle) }
            return matches.count == 1 ? matches[0] : nil
        }
        var initial: Binding?
        var invalidObservation: Failure?
        /// A swapped-out Cursor can leave reads unanswered past the ordinary
        /// wait. Keep waiting only while the evidence is unreadable.
        func waitPastUnreadableWindows(_ check: () -> Bool, unreadable: () -> Bool) -> Bool {
            if environment.wait(check) { return true }
            guard unreadable(), let waitForWindows = environment.waitForWindows else { return false }
            return waitForWindows(check)
        }
        func observeInitialBinding() -> Bool {
            guard environment.workerMatches() else {
                invalidObservation = .workerChanged
                return true
            }
            let candidates = candidateWindows()
            if candidates.ambiguous {
                invalidObservation = .windowAmbiguous
                return true
            }
            guard !candidates.windows.isEmpty else { return false }
            let bindings = exactBindings(in: candidates.windows)
            if bindings.count > 1 {
                invalidObservation = .tabBindingUnavailable
                return true
            }
            if let binding = bindings.first {
                initial = .tab(binding.window, binding.tab)
                return true
            }
            // Cursor persists a renamed webview title and updates its
            // Accessibility tab label asynchronously. The selected webview's
            // exact Claude session UUID is stronger identity than either
            // mutable title, so it may safely bind the already selected tab.
            let selected = candidates.windows.filter { environment.selectedSessionMatches($0.handle) }
            if selected.count > 1 {
                invalidObservation = .tabBindingUnavailable
                return true
            }
            guard let window = selected.first else { return false }
            initial = .selectedSession(window)
            return true
        }
        guard waitPastUnreadableWindows(observeInitialBinding,
                                        unreadable: { invalidObservation == nil && bindingFailure == .windowUnreadable }),
              invalidObservation == nil, let initial else {
            return withWindowEvidence(invalidObservation ?? bindingFailure, .initialBinding)
        }
        // Selection is complete. This loop may focus only the message field; losing
        // the original binding ends the operation even if it reappears later.
        func focusInput(in window: Window, selectionFailure: () -> Failure?) -> Failure? {
            progress.selectionConfirmed = true
            var lostBinding: Failure?
            func stillSelected() -> Bool {
                if lostBinding == nil { lostBinding = selectionFailure() }
                return lostBinding == nil
            }
            var focused = false
            let wait = environment.waitForInput ?? environment.wait
            _ = wait {
                guard stillSelected() else { return true }
                focused = environment.focusComposer(window.handle, stillSelected)
                return !stillSelected() || focused
            }
            guard stillSelected() else { return lostBinding }
            return focused ? nil : .inputFocusUnconfirmed
        }

        if case .selectedSession(let window) = initial {
            environment.raise(window.handle)
            var verificationFailure: Failure?
            func sessionStillMatches() -> Bool {
                if !environment.isFocused(window.handle) {
                    verificationFailure = .windowFocusLost
                } else if !environment.workerMatches() {
                    verificationFailure = .workerChanged
                } else {
                    verificationFailure = selectedSessionWindow()?.handle == window.handle ? nil : .selectedSessionChanged
                }
                return verificationFailure == nil
            }
            guard environment.wait(sessionStillMatches) else {
                return verificationFailure == .windowFocusLost ? .activationFailed : verificationFailure ?? .selectedSessionChanged
            }
            return focusInput(in: window) {
                sessionStillMatches() ? nil : verificationFailure
            }
        }
        guard case .tab(let window, let tab) = initial else { return .tabBindingUnavailable }
        environment.raise(window.handle)
        guard environment.wait({ environment.isFocused(window.handle) }) else { return .activationFailed }
        // Cursor may briefly return no AXWindows just after activation. Wait only for
        // missing evidence. A different window, workspace or tab ends this request.
        var revalidationFailure: Failure?
        progress.stage = .revalidation
        _ = waitPastUnreadableWindows({
            guard environment.isFocused(window.handle) else {
                revalidationFailure = .windowFocusLost
                return true
            }
            guard environment.workerMatches() else {
                revalidationFailure = .workerChanged
                return true
            }
            revalidationFailure = windowBindingFailure(window)
            // Missing evidence waits; a different window, workspace or tab ends the request.
            guard let failure = revalidationFailure else { return true }
            return failure != .windowMissing && failure != .windowUnreadable && !failure.isIncompleteTabStrip
        }, unreadable: { revalidationFailure == .windowUnreadable })
        if let failure = revalidationFailure { return withWindowEvidence(failure, .revalidation) }
        // The bound AX tab element is the live identity from here on. Its
        // position may change; a replaced element or reused title may not.
        func currentTab() -> Result<Tab, Failure> {
            guard environment.isFocused(window.handle) else { return .failure(.windowFocusLost) }
            progress.reads += 1
            progress.lastWindow = window.handle
            let tabs = environment.tabs(window.handle, target.group)
            if let failure = environment.tabReadFailure(window.handle) { return .failure(failure) }
            return liveTab(titled: target.title, in: tabs).flatMap { current in
                current.handle == tab.handle ? .success(current) : .failure(.tabHandleChanged)
            }
        }
        progress.stage = .currentTab
        var observedCurrent = currentTab()
        if case .failure(let failure) = observedCurrent, failure.isIncompleteTabStrip {
            _ = environment.wait {
                observedCurrent = currentTab()
                guard case .failure(let failure) = observedCurrent else { return true }
                return !failure.isIncompleteTabStrip
            }
        }
        let current: Tab
        switch observedCurrent {
        case .success(let observed): current = observed
        case .failure(let failure): return failure
        }
        let clickPosted = current.selected || environment.select(window.handle, tab.handle) {
            guard case .success(let observed) = currentTab(), !observed.selected else { return false }
            return environment.workerMatches()
        }
        progress.stage = .selection
        func tabIsSelected() -> Bool {
            guard case .success(let observed) = currentTab() else { return false }
            return observed.selected
        }
        guard environment.wait(tabIsSelected) else {
            if case .failure(let failure) = currentTab() { return failure }
            guard environment.workerMatches() else { return .workerChanged }
            return (clickPosted ? Failure.selectionUnconfirmed : .tabHitUnavailable)
                .with(tabHit: environment.tabHitEvidence())
        }
        return focusInput(in: window) {
            guard environment.workerMatches() else { return .workerChanged }
            switch currentTab() {
            case .success(let observed): return observed.selected ? nil : .selectionUnconfirmed
            case .failure(let failure): return failure
            }
        }
    }

    /// Cursor saves the editor layout about once a minute, so the target's saved
    /// index and count lag tabs opened, closed or moved since. Bind the unique
    /// live title instead; the exact session UUID is verified at the composer.
    private static func liveTab(titled title: String, in tabs: [Tab]) -> Result<Tab, Failure> {
        let matches = tabs.filter { $0.title == title }
        guard let tab = matches.first else { return .failure(.tabTitleMissing) }
        return matches.count == 1 ? .success(tab) : .failure(.tabTitleAmbiguous)
    }

    private static func liveEnvironment(_ target: NativeHelperCursorClaudeTabTarget) -> Environment? {
        guard AXIsProcessTrusted(), let app = NSRunningApplication(processIdentifier: target.pid),
              app.bundleIdentifier == "com.todesktop.230313mzl4w4u92", !app.isTerminated else { return nil }
        let accessibility = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(accessibility, 0.12)
        let live = CursorAccessibility(app: app, accessibility: accessibility)
        return Environment(
            workerMatches: {
                guard !app.isTerminated else { return false }
                if target.restored == true {
                    return NativeProcessIdentityProbe.read(pid: target.pid)?.token == target.processStartToken
                }
                return workerMatches(target)
            },
            windows: live.windows,
            tabs: { live.tabs(window: $0, group: $1, title: target.title) },
            selectedSessionMatches: { live.selectedSessionMatches(window: $0, sessionId: target.sessionId) },
            raise: live.raise,
            isFocused: live.isFocused,
            select: live.select,
            wait: { waitFor($0) },
            focusComposer: { window, tabIsSelected in
                live.focusComposer(window: window, sessionId: target.sessionId, tabIsSelected: tabIsSelected)
            },
            // Restoring a cold Claude webview can take seconds after selection.
            waitForInput: { waitFor($0, timeout: 3, interval: 0.075) },
            tabReadFailure: { live.tabReadFailures[$0] },
            windowListError: { live.windowListError },
            // Under memory pressure Cursor can leave AX reads unanswered for seconds.
            waitForWindows: { waitFor($0, timeout: 2, interval: 0.05) },
            tabHitEvidence: { live.lastTabHit?.evidence },
            tabStripRead: { live.lastTabStrip[$0] },
            retryPause: { Thread.sleep(forTimeInterval: 0.15) }
        )
    }

    fileprivate static func waitFor(_ check: () -> Bool, timeout: TimeInterval = 0.4, interval: TimeInterval = 0.025) -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        repeat {
            if check() { return true }
            Thread.sleep(forTimeInterval: interval)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return false
    }

    private static func workerMatches(_ target: NativeHelperCursorClaudeTabTarget) -> Bool {
        guard let workerPID = target.workerPID, let worker = NativeProcessIdentityProbe.read(pid: workerPID),
              worker.token == target.processStartToken, worker.tty == nil else { return false }
        // Bind the exact worker to this particular Cursor process.
        var pid = workerPID
        var belongsToCursor = false
        for _ in 0..<16 {
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
                  info.pbi_pid == UInt32(pid), info.pbi_ppid > 1 else { break }
            pid = Int32(info.pbi_ppid)
            if pid == target.pid { belongsToCursor = true; break }
        }
        guard belongsToCursor else { return false }
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".claude/sessions/\(workerPID).json")
        guard let file = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? file.close() }
        var info = stat()
        guard fstat(file.fileDescriptor, &info) == 0,
              info.st_uid == getuid(), info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
              info.st_mtimespec.tv_sec >= Int(worker.startedAt.timeIntervalSince1970),
              let bytes = try? file.read(upToCount: 256 * 1024 + 1), bytes.count <= 256 * 1024,
              let metadata = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any],
              metadata["sessionId"] as? String == target.sessionId, metadata["cwd"] as? String == target.cwd,
              metadata["entrypoint"] as? String == "claude-vscode", metadata["kind"] as? String == "interactive",
              metadata["parkedJobId"] == nil, metadata["spare"] as? Bool != true else { return false }
        let status = (metadata["status"] as? String ?? "").lowercased()
        return !["ended", "exited", "closed", "deactivated", "inactive", "stopped", "terminated"].contains(status)
            && NativeProcessIdentityProbe.read(pid: workerPID)?.preciseStartMicros == worker.preciseStartMicros
    }
}

private final class CursorAccessibility {
    private let app: NSRunningApplication
    private let accessibility: AXUIElement
    private var elements: [AXUIElement] = []
    private var boundTabs: [Int: [AXUIElement]] = [:]
    private(set) var tabReadFailures: [Int: NativeCursorClaudeTabController.Failure] = [:]

    init(app: NSRunningApplication, accessibility: AXUIElement) {
        self.app = app
        self.accessibility = accessibility
    }

    private(set) var windowListError: Int32?

    func windows() -> [NativeCursorClaudeTabController.Window] {
        let (list, listError) = read(accessibility, "AXWindows")
        windowListError = listError
        let windows = list as? [AXUIElement] ?? []
        guard windows.count <= 32 else { return [] }
        return windows.map { window in
            let document = string(window, "AXDocument")
            let file = URL(string: document).flatMap { $0.isFileURL ? $0.path : nil }
            let (title, titleError) = read(window, "AXTitle")
            return .init(handle: handle(window), title: title as? String ?? "", document: file, frame: frame(window),
                         titleError: titleError)
        }
    }

    /// The value, or the AXError raw value when Cursor did not answer. An
    /// attribute with no value is an answer.
    private func read(_ element: AXUIElement, _ key: String) -> (CFTypeRef?, Int32?) {
        var result: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, key as CFString, &result)
        switch error {
        case .success: return (result, nil)
        case .noValue, .attributeUnsupported: return (nil, nil)
        default: return (nil, error.rawValue)
        }
    }

    /// The last tab-strip read of each window, without titles.
    private(set) var lastTabStrip: [Int: NativeCursorClaudeTabController.TabStripRead] = [:]
    /// AXError counts for reads Cursor did not answer, while a tab-strip read is recording.
    private var readErrors: [Int32: Int]?

    func tabs(window: Int, group: Int, title: String) -> [NativeCursorClaudeTabController.Tab] {
        // The editor tab strips are stable while moving selection. Re-read
        // their children for readback so a reordered or replaced tab fails.
        tabReadFailures[window] = nil
        var read = NativeCursorClaudeTabController.TabStripRead(reusedBinding: boundTabs[window] != nil)
        readErrors = [:]
        defer {
            read.readErrors = readErrors ?? [:]
            readErrors = nil
            lastTabStrip[window] = read
        }
        let groups = boundTabs[window] ?? editorTabGroups(in: elements[window], windowHandle: window)
        read.groupCount = groups.count
        if tabReadFailures[window] != nil { return [] }
        let suffix = ", Editor Group \(group)"
        var sameNameCount = 0
        let matching = groups.compactMap { group -> [NativeCursorClaudeTabController.Tab]? in
            let children = attribute(group, "AXChildren") as? [AXUIElement] ?? []
            var nonTabs = 0, unlabeled = 0, withoutGroup = 0, otherGroup = 0, titleMatches = 0
            defer {
                if read.groups.count < 8 {
                    read.groups.append(.init(children: children.count, nonTabs: nonTabs, unlabeled: unlabeled,
                                             withoutGroup: withoutGroup, otherGroup: otherGroup, titleMatches: titleMatches))
                }
            }
            guard (1...128).contains(children.count) else {
                tabReadFailures[window] = .tabChildrenInvalid
                return nil
            }
            var tabs: [NativeCursorClaudeTabController.Tab] = []
            var matchesGroup = true
            for child in children {
                guard string(child, "AXSubrole") == "AXTabButton" else {
                    nonTabs += 1
                    tabReadFailures[window] = .tabChildrenInvalid
                    return nil
                }
                let description = string(child, "AXDescription")
                if let delimiter = description.range(of: ", Editor Group ", options: .backwards) {
                    if String(description[..<delimiter.lowerBound]) == title {
                        sameNameCount += 1
                        titleMatches += 1
                    }
                    if !description.hasSuffix(suffix) { otherGroup += 1 }
                } else if description.isEmpty {
                    unlabeled += 1
                } else {
                    withoutGroup += 1
                }
                guard description.hasSuffix(suffix) else {
                    matchesGroup = false
                    continue
                }
                tabs.append(.init(handle: handle(child), title: String(description.dropLast(suffix.count)),
                    selected: (attribute(child, "AXSelected") as? Bool) == true))
            }
            return matchesGroup ? tabs : nil
        }
        guard sameNameCount == 1, matching.count == 1 else {
            if matching.count > 1 { tabReadFailures[window] = .tabGroupAmbiguous }
            else if sameNameCount > 1 { tabReadFailures[window] = .tabTitleAmbiguous }
            else if matching.isEmpty { tabReadFailures[window] = tabReadFailures[window] ?? .tabGroupMissing }
            else { tabReadFailures[window] = .tabTitleMissing }
            return []
        }
        tabReadFailures[window] = nil
        // Do not retain a transiently empty or incomplete initial scan. Once
        // the exact group is bound, keep using it for post-raise readback so a
        // replaced group still fails closed.
        boundTabs[window] = groups
        return matching[0]
    }

    func selectedSessionMatches(window: Int, sessionId: String) -> Bool {
        guard elements.indices.contains(window) else { return false }
        let windowElement = elements[window]
        guard let windowFrame = frame(windowElement) else { return false }
        var pending = [windowElement]
        var remaining = 3_000
        let deadline = ProcessInfo.processInfo.systemUptime + 0.2
        var match: AXUIElement?
        while let element = pending.popLast() {
            guard remaining > 0, ProcessInfo.processInfo.systemUptime < deadline else { return false }
            remaining -= 1
            let role = string(element, "AXRole")
            if role == "AXWebArea", let url = attribute(element, "AXURL") as? URL,
               let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
               parts.scheme == "vscode-webview" {
                let items = parts.queryItems ?? []
                if items.contains(where: {
                    $0.name == "extensionId" && $0.value?.lowercased() == "anthropic.claude-code"
                }), let session = items.first(where: { $0.name == "session" })?.value {
                    guard session == sessionId, (attribute(element, "AXHidden") as? Bool) != true,
                          let webFrame = frame(element), webFrame.width > 1, webFrame.height > 1,
                          webFrame.intersects(windowFrame), match == nil else { return false }
                    match = element
                    continue
                }
            }
            guard !["AXTextArea", "AXTextField", "AXStaticText", "AXTabGroup", "AXMenuBar"].contains(role) else {
                continue
            }
            let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
            pending.append(contentsOf: children)
        }
        return match != nil
    }

    func raise(_ window: Int) {
        let element = elements[window]
        _ = app.activate()
        AXUIElementSetAttributeValue(element, "AXMain" as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(element, kAXRaiseAction as CFString)
    }

    func isFocused(_ window: Int) -> Bool {
        guard app.isActive, let focused = attribute(accessibility, "AXFocusedWindow"),
              CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
        return CFEqual(focused, elements[window])
    }

    /// The last tab click attempt, for the failure reply. No titles or paths.
    private(set) var lastTabHit: NativeCursorClaudeTabController.TabHitTrace?

    func select(window: Int, tab: Int, isCurrent: () -> Bool) -> Bool {
        let element = elements[tab]
        // A restored webview can ignore AXPress. Cursor handles Space on the tab control.
        let desktop = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(desktop, 0.12)
        let trace = NativeCursorClaudeTabController.TabHitTrace()
        lastTabHit = trace
        return NativeCursorClaudeTabController.selectTab(using: .init(
            frame: { self.frame(element) },
            reveal: {
                let error = AXUIElementPerformAction(element, "AXScrollToVisible" as CFString)
                if error != .success { trace.revealError = error.rawValue }
                return error == .success
            },
            hitsTab: { location in
                let started = ProcessInfo.processInfo.systemUptime
                var hit: AXUIElement?
                let error = AXUIElementCopyElementAtPosition(desktop, Float(location.x), Float(location.y), &hit)
                let walk = hit.map { self.walkToTab($0, tab: element) }
                trace.record(self.hitEvidence(hit, error: error, walk: walk,
                                              durationMs: Int(((ProcessInfo.processInfo.systemUptime - started) * 1_000).rounded())))
                return error == .success && walk?.hitsTab == true
            }
        ), trace: trace, isCurrent: isCurrent) { _ in
            guard self.isFocused(window) else { trace.step = .windowNotFocused; return false }
            guard isCurrent() else { trace.step = .tabNotCurrent; return false }
            let focusError = AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue)
            guard focusError == .success else {
                trace.focusError = focusError.rawValue
                trace.step = .focusRejected
                return false
            }
            guard NativeCursorClaudeTabController.waitFor({ self.hasKeyboardFocus(element) }) else {
                trace.step = .keyboardFocusUnconfirmed
                return false
            }
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 49, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 49, keyDown: false) else {
                trace.step = .keyEventUnavailable
                return false
            }
            guard isCurrent() else { trace.step = .tabNotCurrent; return false }
            guard self.hasKeyboardFocus(element) else { trace.step = .keyboardFocusUnconfirmed; return false }
            down.flags = []
            up.flags = []
            down.postToPid(self.app.processIdentifier)
            up.postToPid(self.app.processIdentifier)
            return true
        }
    }

    /// The outermost .app around this helper, such as /Applications/Agent Visor.app.
    private static let agentVisorBundlePath: String? = {
        var url = Bundle.main.bundleURL
        var outer: URL?
        while url.path != "/" {
            if url.pathExtension == "app" { outer = url }
            url.deleteLastPathComponent()
        }
        return outer.map { $0.standardizedFileURL.path + "/" }
    }()

    private static func isInsideAgentVisor(_ url: URL) -> Bool {
        guard let root = agentVisorBundlePath else { return false }
        return (url.standardizedFileURL.path + "/").hasPrefix(root)
    }

    private func hitEvidence(_ hit: AXUIElement?, error: AXError,
                             walk: (hitsTab: Bool, stoppedRole: String, depth: Int)?,
                             durationMs: Int) -> NativeHelperCursorTabHitEvidence.Hit {
        var pid: pid_t = 0
        let owner: NativeHelperCursorTabHitEvidence.HitOwner
        var bundleId: String?
        if let hit, AXUIElementGetPid(hit, &pid) == .success {
            let other = NSRunningApplication(processIdentifier: pid)
            if pid == app.processIdentifier {
                owner = .cursor
            } else if pid == ProcessInfo.processInfo.processIdentifier
                        || other?.bundleURL.map(Self.isInsideAgentVisor) == true {
                owner = .agentVisor
            } else {
                owner = .otherApp
                bundleId = other?.bundleIdentifier
            }
        } else {
            owner = .none
        }
        return .init(error: error == .success ? nil : Int(error.rawValue), owner: owner, ownerBundleId: bundleId,
                     role: hit.map { string($0, "AXRole") }, stoppedRole: walk?.stoppedRole,
                     depth: walk?.depth ?? 0, durationMs: durationMs)
    }

    private func hasKeyboardFocus(_ element: AXUIElement) -> Bool {
        guard let focused = attribute(accessibility, "AXFocusedUIElement"),
              CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
        return CFEqual(focused, element)
    }

    func focusComposer(window: Int, sessionId: String, tabIsSelected: () -> Bool) -> Bool {
        guard let input = messageInput(in: elements[window], sessionId: sessionId), tabIsSelected() else { return false }
        if hasKeyboardFocus(input) { return true }
        guard AXUIElementSetAttributeValue(input, "AXFocused" as CFString, kCFBooleanTrue) == .success else { return false }
        return hasKeyboardFocus(input)
    }

    private func messageInput(in window: AXUIElement, sessionId: String) -> AXUIElement? {
        var pending = [(window, false)]
        var remaining = 2_000
        let deadline = ProcessInfo.processInfo.systemUptime + 0.2
        while let (element, insideSession) = pending.popLast() {
            guard remaining > 0, ProcessInfo.processInfo.systemUptime < deadline else { return nil }
            remaining -= 1
            let role = string(element, "AXRole")
            var matchesSession = insideSession
            if role == "AXWebArea",
               let url = attribute(element, "AXURL") as? URL,
               let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
               parts.scheme == "vscode-webview" {
                let items = parts.queryItems ?? []
                guard items.contains(where: {
                    $0.name == "extensionId" && $0.value?.lowercased() == "anthropic.claude-code"
                }) else { continue }
                if let session = items.first(where: { $0.name == "session" }) {
                    guard session.value == sessionId else { continue }
                    matchesSession = true
                }
            }
            if role == "AXTextArea" {
                if matchesSession, string(element, "AXDescription") == "Message input",
                   (attribute(element, "AXEnabled") as? Bool) != false { return element }
                continue
            }
            guard !["AXStaticText", "AXTextField", "AXTabGroup", "AXMenuBar", "AXOutline", "AXButton"].contains(role) else {
                continue
            }
            let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
            // The composer follows the transcript in the accessibility tree.
            pending.append(contentsOf: children.map { ($0, matchesSession) })
        }
        return nil
    }

    /// Walks from the hit element up to the tab. Reports the role where it stopped.
    private func walkToTab(_ hit: AXUIElement, tab: AXUIElement) -> (hitsTab: Bool, stoppedRole: String, depth: Int) {
        var child = hit
        for depth in 0..<6 {
            if CFEqual(child, tab) { return (true, string(child, "AXRole"), depth) }
            // The tab's close button and other controls are not tab targets.
            let role = string(child, "AXRole")
            guard ["AXGroup", "AXStaticText", "AXImage"].contains(role),
                  let parent = attribute(child, "AXParent"),
                  CFGetTypeID(parent) == AXUIElementGetTypeID() else { return (false, role, depth) }
            child = unsafeBitCast(parent, to: AXUIElement.self)
        }
        return (false, string(child, "AXRole"), 6)
    }

    private func frame(_ element: AXUIElement) -> CGRect? {
        guard let raw = attribute(element, "AXFrame"), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var frame = CGRect.zero
        return AXValueGetValue(unsafeBitCast(raw, to: AXValue.self), .cgRect, &frame) ? frame : nil
    }

    private func editorTabGroups(in window: AXUIElement, windowHandle: Int) -> [AXUIElement] {
        var pending: [(element: AXUIElement, depth: Int, webAreas: Int)] = [(window, 0, 0)]
        var groups: [AXUIElement] = []
        var remaining = 3_000
        let deadline = ProcessInfo.processInfo.systemUptime + 0.55
        while let (element, depth, ancestorWebAreas) = pending.popLast() {
            guard remaining > 0 else { tabReadFailures[windowHandle] = .tabScanBudget; return [] }
            guard ProcessInfo.processInfo.systemUptime < deadline else { tabReadFailures[windowHandle] = .tabScanDeadline; return [] }
            remaining -= 1
            let role = string(element, "AXRole")
            if role == "AXTabGroup" {
                groups.append(element)
                continue
            }
            let webAreas = ancestorWebAreas + (role == "AXWebArea" ? 1 : 0)
            guard depth < 48, webAreas <= 1,
                  !["AXTextArea", "AXTextField", "AXStaticText"].contains(role) else { continue }
            let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
            pending.append(contentsOf: children.reversed().map { ($0, depth + 1, webAreas) })
        }
        return groups
    }

    private func handle(_ element: AXUIElement) -> Int {
        if let index = elements.firstIndex(where: { CFEqual($0, element) }) { return index }
        elements.append(element)
        return elements.count - 1
    }

    private func string(_ element: AXUIElement, _ key: String) -> String {
        attribute(element, key) as? String ?? ""
    }

    private func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, key as CFString, &result)
        if error != .success, error != .noValue, error != .attributeUnsupported {
            readErrors?[error.rawValue, default: 0] += 1
        }
        guard error == .success else { return nil }
        return result
    }
}
