import AppKit
import AgentVisorCore
import SwiftUI

struct MainSplitView: View {
    @StateObject private var viewModel: MainWindowViewModel
    @StateObject private var toastModel = AppToastModel()
    @ObservedObject private var commandKey = CommandKeyMonitor.shared
    @ObservedObject private var sessionShortcutManager = GlobalSessionShortcutManager.shared
    @ObservedObject private var appearance = AppearanceSelector.shared
    @ObservedObject private var permissionHealth = PermissionHealthMonitor.shared
    @AppStorage("chatFontScale") private var contentFontScaleStorage: Double = 1.0
    @FocusState private var searchFocused: Bool
    @State private var keyboardMonitor: Any?

    @MainActor
    init() {
        _viewModel = StateObject(wrappedValue: MainWindowViewModel())
    }

    @MainActor
    init(viewModel: MainWindowViewModel) {
        _viewModel = StateObject(wrappedValue: viewModel)
    }

    var body: some View {
        ZStack {
            sessionsBrowser
                .opacity(viewModel.mode == .sessions ? 1 : 0)
                .allowsHitTesting(viewModel.mode == .sessions)

            if viewModel.mode == .settings {
                SettingsWindowView(windowViewModel: viewModel)
                    .transition(.opacity)
            }

            AppToastView(model: toastModel)
        }
        .environment(\.contentFontScale, CGFloat(contentFontScaleStorage))
        .preferredColorScheme(preferredScheme)
        .onAppear {
            installKeyboardMonitor()
            viewModel.refreshHistoricalSessions()
            if viewModel.mode == .sessions {
                DispatchQueue.main.async { searchFocused = true }
            }
        }
        .onChange(of: viewModel.mode) { _, mode in
            DispatchQueue.main.async { searchFocused = mode == .sessions }
        }
        .onChange(of: viewModel.searchFocusRequest) { _, _ in
            guard viewModel.mode == .sessions else { return }
            DispatchQueue.main.async { searchFocused = true }
        }
        .onDisappear { removeKeyboardMonitor() }
    }

    private var preferredScheme: ColorScheme? {
        switch appearance.mode {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    private var sessionsBrowser: some View {
        VStack(spacing: 0) {
            browserHeader
            Divider().overlay(AppTheme.cardBorder.opacity(0.8))
            browserResults
            browserFooter
        }
        .background(AppTheme.headerBg)
    }

    private var browserHeader: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                searchField
                    .frame(maxWidth: .infinity)
                if viewModel.browserSelection.isSearching {
                    Text(resultCountLabel)
                        .contentScaledFont(size: 11, weight: .medium)
                        .foregroundColor(AppTheme.tertiary)
                        .fixedSize()
                }
                if viewModel.isLoadingHistoricalSessions {
                    ProgressView()
                        .controlSize(.small)
                        .help("Refreshing Codex history")
                }
                Button {
                    viewModel.mode = .settings
                } label: {
                    Image(systemName: "gearshape")
                        .font(.system(size: 14, weight: .medium))
                        .frame(width: 34, height: 34)
                }
                .buttonStyle(SessionBrowserChromeButtonStyle())
                .help("Settings")
                .accessibilityLabel("Settings")
            }

            if permissionHealth.health != .ready {
                permissionHealthBanner
            }
        }
        .padding(.vertical, 12)
        .mainContentRail(alignment: .leading)
        .background(AppTheme.headerBg)
    }

    private var permissionHealthBanner: some View {
        let presentation = permissionHealth.presentation

        return HStack(spacing: 10) {
            if presentation.showsProgress {
                ProgressView()
                    .controlSize(.small)
            } else {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundColor(AppTheme.statusPending)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(presentation.title)
                    .contentScaledFont(size: 12, weight: .semibold)
                    .foregroundColor(AppTheme.primary)
                Text(presentation.detail)
                    .contentScaledFont(size: 11)
                    .foregroundColor(AppTheme.secondary)
                    .lineLimit(2)
            }

            Spacer(minLength: 12)

            if let actionTitle = presentation.actionTitle {
                VStack(alignment: .trailing, spacing: 5) {
                    Button {
                        permissionHealth.performPrimarySetupAction()
                    } label: {
                        permissionHealthActionLabel(actionTitle)
                    }
                    .buttonStyle(.plain)
                    .fixedSize()

                    if permissionHealth.health == .needsAccessibility {
                        HStack(spacing: 10) {
                            Button("Open Settings") {
                                permissionHealth.openAccessibilitySettings()
                            }
                            Button("Reveal App") {
                                permissionHealth.revealRunningApp()
                            }
                        }
                        .buttonStyle(.plain)
                        .contentScaledFont(size: 10, weight: .medium)
                        .foregroundColor(AppTheme.link)
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(AppTheme.statusPending.opacity(0.10))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(AppTheme.statusPending.opacity(0.35), lineWidth: 0.7)
                )
        )
    }

    private func permissionHealthActionLabel(_ title: String) -> some View {
        Text(title)
            .contentScaledFont(size: 11, weight: .medium)
            .foregroundColor(AppTheme.link)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(AppTheme.link.opacity(0.10))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(AppTheme.link.opacity(0.28), lineWidth: 0.7)
                    )
            )
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .contentScaledFont(size: 13, weight: .medium)
                .foregroundColor(searchFocused ? AppTheme.link : AppTheme.tertiary)
            TextField("Search all sessions", text: $viewModel.searchQuery)
                .textFieldStyle(.plain)
                .contentScaledFont(size: 14)
                .foregroundColor(AppTheme.primary)
                .focused($searchFocused)
                .accessibilityLabel("Search sessions")
            if !viewModel.searchQuery.isEmpty {
                Button {
                    viewModel.clearSearch()
                    searchFocused = true
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .contentScaledFont(size: 13)
                        .foregroundColor(AppTheme.tertiary)
                }
                .buttonStyle(.plain)
                .help("Clear search")
            } else {
                Text("⌘F")
                    .contentScaledFont(size: 10, weight: .medium, design: .rounded)
                    .foregroundColor(AppTheme.tertiary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(AppTheme.cardBorder.opacity(0.7)))
            }
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 8)
        .frame(minHeight: 40)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(AppTheme.cardBg)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(
                            searchFocused ? AppTheme.link.opacity(0.75) : AppTheme.cardBorder,
                            lineWidth: searchFocused ? 1.2 : 0.7
                        )
                )
        )
    }

    private var footerShortcutEducation: some View {
        let presentation = SessionBrowserShortcutEducationPolicy.presentation(
            for: sessionShortcutManager.family
        )

        return HStack(spacing: 12) {
            if let disabledMessage = presentation.disabledMessage {
                Text(disabledMessage)
                    .contentScaledFont(size: 10)
                    .foregroundColor(AppTheme.tertiary)
            } else {
                ForEach(Array(presentation.hints.enumerated()), id: \.offset) { _, hint in
                    footerShortcutHint(hint)
                }
            }
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
    }

    private func footerShortcutHint(_ hint: SessionBrowserShortcutHint) -> some View {
        HStack(spacing: 5) {
            Text(hint.keys)
                .contentScaledFont(size: 10, weight: .semibold, design: .rounded)
                .foregroundColor(AppTheme.secondary)
            Text(hint.label)
                .contentScaledFont(size: 10)
                .foregroundColor(AppTheme.tertiary)
        }
    }

    private var resultCountLabel: String {
        let count = viewModel.browserSessionCount
        return count == 1 ? "1 result" : "\(count) results"
    }

    private var browserResults: some View {
        TimelineView(.periodic(from: Date(), by: 60)) { context in
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 4) {
                        if viewModel.visibleBrowserSessionIds.isEmpty {
                            emptyState
                        } else {
                            ForEach(viewModel.browserListElements) { element in
                                switch element {
                                case .searchResults(let count):
                                    sectionHeader("Results", count: count)
                                case .section(let section, let count):
                                    sectionHeader(section.displayTitle, count: count)
                                case .session(let sessionId, let section, let isKeyboardCursor):
                                    browserRow(
                                        sessionId,
                                        now: context.date,
                                        section: section,
                                        isHighlighted: isKeyboardCursor
                                    )
                                }
                            }
                        }
                    }
                    .padding(.top, 10)
                    .padding(.bottom, 24)
                    .mainContentRail(alignment: .leading)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .dimmedScroller()
                .onChange(of: viewModel.browserScrollRequest) { _, request in
                    guard let request else { return }
                    DispatchQueue.main.async {
                        proxy.scrollTo(request.sessionId)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func browserRow(
        _ sessionId: String,
        now: Date,
        section: SessionBrowserSection?,
        isHighlighted: Bool
    ) -> some View {
        if let item = viewModel.browserItem(sessionId) {
            let hotkeyPosition = viewModel.visibleBrowserSessionIds
                .prefix(9)
                .firstIndex(of: sessionId)
            let primaryAction = SessionBrowserPrimaryActionPolicy.action(
                canOpenOriginal: item.canOpenOriginal
            )
            SessionBrowserRow(
                item: item,
                displaySection: section ?? item.section,
                now: now,
                isHighlighted: isHighlighted,
                hotkeyPosition: hotkeyPosition,
                isCommandHeld: hotkeyPosition != nil && commandKey.isCommandHeld,
                primaryAction: primaryAction,
                onActivate: {
                    viewModel.activateSession(
                        sessionId
                    )
                },
                onOpenOriginal: { viewModel.openOriginal(sessionId) },
                onHide: { viewModel.hideBrowserItem(sessionId) }
            )
            .id(sessionId)
        }
    }

    private func sectionHeader(_ title: String, count: Int) -> some View {
        HStack(spacing: 7) {
            Text(title)
                .contentScaledFont(size: 12, weight: .semibold)
                .foregroundColor(AppTheme.secondary)
            Text("\(count)")
                .contentScaledFont(size: 10, weight: .semibold, design: .rounded)
                .foregroundColor(AppTheme.tertiary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Capsule().fill(AppTheme.cardBorder.opacity(0.55)))
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.top, 11)
        .padding(.bottom, 5)
    }

    private var emptyState: some View {
        VStack(spacing: 12) {
            Image(systemName: viewModel.searchQuery.isEmpty ? "rectangle.stack" : "magnifyingglass")
                .font(.system(size: 30, weight: .light))
                .foregroundColor(AppTheme.tertiary)
            Text(viewModel.searchQuery.isEmpty ? "No sessions available" : "No matching sessions")
                .contentScaledFont(size: 16, weight: .semibold)
                .foregroundColor(AppTheme.primary)
            Text(viewModel.searchQuery.isEmpty
                 ? "Start a session in Codex, Claude Code, Cursor, or a terminal."
                 : "Try a title, project, source, or path.")
                .contentScaledFont(size: 12)
                .foregroundColor(AppTheme.secondary)
        }
        .frame(maxWidth: .infinity, minHeight: 330)
    }

    private var browserFooter: some View {
        responsiveBrowserFooter
            .mainContentRail()
            .padding(.vertical, 5)
            .frame(minHeight: 42)
            .background(AppTheme.headerBg)
            .overlay(alignment: .top) {
                Divider().overlay(AppTheme.cardBorder.opacity(0.8))
            }
    }

    private var responsiveBrowserFooter: some View {
        let primaryAction = footerAction()
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) {
                browserLocalFooter(primaryAction: primaryAction)
                Spacer(minLength: 12)
                footerShortcutEducation
            }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 0) {
                    browserLocalFooter(primaryAction: primaryAction)
                    Spacer(minLength: 0)
                }
                HStack(spacing: 0) {
                    Spacer(minLength: 0)
                    footerShortcutEducation
                }
            }
        }
    }

    private func browserLocalFooter(
        primaryAction: SessionBrowserPrimaryAction
    ) -> some View {
        HStack(spacing: 16) {
            keyboardHint(keys: "↑↓", label: "Navigate")
            keyboardHint(keys: "↩", label: footerLabel(for: primaryAction))
        }
    }

    private func footerAction() -> SessionBrowserPrimaryAction {
        guard let sessionId = viewModel.keyboardCursorSessionId,
              let item = viewModel.browserItem(sessionId) else {
            return SessionBrowserPrimaryActionPolicy.action(canOpenOriginal: true)
        }
        return SessionBrowserPrimaryActionPolicy.action(
            canOpenOriginal: item.canOpenOriginal
        )
    }

    private func footerLabel(for action: SessionBrowserPrimaryAction) -> String {
        SessionBrowserPrimaryActionPolicy.footerLabel(for: action) ?? "Unavailable"
    }

    private func keyboardHint(keys: String, label: String) -> some View {
        HStack(spacing: 5) {
            Text(keys)
                .contentScaledFont(size: 10, weight: .semibold, design: .rounded)
                .foregroundColor(AppTheme.secondary)
            Text(label)
                .contentScaledFont(size: 10)
                .foregroundColor(AppTheme.tertiary)
        }
    }

    private func installKeyboardMonitor() {
        guard keyboardMonitor == nil else { return }
        keyboardMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            let semantic: NSEvent.ModifierFlags = [.command, .shift, .option, .control]
            let modifiers = event.modifierFlags.intersection(semantic)

            guard viewModel.mode == .sessions else { return event }

            if let characters = event.charactersIgnoringModifiers,
               let command = ContentFontScaleCommand.decode(
                    commandHeld: modifiers.contains(.command),
                    optionHeld: modifiers.contains(.option),
                    controlHeld: modifiers.contains(.control),
                    charactersIgnoringModifiers: characters
               ) {
                AppSettings.contentFontScale = command.apply(
                    to: AppSettings.contentFontScale,
                    step: AppSettings.contentFontScaleStep,
                    min: AppSettings.contentFontScaleMin,
                    max: AppSettings.contentFontScaleMax
                )
                return nil
            }

            if modifiers == .command,
               let characters = event.charactersIgnoringModifiers,
               let position = SessionHotkeyMatcher.position(forKeyCharacter: characters) {
                DispatchQueue.main.async { viewModel.selectByHotkeyPosition(position) }
                return nil
            }

            switch event.keyCode {
            case 125 where modifiers.isEmpty:
                DispatchQueue.main.async { viewModel.moveKeyboardCursor(by: 1) }
                return nil
            case 126 where modifiers.isEmpty:
                DispatchQueue.main.async { viewModel.moveKeyboardCursor(by: -1) }
                return nil
            case 36 where modifiers.isEmpty:
                DispatchQueue.main.async {
                    viewModel.activateKeyboardCursor()
                }
                return nil
            case 3 where modifiers == .command:
                DispatchQueue.main.async { searchFocused = true }
                return nil
            case 53 where modifiers.isEmpty && !viewModel.searchQuery.isEmpty:
                DispatchQueue.main.async {
                    viewModel.clearSearch()
                    searchFocused = true
                }
                return nil
            default:
                return event
            }
        }
    }

    private func removeKeyboardMonitor() {
        if let keyboardMonitor {
            NSEvent.removeMonitor(keyboardMonitor)
            self.keyboardMonitor = nil
        }
    }
}

private struct SessionBrowserRow: View {
    let item: SessionBrowserItem
    let displaySection: SessionBrowserSection
    let now: Date
    let isHighlighted: Bool
    let hotkeyPosition: Int?
    let isCommandHeld: Bool
    let primaryAction: SessionBrowserPrimaryAction
    let onActivate: () -> Void
    let onOpenOriginal: () -> Void
    let onHide: () -> Void
    @State private var isPrimaryHovered = false

    var body: some View {
        HStack(spacing: 8) {
            Button(action: onActivate) {
                HStack(spacing: 13) {
                    statusMark
                    AgentBrandLogo(agent: item.agentID, size: 28)
                    VStack(alignment: .leading, spacing: 5) {
                        sessionIdentityLine
                        Text(rowSubtitle)
                            .contentScaledFont(size: 12)
                            .foregroundColor(AppTheme.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 12)
                    if let age = RelativeTimestampFormatter.format(since: item.sortDate, now: now) {
                        Text(age)
                            .contentScaledFont(size: 11, weight: .medium, design: .rounded)
                            .foregroundColor(AppTheme.tertiary)
                            .frame(minWidth: 28, alignment: .trailing)
                    }
                    hotkeyBadge
                    if primaryAction != .none {
                        primaryDestinationLabel
                    }
                }
                .padding(.leading, 12)
                .padding(.trailing, 8)
                .frame(minHeight: 58)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!item.canOpenOriginal)
            .accessibilityLabel(primaryAccessibilityLabel)
            .frame(maxWidth: .infinity)
            .background(primaryRowBackground)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(isHighlighted ? AppTheme.link.opacity(0.45) : Color.clear, lineWidth: 1)
            )
            .onHover { isPrimaryHovered = $0 }
            .padding(.trailing, 8)
        }
        .contextMenu {
            if item.canOpenOriginal {
                Button("Open in \(item.ownerName)", action: onOpenOriginal)
            }
            Divider()
            Button("Hide session", action: onHide)
        }
    }

    private var sessionIdentityLine: some View {
        ViewThatFits(in: .horizontal) {
            identityLine(showsProject: true, showsOwner: true)
            identityLine(showsProject: true, showsOwner: false)
            identityLine(showsProject: false, showsOwner: false)
        }
    }

    private func identityLine(showsProject: Bool, showsOwner: Bool) -> some View {
        HStack(spacing: 7) {
            Text(item.title)
                .contentScaledFont(size: 14, weight: .semibold)
                .foregroundColor(AppTheme.primary)
                .lineLimit(1)
                .layoutPriority(2)
            BrowserChip(
                text: item.sourceName,
                tint: AgentBrand.tint(for: item.agentID)
            )
            if showsProject {
                BrowserChip(text: item.projectName, tint: Catppuccin.lavender)
            }
            if showsOwner, primaryAction != .openOriginal, item.ownerName != item.sourceName {
                BrowserChip(text: item.ownerName, tint: Catppuccin.sky)
            }
            Spacer(minLength: 4)
        }
    }

    private var primaryRowBackground: Color {
        if isHighlighted { return AppTheme.cardBg }
        if isPrimaryHovered { return AppTheme.cardBg.opacity(0.72) }
        return Color.clear
    }

    private var rowSubtitle: String {
        let preview = item.preview.trimmingCharacters(in: .whitespacesAndNewlines)
        if !preview.isEmpty { return preview }
        let path = ProjectDisplayNamePolicy.displayPath(
            forCwd: item.cwd,
            homeDirectory: FileManager.default.homeDirectoryForCurrentUser.path
        )
        return item.isHistorical ? "From Codex history · \(path)" : path
    }

    private var statusMark: some View {
        Circle()
            .fill(statusTint)
            .frame(width: 8, height: 8)
            .frame(width: 10)
            .accessibilityHidden(true)
    }

    private var statusTint: Color {
        return displaySection.tint
    }

    private var hotkeyBadge: some View {
        let isVisible = hotkeyPosition != nil && isCommandHeld
        let label = hotkeyPosition.map { "⌘\($0 + 1)" } ?? "⌘9"
        return Text(label)
            .contentScaledFont(size: 11, weight: .semibold, design: .rounded)
            .foregroundColor(AppTheme.secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(Capsule().fill(AppTheme.cardBorder.opacity(0.75)))
            .opacity(isVisible ? 1 : 0)
            .fixedSize()
            .frame(minWidth: 35, minHeight: 24)
            .accessibilityHidden(!isVisible)
    }

    private var primaryDestinationLabel: some View {
        Group {
            switch primaryAction {
            case .openOriginal:
                ViewThatFits(in: .horizontal) {
                    Label("Open in \(item.ownerName)", systemImage: "arrow.up.forward.app")
                    Label(item.ownerName, systemImage: "arrow.up.forward.app")
                    Image(systemName: "arrow.up.forward.app")
                }
            case .none:
                EmptyView()
            }
        }
        .contentScaledFont(size: 11, weight: .semibold)
        .foregroundColor(isPrimaryHovered ? AppTheme.link : AppTheme.secondary)
        .lineLimit(1)
        .frame(width: 120, alignment: .leading)
        .frame(minHeight: 32, alignment: .leading)
        .accessibilityHidden(true)
    }

    private var primaryAccessibilityLabel: String {
        let action: String
        switch primaryAction {
        case .openOriginal:
            action = "Open in \(item.ownerName)"
        case .none:
            action = "No available action"
        }
        return "\(item.title), \(displaySection.displayTitle), \(item.sourceName), \(item.projectName), \(action)"
    }
}


private struct BrowserChip: View {
    let text: String
    let tint: Color

    var body: some View {
        Text(text)
            .contentScaledFont(size: 10, weight: .medium)
            .foregroundColor(AppTheme.chipForeground(tint))
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule().fill(tint.opacity(0.12)))
    }
}

private struct SessionBrowserChromeButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundColor(AppTheme.secondary)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(configuration.isPressed ? AppTheme.cardBorder : AppTheme.cardBg)
            )
    }
}

private extension SessionBrowserSection {
    var tint: Color {
        switch self {
        case .needsAttention: return AppTheme.statusPending
        case .ready: return AppTheme.statusSuccess
        case .working: return AppTheme.statusRunning
        case .recent: return AppTheme.tertiary
        }
    }
}
