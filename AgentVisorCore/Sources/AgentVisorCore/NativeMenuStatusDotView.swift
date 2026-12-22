import AppKit
import SwiftUI

/// Shared light/dark sRGB palette for native macOS overflow popover rows and
/// hover detail card status indicators and capsule tints.
public enum NativeMenuStatusPalette {
    public static func components(
        for tone: NativeHelperPillPhase,
        darkMode: Bool
    ) -> SRGBColorComponents {
        switch (tone, darkMode) {
        case (.needsYou, false): return SRGBColorComponents(red: 0xDF, green: 0x8E, blue: 0x1D)
        case (.ready, false): return SRGBColorComponents(red: 0x40, green: 0xA0, blue: 0x2B)
        case (.working, false): return SRGBColorComponents(red: 0xFE, green: 0x64, blue: 0x0B)
        case (.history, false): return SRGBColorComponents(red: 0x8C, green: 0x8F, blue: 0xA1)
        case (.needsYou, true): return SRGBColorComponents(red: 0xF4, green: 0xC1, blue: 0x14)
        case (.ready, true): return SRGBColorComponents(red: 0xA6, green: 0xE3, blue: 0xA1)
        case (.working, true): return SRGBColorComponents(red: 0xD9, green: 0x78, blue: 0x57)
        case (.history, true): return SRGBColorComponents(red: 0x7F, green: 0x84, blue: 0x9C)
        }
    }

    public static func color(
        for tone: NativeHelperPillPhase,
        colorScheme: ColorScheme
    ) -> Color {
        let rgb = components(for: tone, darkMode: colorScheme == .dark)
        return Color(red: rgb.red, green: rgb.green, blue: rgb.blue)
    }
}

/// Renders either a single status dot or the universal two-dot pair (primary dot +
/// orange satellite dot) using the shared light/dark status palette.
public struct NativeMenuStatusDotIndicator: View {
    public let presentation: NativeMenuStatusDotPresentation
    public let primarySize: CGFloat
    public let satelliteSize: CGFloat
    public let spacing: CGFloat

    @Environment(\.colorScheme) private var colorScheme

    public init(
        presentation: NativeMenuStatusDotPresentation,
        primarySize: CGFloat = NativeMenuPillMetrics.singleDotDiameter,
        satelliteSize: CGFloat = NativeMenuPillMetrics.satelliteDotDiameter,
        spacing: CGFloat = NativeMenuPillMetrics.dotGap
    ) {
        self.presentation = presentation
        self.primarySize = primarySize
        self.satelliteSize = satelliteSize
        self.spacing = spacing
    }

    public var body: some View {
        HStack(spacing: spacing) {
            Circle()
                .fill(NativeMenuStatusPalette.color(
                    for: presentation.primaryTone,
                    colorScheme: colorScheme
                ))
                .frame(width: primarySize, height: primarySize)
            if let satelliteTone = presentation.satelliteTone {
                Circle()
                    .fill(NativeMenuStatusPalette.color(
                        for: satelliteTone,
                        colorScheme: colorScheme
                    ))
                    .frame(width: satelliteSize, height: satelliteSize)
            }
        }
    }
}
