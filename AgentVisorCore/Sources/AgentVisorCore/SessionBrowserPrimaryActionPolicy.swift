public enum SessionBrowserPrimaryAction: Equatable, Sendable {
    case openOriginal
    case none
}

/// Keeps Sessions-browser controls semantically stable: the row and
/// Return open the session's source app when it has one.
public enum SessionBrowserPrimaryActionPolicy {
    public static func footerLabel(
        for action: SessionBrowserPrimaryAction
    ) -> String? {
        switch action {
        case .openOriginal: return "Open source app"
        case .none: return nil
        }
    }

    public static func action(
        canOpenOriginal: Bool
    ) -> SessionBrowserPrimaryAction {
        canOpenOriginal ? .openOriginal : .none
    }
}
