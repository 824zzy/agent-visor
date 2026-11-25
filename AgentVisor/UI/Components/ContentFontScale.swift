//
//  ContentFontScale.swift
//  AgentVisor
//
//  Shared content font scale for the Sessions browser.
//

import SwiftUI

/// Persistent multiplier for Sessions browser text. The stored preference
/// keeps its original defaults key for upgrade compatibility.
struct ContentFontScaleKey: EnvironmentKey {
    static let defaultValue: CGFloat = 1.0
}

extension EnvironmentValues {
    var contentFontScale: CGFloat {
        get { self[ContentFontScaleKey.self] }
        set { self[ContentFontScaleKey.self] = newValue }
    }
}

private struct ContentScaledFont: ViewModifier {
    @Environment(\.contentFontScale) private var scale
    let size: CGFloat
    let weight: Font.Weight
    let design: Font.Design

    func body(content: Content) -> some View {
        content.font(.system(size: size * scale, weight: weight, design: design))
    }
}

extension View {
    func contentScaledFont(
        size: CGFloat,
        weight: Font.Weight = .regular,
        design: Font.Design = .default
    ) -> some View {
        modifier(ContentScaledFont(size: size, weight: weight, design: design))
    }
}
