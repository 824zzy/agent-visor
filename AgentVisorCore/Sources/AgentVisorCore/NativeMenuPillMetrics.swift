import CoreGraphics

/// Shared geometry and capsule width reservation for macOS menu bar pills.
public enum NativeMenuPillMetrics {
    public static let singleDotDiameter: CGFloat = 6
    public static let dotGap: CGFloat = 2
    public static let satelliteDotDiameter: CGFloat = 4
    public static let twoDotIconWidth: CGFloat = singleDotDiameter + dotGap + satelliteDotDiameter
    public static let singleDotWidthAllowance: CGFloat = 9
    public static let twoDotExtraWidthAllowance: CGFloat = twoDotIconWidth - singleDotDiameter
    public static let twoDotWidthAllowance: CGFloat = singleDotWidthAllowance + twoDotExtraWidthAllowance
    public static let minimumCapsuleWidth: CGFloat = 28

    public static func dotWidthAllowance(
        includesDot: Bool,
        hasRunningSubagents: Bool
    ) -> CGFloat {
        guard includesDot else { return 0 }
        return hasRunningSubagents ? twoDotWidthAllowance : singleDotWidthAllowance
    }

    public static func capsuleWidth(
        textWidth: CGFloat,
        includesDot: Bool,
        hasRunningSubagents: Bool = false,
        padding: CGFloat
    ) -> CGFloat {
        max(
            minimumCapsuleWidth,
            ceil(textWidth)
                + dotWidthAllowance(includesDot: includesDot, hasRunningSubagents: hasRunningSubagents)
                + 2 * padding
        )
    }
}
