import XCTest
@testable import AgentVisorCore

final class NativeMenuStatusDotPresentationTests: XCTestCase {
    func testResolvesIndependentPrimaryAndSatelliteTonesForTwoDotAndSingleDotPills() {
        let mainReadyWorking = pill(
            phase: .working,
            lifecycleStatus: .working,
            backgroundAgentCount: 2,
            mainAgentReady: true
        )
        XCTAssertEqual(
            NativeMenuStatusDotPresentation.resolve(for: mainReadyWorking),
            NativeMenuStatusDotPresentation(primaryTone: .ready, satelliteTone: .working)
        )
        XCTAssertEqual(NativeMenuStatusPresentation.tone(for: mainReadyWorking), .working)

        let mainBusyWorking = pill(
            phase: .working,
            lifecycleStatus: .working,
            backgroundAgentCount: 2,
            mainAgentReady: false
        )
        XCTAssertEqual(
            NativeMenuStatusDotPresentation.resolve(for: mainBusyWorking),
            NativeMenuStatusDotPresentation(primaryTone: .working, satelliteTone: .working)
        )

        let legacyTwoDot = pill(
            phase: .working,
            lifecycleStatus: nil,
            backgroundAgentCount: 1,
            mainAgentReady: nil
        )
        XCTAssertEqual(
            NativeMenuStatusDotPresentation.resolve(for: legacyTwoDot),
            NativeMenuStatusDotPresentation(primaryTone: .working, satelliteTone: .working)
        )

        let needsYouWithSubagents = pill(
            phase: .needsYou,
            lifecycleStatus: .needsYou,
            backgroundAgentCount: 1,
            mainAgentReady: true
        )
        XCTAssertEqual(
            NativeMenuStatusDotPresentation.resolve(for: needsYouWithSubagents),
            NativeMenuStatusDotPresentation(primaryTone: .needsYou, satelliteTone: .working)
        )

        for (phase, lifecycle, inactive, expectedTone) in [
            (NativeHelperPillPhase.ready, NativeHelperLifecycleStatus.ready, false, NativeHelperPillPhase.ready),
            (.working, .working, false, .working),
            (.needsYou, .needsYou, false, .needsYou),
            (.history, .ready, true, .history),
            (.history, .saved, false, .history),
        ] {
            let singleDot = pill(
                phase: phase,
                lifecycleStatus: lifecycle,
                inactive: inactive ? true : nil,
                backgroundAgentCount: nil,
                mainAgentReady: nil
            )
            XCTAssertEqual(
                NativeMenuStatusDotPresentation.resolve(for: singleDot),
                NativeMenuStatusDotPresentation(primaryTone: expectedTone, satelliteTone: nil)
            )
            XCTAssertFalse(NativeMenuStatusDotPresentation.resolve(for: singleDot).hasSatelliteDot)
        }
    }

    func testNeedsYouWithRunningSubagentsResolvesYellowPrimaryAndOrangeSatellite() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        var attention = NativeMenuReadyAttention()

        let canonicalNeedsYou = pill(
            phase: .needsYou,
            lifecycleStatus: .needsYou,
            backgroundAgentCount: 2,
            mainAgentReady: nil
        )
        let failureNeedsYou = NativeHelperPill(
            id: "failure-session",
            title: "Stopped with error",
            phase: .needsYou,
            lifecycleStatus: .needsYou,
            attentionTier: .needsYou,
            failureAlert: true,
            backgroundAgentCount: 1,
            mainAgentReady: false,
            priority: 0,
            accessibilityLabel: "Stopped with error, Needs you, 1 agent running"
        )
        let legacyNeedsYou = pill(
            phase: .needsYou,
            lifecycleStatus: nil,
            backgroundAgentCount: 1,
            mainAgentReady: nil
        )
        let defensiveMainReadyNeedsYou = pill(
            phase: .needsYou,
            lifecycleStatus: .needsYou,
            backgroundAgentCount: 1,
            mainAgentReady: true
        )

        for candidate in [canonicalNeedsYou, failureNeedsYou, legacyNeedsYou, defensiveMainReadyNeedsYou] {
            let dots = NativeMenuStatusDotPresentation.resolve(for: candidate)
            XCTAssertEqual(dots, NativeMenuStatusDotPresentation(primaryTone: .needsYou, satelliteTone: .working))
            XCTAssertTrue(dots.hasSatelliteDot)
            XCTAssertEqual(NativeMenuStatusPresentation.tone(for: candidate), .needsYou)
            XCTAssertEqual(NativeMenuStatusPresentation.status(for: candidate), "Needs you")
            attention.present(previousPhases: [:], pills: [candidate], now: now)
            XCTAssertFalse(attention.isUnopened(candidate))
            XCTAssertFalse(attention.hasActivePulse(pills: [candidate], now: now))
        }
    }

    func testPillMetricsReserveCrispTwoDotGeometryAndExtraCapsuleWidth() {
        XCTAssertEqual(NativeMenuPillMetrics.singleDotDiameter, 6)
        XCTAssertTrue((1.5...2.0).contains(NativeMenuPillMetrics.dotGap))
        XCTAssertTrue((3.5...4.0).contains(NativeMenuPillMetrics.satelliteDotDiameter))
        XCTAssertTrue((11.0...12.0).contains(NativeMenuPillMetrics.twoDotIconWidth))

        let singleWidth = NativeMenuPillMetrics.capsuleWidth(
            textWidth: 100,
            includesDot: true,
            hasRunningSubagents: false,
            padding: 8
        )
        let twoDotWidth = NativeMenuPillMetrics.capsuleWidth(
            textWidth: 100,
            includesDot: true,
            hasRunningSubagents: true,
            padding: 8
        )
        let plainWidth = NativeMenuPillMetrics.capsuleWidth(
            textWidth: 100,
            includesDot: false,
            hasRunningSubagents: true,
            padding: 8
        )
        XCTAssertEqual(twoDotWidth - singleWidth, NativeMenuPillMetrics.twoDotExtraWidthAllowance)
        XCTAssertEqual(twoDotWidth - singleWidth, NativeMenuPillMetrics.twoDotIconWidth - NativeMenuPillMetrics.singleDotDiameter)
        XCTAssertEqual(plainWidth, 116)
        XCTAssertEqual(
            NativeMenuPillMetrics.capsuleWidth(textWidth: 2, includesDot: false, padding: 2),
            NativeMenuPillMetrics.minimumCapsuleWidth
        )
    }

    func testNativeMenuControllerWiresNonTemplateTwoDotRendererCacheKeyWidthAndKeycapPrecedence() throws {
        let root = repositoryRoot(from: URL(fileURLWithPath: #filePath))
        let controller = try String(contentsOf: root.appendingPathComponent(
            "AgentVisorCore/Sources/AgentVisorNativeHelper/NativeMenuController.swift"
        ))

        XCTAssertTrue(
            controller.contains(#"pill.mainAgentReady == true ? "main-ready" : """#),
            "renderSession renderKey must include mainAgentReady so flipping between orange+orange and green+orange redraws immediately."
        )
        XCTAssertTrue(
            controller.contains("NativeMenuStatusDotPresentation.resolve(for: pill)"),
            "NativeMenuController must resolve dot tones through the canonical NativeMenuStatusDotPresentation.resolve policy."
        )
        XCTAssertTrue(
            controller.contains("NativeMenuStatusPalette.components(for: phase, darkMode: true)"),
            "NativeMenuController must derive status colors from the shared NativeMenuStatusPalette."
        )
        XCTAssertTrue(
            controller.contains("private func agentsDotImage(primaryColor: NSColor, satelliteColor: NSColor) -> NSImage"),
            "Two-dot pill renderer must accept independent primary and satellite colors."
        )
        XCTAssertTrue(
            controller.contains("image.isTemplate = false"),
            "Two-dot pill image must be non-template so independent colors render directly."
        )
        XCTAssertTrue(
            controller.contains("NativeMenuPillMetrics.capsuleWidth("),
            "capsuleWidth must share NativeMenuPillMetrics so two-dot pills reserve extra width."
        )
        XCTAssertTrue(
            controller.contains("hasRunningSubagents:"),
            "Menu bar layout candidates and pill elements must pass hasRunningSubagents into capsuleWidth."
        )
        XCTAssertTrue(
            controller.contains("if let shortcutPosition {\n            statusImage = keycapImage(shortcutPosition)"),
            "Holding the shortcut modifier must keep replacing the dot icon with numbered keycaps."
        )
        XCTAssertTrue(
            controller.contains("let isReady = NativeMenuStatusPresentation.tone(for: pill) == .ready"),
            "Ready pulse and unopened border must stay gated on the lifecycle tone, never the green primary-dot override."
        )
        XCTAssertTrue(
            controller.contains("NativeMenuStatusPalette.color(for: presentation.phase, colorScheme: colorScheme)"),
            "Hover detail card capsule tint must stay tied to canonical presentation.phase."
        )
        XCTAssertTrue(
            controller.contains("NativeMenuStatusDotIndicator(presentation: presentation.dotPresentation)"),
            "Hover detail card status capsule must render the shared two-dot indicator from presentation.dotPresentation."
        )
    }

    private func pill(
        phase: NativeHelperPillPhase,
        lifecycleStatus: NativeHelperLifecycleStatus?,
        inactive: Bool? = nil,
        backgroundAgentCount: Int?,
        mainAgentReady: Bool?
    ) -> NativeHelperPill {
        NativeHelperPill(
            id: "session",
            title: "Session",
            phase: phase,
            lifecycleStatus: lifecycleStatus,
            inactive: inactive,
            backgroundAgentCount: backgroundAgentCount,
            mainAgentReady: mainAgentReady,
            priority: 0,
            accessibilityLabel: "Session"
        )
    }

    private func repositoryRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
