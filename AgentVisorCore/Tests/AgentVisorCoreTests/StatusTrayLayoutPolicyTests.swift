import CoreGraphics
import XCTest
@testable import AgentVisorCore

final class StatusTrayLayoutPolicyTests: XCTestCase {
    func testObservedLeftEdgeIgnoresStatusItemsOnOtherDisplays() {
        let externalDisplay = CGRect(x: -880, y: -1600, width: 3_840, height: 1_600)
        let statusItemFrames = [
            CGRect(x: 1_411, y: 0, width: 67, height: 39),
            CGRect(x: 2_313, y: -1_600, width: 67, height: 30),
            CGRect(x: 2_380, y: -1_600, width: 38, height: 30),
        ]

        XCTAssertEqual(
            StatusTrayLayoutPolicy.observedLeftEdge(
                targetScreenRect: externalDisplay,
                statusItemFrames: statusItemFrames
            ),
            3_193
        )
    }

    func testUnavailableObservationKeepsLastReliableEdgeOnSameScreen() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterUnavailableProbe = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: nil,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )

        XCTAssertEqual(afterUnavailableProbe, initial)
    }

    func testUnavailableObservationOnAnotherScreenInvalidatesOldEdge() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterScreenChange = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: nil,
            observedAt: 10,
            targetScreenID: "display-1",
            to: initial
        )

        XCTAssertEqual(
            afterScreenChange,
            StatusTrayLayoutSnapshot(
                targetScreenID: "display-1",
                leftEdge: nil
            )
        )
    }

    func testSafeWidthUsesLastReliableEdge() {
        let snapshot = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )

        XCTAssertEqual(
            StatusTrayLayoutPolicy.safeWidth(
                availableFrom: 1_144,
                snapshot: snapshot,
                margin: 16
            ),
            451
        )
    }

    func testNonPositiveObservationDoesNotReplaceReliableEdge() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterInvalidProbe = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 0,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )

        XCTAssertEqual(afterInvalidProbe, initial)
    }

    func testWiderReliableObservationReplacesStoredEdgeImmediately() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterTrayChanged = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_680,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )

        XCTAssertEqual(afterTrayChanged.leftEdge, 1_680)
    }

    func testUnknownInitialEdgeFailsSafeToZeroWidth() {
        let snapshot = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: nil
        )

        XCTAssertEqual(
            StatusTrayLayoutPolicy.safeWidth(
                availableFrom: 1_144,
                snapshot: snapshot,
                margin: 16
            ),
            0
        )
    }

    func testSingleNarrowerObservationDoesNotCollapseReliableEdge() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterTransientContraction = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_150,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )

        XCTAssertEqual(afterTransientContraction.leftEdge, 1_611)
        XCTAssertEqual(
            StatusTrayLayoutPolicy.safeWidth(
                availableFrom: 1_144,
                snapshot: afterTransientContraction,
                margin: 16
            ),
            451
        )
    }

    func testPersistentNarrowerObservationEventuallyApplies() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterFirstContraction = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_150,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )
        let afterConfirmedContraction = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_150,
            observedAt: 10.8,
            targetScreenID: "display-4",
            to: afterFirstContraction
        )

        XCTAssertEqual(afterConfirmedContraction.leftEdge, 1_150)
        XCTAssertNil(afterConfirmedContraction.pendingContractionSince)
        XCTAssertEqual(
            StatusTrayLayoutPolicy.safeWidth(
                availableFrom: 1_144,
                snapshot: afterConfirmedContraction,
                margin: 16
            ),
            0
        )
    }

    func testUnavailableObservationCancelsPendingContraction() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterContraction = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_150,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )
        let afterUnavailableProbe = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: nil,
            observedAt: 10.4,
            targetScreenID: "display-4",
            to: afterContraction
        )

        XCTAssertEqual(afterUnavailableProbe.leftEdge, 1_611)
        XCTAssertNil(afterUnavailableProbe.pendingContractionSince)
    }

    func testChangedContractionRestartsConfirmationWindow() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterFirstContraction = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_150,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )
        let afterChangedContraction = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_200,
            observedAt: 10.8,
            targetScreenID: "display-4",
            to: afterFirstContraction
        )

        XCTAssertEqual(afterChangedContraction.leftEdge, 1_611)
        XCTAssertEqual(afterChangedContraction.pendingContractionSince, 10.8)
    }

    func testWiderObservationCancelsPendingContraction() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterContraction = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_150,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )
        let afterRecovery = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_680,
            observedAt: 10.4,
            targetScreenID: "display-4",
            to: afterContraction
        )

        XCTAssertEqual(afterRecovery.leftEdge, 1_680)
        XCTAssertNil(afterRecovery.pendingContractionEdge)
        XCTAssertNil(afterRecovery.pendingContractionSince)
    }

    func testScreenChangeDoesNotCarryPendingContraction() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: 1_611
        )
        let afterContraction = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_150,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )
        let afterScreenChange = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_850,
            observedAt: 10.2,
            targetScreenID: "display-1",
            to: afterContraction
        )

        XCTAssertEqual(afterScreenChange.targetScreenID, "display-1")
        XCTAssertEqual(afterScreenChange.leftEdge, 1_850)
        XCTAssertNil(afterScreenChange.pendingContractionEdge)
        XCTAssertNil(afterScreenChange.pendingContractionSince)
    }

    func testFirstReliableObservationPopulatesUnknownSnapshotImmediately() {
        let initial = StatusTrayLayoutPolicy.begin(
            targetScreenID: "display-4",
            observedLeftEdge: nil
        )
        let afterReliableProbe = StatusTrayLayoutPolicy.applying(
            observedLeftEdge: 1_611,
            observedAt: 10,
            targetScreenID: "display-4",
            to: initial
        )

        XCTAssertEqual(afterReliableProbe.leftEdge, 1_611)
        XCTAssertNil(afterReliableProbe.pendingContractionEdge)
        XCTAssertNil(afterReliableProbe.pendingContractionSince)
    }

    // macOS 27 draws status items into the menu bar window, so the window list
    // has none. Items that apps added after Agent Visor sit left of its icon.
    func testEmptyWindowListUsesAccessibilityItemsLeftOfOwnIcon() {
        let display = CGRect(x: 0, y: 0, width: 2_560, height: 1_440)
        let accessibilityFrames = [
            CGRect(x: 1_830, y: 2, width: 50, height: 24),
            CGRect(x: 1_878, y: 1, width: 42, height: 26),
            CGRect(x: 1_926, y: 2, width: 24, height: 24),
            CGRect(x: 1_956, y: 2, width: 34, height: 24),
        ]

        XCTAssertEqual(
            StatusTrayLayoutPolicy.resolvedLeftEdge(
                targetScreenRect: display,
                windowListFrames: [],
                accessibilityFrames: { accessibilityFrames },
                ownItemMinX: 1_926
            ),
            1_830
        )
    }

    // Without Accessibility, macOS 27 offers no status item evidence at all.
    // Agent Visor's own icon is the last known tray boundary.
    func testNoStatusItemEvidenceFallsBackToOwnIcon() {
        let display = CGRect(x: 0, y: 0, width: 2_560, height: 1_440)

        XCTAssertEqual(
            StatusTrayLayoutPolicy.resolvedLeftEdge(
                targetScreenRect: display,
                windowListFrames: [],
                accessibilityFrames: { [] },
                ownItemMinX: 1_926
            ),
            1_926
        )
    }

    // Accessibility reports each item where its menu bar is drawn. Items on
    // the built-in display below must not narrow the external pill display.
    func testAccessibilityItemsOnAnotherDisplayDoNotNarrowPillDisplay() {
        let externalDisplay = CGRect(x: 0, y: 0, width: 2_560, height: 1_440)
        let builtInItems = [
            CGRect(x: 1_700, y: 1_442, width: 50, height: 24),
            CGRect(x: 1_760, y: 1_442, width: 24, height: 24),
        ]

        XCTAssertEqual(
            StatusTrayLayoutPolicy.resolvedLeftEdge(
                targetScreenRect: externalDisplay,
                windowListFrames: [],
                accessibilityFrames: { builtInItems },
                ownItemMinX: 1_926
            ),
            1_926
        )
    }

    // The reader skips the helper's own process, so its icon arrives as
    // ownItemMinX. Right after a restart that icon is the leftmost item.
    func testOwnIconLeftOfMeasuredItemsStillBoundsTheTray() {
        let display = CGRect(x: 0, y: 0, width: 2_560, height: 1_440)
        let otherItems = [
            CGRect(x: 1_830, y: 2, width: 50, height: 24),
            CGRect(x: 1_878, y: 1, width: 42, height: 26),
        ]

        XCTAssertEqual(
            StatusTrayLayoutPolicy.resolvedLeftEdge(
                targetScreenRect: display,
                windowListFrames: [],
                accessibilityFrames: { otherItems },
                ownItemMinX: 1_800
            ),
            1_800
        )
    }

    // Before macOS 27 the window list still lists status item windows.
    func testWindowListItemsBoundTheTrayWithoutAccessibility() {
        let display = CGRect(x: 0, y: 0, width: 2_560, height: 1_440)
        let windowListFrames = [
            CGRect(x: 1_830, y: 0, width: 50, height: 30),
            CGRect(x: 1_926, y: 0, width: 24, height: 30),
        ]

        XCTAssertEqual(
            StatusTrayLayoutPolicy.resolvedLeftEdge(
                targetScreenRect: display,
                windowListFrames: windowListFrames,
                accessibilityFrames: {
                    XCTFail("A visible status item should avoid a background scan")
                    return []
                },
                ownItemMinX: 1_926
            ),
            1_830
        )
    }

    // A frame on the pill display but not in the tray (taller than a menu
    // bar, or on the application-menu half) is not a status item.
    func testFramesOutsideTheTrayOnThePillDisplayAreIgnored() {
        let display = CGRect(x: 0, y: 0, width: 2_560, height: 1_440)
        let notTrayItems = [
            CGRect(x: 1_500, y: 0, width: 300, height: 400),
            CGRect(x: 600, y: 2, width: 50, height: 24),
        ]

        XCTAssertEqual(
            StatusTrayLayoutPolicy.resolvedLeftEdge(
                targetScreenRect: display,
                windowListFrames: [],
                accessibilityFrames: { notTrayItems },
                ownItemMinX: 1_926
            ),
            1_926
        )
    }
}
