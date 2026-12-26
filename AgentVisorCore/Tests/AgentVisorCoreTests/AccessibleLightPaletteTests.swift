import XCTest
@testable import AgentVisorCore

final class AccessibleLightPaletteTests: XCTestCase {
    func testSmallTextTokensMeetContrastTargetOnLightCanvas() {
        let background = AccessibleLightPalette.background
        let tokens = [
            AccessibleLightPalette.secondaryText,
            AccessibleLightPalette.tertiaryText,
            AccessibleLightPalette.statusRunning,
            AccessibleLightPalette.statusPending,
            AccessibleLightPalette.statusSuccess,
            AccessibleLightPalette.link,
        ]

        for token in tokens {
            XCTAssertGreaterThanOrEqual(
                SRGBContrast.ratio(token, background),
                4.5
            )
        }
    }
}
