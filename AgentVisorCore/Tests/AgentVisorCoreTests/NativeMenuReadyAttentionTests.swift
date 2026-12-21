import XCTest
@testable import AgentVisorCore

final class NativeMenuReadyAttentionTests: XCTestCase {
    func testOpenableSavedCompletionKeepsGreenPulseWithoutChangingSavedStatus() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let saved = pill(.history, attentionTier: .ready, activityAt: now,
                         completionUnseen: true, lifecycleStatus: .saved, owner: "Codex")
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: [:], pills: [saved], now: now)
        XCTAssertEqual(NativeMenuStatusPresentation.status(for: saved), "Saved")
        XCTAssertEqual(NativeMenuStatusPresentation.tone(for: saved), .ready)
        XCTAssertTrue(attention.hasActivePulse(pills: [saved], now: now.addingTimeInterval(86_400)))
        XCTAssertEqual(attention.backgroundPulse(for: saved, now: now), 0.30, accuracy: 0.001)
        XCTAssertEqual(attention.backgroundPulse(for: saved, now: now.addingTimeInterval(1.5)), 0.12, accuracy: 0.001)
    }

    func testOpenableClosedCompletionFlashesButClosedHistoryWithoutOpenDoesNot() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let closed = pill(.history, attentionTier: .ready, activityAt: now,
                          completionUnseen: true, lifecycleStatus: .closed, owner: "Codex")
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: [:], pills: [closed], now: now)
        XCTAssertEqual(NativeMenuStatusPresentation.status(for: closed), "Closed")
        XCTAssertEqual(NativeMenuStatusPresentation.tone(for: closed), .ready)
        XCTAssertTrue(attention.isUnopened(closed))
        XCTAssertTrue(attention.hasActivePulse(pills: [closed], now: now))
        XCTAssertEqual(attention.backgroundPulse(for: closed, now: now), 0.30, accuracy: 0.001)
    }

    func testReduceMotionKeepsUnopenedAttentionGreenWithoutAnimatingOrAcknowledging() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let unopened = pill(.ready, attentionTier: .ready, activityAt: now, completionUnseen: true)
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: [:], pills: [unopened], now: now)
        XCTAssertFalse(attention.hasActivePulse(pills: [unopened], now: now, reduceMotion: true))
        XCTAssertEqual(attention.opacity(id: "session", phase: .ready, attentionTier: .ready,
                                        now: now.addingTimeInterval(1.5), reduceMotion: true), 1)
        XCTAssertTrue(attention.isUnopened(unopened))
        XCTAssertEqual(attention.backgroundPulse(for: unopened, now: now, reduceMotion: true), 0)
        XCTAssertEqual(attention.statusStaleness(pill: unopened, now: now.addingTimeInterval(86_400)), 0)
        XCTAssertTrue(attention.hasActivePulse(pills: [unopened], now: now.addingTimeInterval(86_400)))
    }

    func testUnopenedCompletionKeepsBackgroundPulseAndSteadyGreenDotUntilOpened() {
        let completedAt = Date(timeIntervalSinceReferenceDate: 1_000)
        let unopened = pill(.ready, attentionTier: .ready, activityAt: completedAt, completionUnseen: true)
        let tomorrow = completedAt.addingTimeInterval(24 * 60 * 60)
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: [:], pills: [unopened], now: tomorrow)
        XCTAssertTrue(attention.hasActivePulse(pills: [unopened], now: tomorrow))
        XCTAssertEqual(attention.statusStaleness(pill: unopened, now: tomorrow), 0)
        XCTAssertEqual(attention.opacity(
            id: "session", phase: .ready, attentionTier: .ready,
            now: tomorrow.addingTimeInterval(1.5)
        ), 1)
        XCTAssertTrue(attention.isUnopened(unopened))
        XCTAssertEqual(attention.backgroundPulse(for: unopened, now: tomorrow), 0.30, accuracy: 0.001)
        XCTAssertEqual(attention.backgroundPulse(for: unopened, now: tomorrow.addingTimeInterval(1.5)),
                       0.12, accuracy: 0.001)
        XCTAssertEqual(attention.backgroundPulse(for: unopened, now: tomorrow.addingTimeInterval(3)),
                       0.30, accuracy: 0.001)
        let opened = pill(.ready, attentionTier: .acknowledgedReady, activityAt: completedAt)
        attention.present(previousPhases: ["session": .ready], pills: [opened], now: tomorrow)
        XCTAssertFalse(attention.hasActivePulse(pills: [opened], now: tomorrow))
        XCTAssertFalse(attention.isUnopened(opened))
        XCTAssertEqual(attention.backgroundPulse(for: opened, now: tomorrow), 0)
        XCTAssertEqual(attention.statusStaleness(pill: opened, now: tomorrow), 1)
    }

    func testCompletionOutlineRequiresAnUnopenedResultAndClearsWhenWorkResumes() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        var attention = NativeMenuReadyAttention()
        let legacyReady = pill(.ready, attentionTier: .ready, activityAt: now)
        attention.present(previousPhases: ["session": .working], pills: [legacyReady], now: now)
        XCTAssertFalse(attention.isUnopened(legacyReady))
        XCTAssertEqual(attention.backgroundPulse(for: legacyReady, now: now), 0)

        let unopened = pill(.ready, attentionTier: .ready, activityAt: now, completionUnseen: true)
        attention.present(previousPhases: ["session": .working], pills: [unopened], now: now)
        XCTAssertTrue(attention.isUnopened(unopened))
        attention.acknowledgeReady(id: "session")
        XCTAssertFalse(attention.isUnopened(unopened))
        XCTAssertEqual(attention.backgroundPulse(for: unopened, now: now), 0)

        let working = pill(.working)
        attention.present(previousPhases: ["session": .ready], pills: [working], now: now)
        XCTAssertFalse(attention.isUnopened(working))
        XCTAssertEqual(attention.backgroundPulse(for: working, now: now), 0)
        attention.present(previousPhases: ["session": .working], pills: [unopened], now: now)
        XCTAssertTrue(attention.isUnopened(unopened))
    }

    func testObservedReadyTransitionPulsesWithReleasedTiming() {
        let changedAt = Date(timeIntervalSinceReferenceDate: 1_000)
        var attention = NativeMenuReadyAttention()
        attention.present(
            previousPhases: ["session": .working],
            pills: [pill(.ready)],
            now: changedAt
        )

        XCTAssertTrue(attention.hasActivePulse(pills: [pill(.ready)], now: changedAt))
        XCTAssertEqual(
            attention.opacity(id: "session", phase: .ready, now: changedAt),
            1,
            accuracy: 0.001
        )
        XCTAssertEqual(
            attention.opacity(id: "session", phase: .ready, now: changedAt.addingTimeInterval(0.75)),
            0.35,
            accuracy: 0.001
        )
    }

    func testInactiveReadyRegroupingDoesNotInventACompletionPulse() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let inactive = pill(.ready, attentionTier: .history, activityAt: now.addingTimeInterval(-7_200))
        let fresh = pill(.ready, attentionTier: .ready, activityAt: now)
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: [:], pills: [inactive], now: now)
        attention.present(
            previousPhases: ["session": NativeMenuDisplayPhase.phase(for: inactive)],
            pills: [fresh], now: now
        )
        XCTAssertFalse(attention.hasActivePulse(pills: [fresh], now: now))
        XCTAssertFalse(attention.isUnopened(fresh))
        XCTAssertEqual(attention.opacity(id: "session", phase: .ready,
                                        attentionTier: .ready, now: now.addingTimeInterval(0.75)), 1)
        XCTAssertEqual(attention.backgroundPulse(for: fresh, now: now), 0)
    }

    func testRemovingUnopenedEvidenceDoesNotLeaveALegacyTransitionPulse() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let unopened = pill(.ready, attentionTier: .ready, activityAt: now, completionUnseen: true)
        let ready = pill(.ready, attentionTier: .ready, activityAt: now)
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: ["session": .working], pills: [unopened], now: now)
        XCTAssertTrue(attention.hasActivePulse(pills: [unopened], now: now))
        attention.present(previousPhases: ["session": .ready], pills: [ready], now: now)
        XCTAssertFalse(attention.hasActivePulse(pills: [ready], now: now))
        XCTAssertEqual(attention.opacity(id: "session", phase: .ready,
                                        attentionTier: .ready, now: now.addingTimeInterval(0.75)), 1)
    }

    func testInitialReadySnapshotDoesNotInventACompletion() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: [:], pills: [pill(.ready)], now: now)

        XCTAssertFalse(attention.hasActivePulse(pills: [pill(.ready)], now: now))
        XCTAssertEqual(attention.opacity(id: "session", phase: .ready, now: now), 1)
    }

    func testRepeatedReadySnapshotDoesNotRestartExpiredPulse() {
        let changedAt = Date(timeIntervalSinceReferenceDate: 1_000)
        let expiredAt = changedAt.addingTimeInterval(ReadyAttentionPolicy.defaultPulseWindow)
        var attention = NativeMenuReadyAttention()
        attention.present(
            previousPhases: ["session": .working],
            pills: [pill(.ready)],
            now: changedAt
        )
        attention.present(
            previousPhases: ["session": .ready],
            pills: [pill(.ready)],
            now: expiredAt
        )

        XCTAssertFalse(attention.hasActivePulse(pills: [pill(.ready)], now: expiredAt))
    }

    func testReadyActivationAcknowledgesPulse() {
        let changedAt = Date(timeIntervalSinceReferenceDate: 1_000)
        var attention = NativeMenuReadyAttention()
        attention.present(
            previousPhases: ["session": .working],
            pills: [pill(.ready)],
            now: changedAt
        )
        attention.acknowledgeReady(id: "session")

        XCTAssertEqual(attention.acknowledgedReadyIDs, ["session"])
        XCTAssertFalse(attention.hasActivePulse(pills: [pill(.ready)], now: changedAt))
        XCTAssertEqual(attention.opacity(id: "session", phase: .ready, now: changedAt), 1)
    }

    func testPresentedSharedAttentionSynchronizesAcknowledgment() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        var attention = NativeMenuReadyAttention()

        attention.present(
            previousPhases: ["session": .ready],
            pills: [pill(.ready, attentionTier: .acknowledgedReady)],
            now: now
        )
        XCTAssertEqual(attention.acknowledgedReadyIDs, ["session"])

        attention.present(
            previousPhases: ["session": .ready],
            pills: [pill(.ready, attentionTier: .ready)],
            now: now
        )
        XCTAssertEqual(attention.acknowledgedReadyIDs, [])
    }

    func testReadyColorFadesWithAgeWithoutAcknowledgingTheCompletion() {
        let activityAt = Date(timeIntervalSinceReferenceDate: 1_000)
        let readyPill = pill(.ready, activityAt: activityAt)
        let later = activityAt.addingTimeInterval(24 * 60 * 60)
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: [:], pills: [readyPill], now: later)
        XCTAssertEqual(attention.statusStaleness(pill: readyPill, now: activityAt), 0)
        XCTAssertEqual(attention.statusStaleness(
            pill: readyPill, now: activityAt.addingTimeInterval(21 * 60)
        ), 0.5, accuracy: 0.001)
        XCTAssertEqual(attention.statusStaleness(
            pill: readyPill, now: activityAt.addingTimeInterval(42 * 60)
        ), 1)
        XCTAssertEqual(attention.statusStaleness(pill: readyPill, now: later), 1)
        XCTAssertFalse(attention.isAcknowledged(readyPill))
        XCTAssertFalse(attention.hasActivePulse(pills: [readyPill], now: later))
    }

    func testHistoryAttentionSuppressesPulseWhileReadyPhaseKeepsItsAgeFade() {
        let changedAt = Date(timeIntervalSinceReferenceDate: 1_000)
        let stalePill = pill(.ready, attentionTier: .history, activityAt: changedAt)
        var attention = NativeMenuReadyAttention()
        attention.present(
            previousPhases: ["session": .working],
            pills: [stalePill],
            now: changedAt
        )

        XCTAssertFalse(attention.hasActivePulse(pills: [stalePill], now: changedAt))
        XCTAssertEqual(
            attention.opacity(
                id: "session", phase: .ready, attentionTier: .history, now: changedAt
            ),
            1,
            accuracy: 0.001
        )
        XCTAssertEqual(
            attention.statusStaleness(
                pill: stalePill, now: changedAt.addingTimeInterval(21 * 60)
            ),
            0.5,
            accuracy: 0.001
        )
    }

    func testUnavailableUnopenedCompletionRetainsAttentionButClosedHistoryDoesNot() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let unavailable = pill(
            .history, attentionTier: .ready, activityAt: now,
            completionUnseen: true, lifecycleStatus: .unavailable, owner: "Paseo"
        )
        let closed = pill(
            .history, attentionTier: .ready, activityAt: now,
            completionUnseen: true, lifecycleStatus: .closed
        )
        var attention = NativeMenuReadyAttention()

        attention.present(previousPhases: [:], pills: [unavailable], now: now)
        XCTAssertEqual(NativeMenuStatusPresentation.tone(for: unavailable), .ready)
        XCTAssertTrue(attention.isUnopened(unavailable))
        XCTAssertEqual(attention.statusStaleness(pill: unavailable, now: now), 0)
        XCTAssertTrue(attention.hasActivePulse(pills: [unavailable], now: now))
        XCTAssertEqual(attention.backgroundPulse(for: unavailable, now: now), 0.30, accuracy: 0.001)

        attention.present(previousPhases: [:], pills: [closed], now: now)
        XCTAssertFalse(attention.isUnopened(closed))
    }

    func testUnopenedReappearanceKeepsInspectorActivityTiming() {
        let completedAt = Date(timeIntervalSinceReferenceDate: 1_000)
        let observedAt = completedAt.addingTimeInterval(60)
        let later = completedAt.addingTimeInterval(120)
        let unopened = pill(
            .ready, attentionTier: .ready, activityAt: completedAt, completionUnseen: true
        )
        var attention = NativeMenuReadyAttention()

        attention.present(previousPhases: [:], pills: [unopened], now: observedAt)
        let beforeHidden = attention.backgroundPulse(for: unopened, now: later)
        attention.present(previousPhases: ["session": .ready], pills: [], now: later)
        attention.present(previousPhases: [:], pills: [unopened], now: later)

        XCTAssertTrue(attention.isUnopened(unopened))
        XCTAssertEqual(attention.backgroundPulse(for: unopened, now: later), beforeHidden, accuracy: 0.001)
        XCTAssertEqual(
            attention.opacity(
                id: "session", phase: .ready, attentionTier: .ready, now: later
            ),
            1,
            accuracy: 0.001
        )
    }

    func testNewUnopenedCompletionPulsesEvenWhenWorkingWasNotObserved() {
        let changedAt = Date(timeIntervalSinceReferenceDate: 1_000)
        let oldHistory = pill(.ready, attentionTier: .history)
        let freshReady = pill(.ready, attentionTier: .ready, completionUnseen: true)
        var attention = NativeMenuReadyAttention()

        attention.present(
            previousPhases: ["session": NativeMenuDisplayPhase.phase(for: oldHistory)],
            pills: [freshReady],
            now: changedAt
        )

        XCTAssertTrue(attention.hasActivePulse(pills: [freshReady], now: changedAt))
    }

    func testOpeningCompletionKeepsItsColorAgeAndNextCompletionIsUnseen() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let readyPill = pill(.ready, activityAt: now)
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: [:], pills: [readyPill], now: now)
        attention.acknowledgeReady(id: "session")
        XCTAssertTrue(attention.isAcknowledged(readyPill))
        XCTAssertEqual(attention.statusStaleness(
            pill: readyPill, now: now.addingTimeInterval(21 * 60)
        ), 0.5, accuracy: 0.001)
        XCTAssertFalse(attention.hasActivePulse(pills: [readyPill], now: now))

        attention.present(previousPhases: ["session": .ready], pills: [pill(.working)], now: now)
        attention.present(previousPhases: ["session": .working], pills: [readyPill], now: now)
        XCTAssertFalse(attention.isAcknowledged(readyPill))
        XCTAssertTrue(attention.hasActivePulse(pills: [readyPill], now: now))
    }

    func testMissingFutureAndNonReadyActivityDoNotInventAge() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let attention = NativeMenuReadyAttention()
        XCTAssertEqual(attention.statusStaleness(pill: pill(.ready), now: now), 0)
        XCTAssertEqual(attention.statusStaleness(
            pill: pill(.ready, activityAt: now.addingTimeInterval(60)), now: now
        ), 0)
        XCTAssertEqual(attention.statusStaleness(
            pill: pill(.working, activityAt: now.addingTimeInterval(-3600)), now: now
        ), 0)
    }

    func testPresentedAcknowledgmentWinsEvenWhenHelperMissedTheReadyBoundary() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let readyPill = pill(.ready, attentionTier: .acknowledgedReady, activityAt: now)
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: ["session": .working], pills: [readyPill], now: now)
        XCTAssertEqual(attention.acknowledgedReadyIDs, ["session"])
        XCTAssertTrue(attention.isAcknowledged(readyPill))
        XCTAssertFalse(attention.hasActivePulse(pills: [readyPill], now: now))
    }

    func testWorkingPillWithMainAgentReadyNeverTriggersReadyPulseOrUnopenedBorder() {
        let now = Date(timeIntervalSinceReferenceDate: 1_000)
        let workingMainReady = NativeHelperPill(
            id: "session",
            title: "Coordinate subagents",
            inspector: NativeHelperSessionInspector(
                status: "Working",
                runtimeItems: ["Antigravity"],
                detailRows: [],
                projectPath: "~/Codes/agent-visor",
                activityAt: now.formatted(.iso8601),
                context: nil
            ),
            phase: .working,
            lifecycleStatus: .working,
            attentionTier: .working,
            backgroundAgentCount: 2,
            mainAgentReady: true,
            priority: 0,
            accessibilityLabel: "Coordinate subagents, Working, 2 agents running"
        )
        var attention = NativeMenuReadyAttention()
        attention.present(previousPhases: ["session": .working], pills: [workingMainReady], now: now)

        XCTAssertEqual(NativeMenuStatusPresentation.status(for: workingMainReady), "Working")
        XCTAssertEqual(NativeMenuStatusPresentation.tone(for: workingMainReady), .working)
        XCTAssertEqual(
            NativeMenuStatusPresentation.dotPresentation(for: workingMainReady),
            NativeMenuStatusDotPresentation(primaryTone: .ready, satelliteTone: .working)
        )
        XCTAssertFalse(attention.isUnopened(workingMainReady))
        XCTAssertFalse(attention.hasActivePulse(pills: [workingMainReady], now: now))
        XCTAssertEqual(attention.backgroundPulse(for: workingMainReady, now: now), 0)
        XCTAssertEqual(
            attention.opacity(
                id: "session",
                phase: workingMainReady.phase,
                attentionTier: workingMainReady.attentionTier,
                now: now.addingTimeInterval(0.75)
            ),
            1
        )
        XCTAssertEqual(
            attention.statusStaleness(pill: workingMainReady, now: now.addingTimeInterval(3_600)),
            0
        )

        // Once subagents finish and the session enters Ready with unopened completion, pulse engages normally.
        let finished = pill(.ready, attentionTier: .ready, activityAt: now, completionUnseen: true)
        attention.present(previousPhases: ["session": .working], pills: [finished], now: now)
        XCTAssertTrue(attention.isUnopened(finished))
        XCTAssertTrue(attention.hasActivePulse(pills: [finished], now: now))
        XCTAssertEqual(attention.backgroundPulse(for: finished, now: now), 0.30, accuracy: 0.001)
    }

    private func pill(
        _ phase: NativeHelperPillPhase,
        attentionTier: NativeHelperSessionAttentionTier? = nil,
        activityAt: Date? = nil,
        completionUnseen: Bool? = nil,
        lifecycleStatus: NativeHelperLifecycleStatus? = nil,
        owner: String? = nil
    ) -> NativeHelperPill {
        NativeHelperPill(
            id: "session",
            title: "Session",
            owner: owner,
            inspector: activityAt.map {
                NativeHelperSessionInspector(
                    status: "Ready",
                    runtimeItems: ["Pi · Ghostty"],
                    detailRows: [],
                    projectPath: "~/Codes/agent-visor",
                    activityAt: $0.formatted(.iso8601),
                    context: nil
                )
            },
            phase: phase,
            lifecycleStatus: lifecycleStatus,
            attentionTier: attentionTier,
            completionUnseen: completionUnseen,
            priority: 0,
            accessibilityLabel: "Session"
        )
    }
}
