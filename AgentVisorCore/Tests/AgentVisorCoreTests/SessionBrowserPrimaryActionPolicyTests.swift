import XCTest
@testable import AgentVisorCore

final class SessionBrowserPrimaryActionPolicyTests: XCTestCase {
    func testFooterLabelsDescribeStableIntentWithoutNamingAProvider() {
        XCTAssertEqual(
            SessionBrowserPrimaryActionPolicy.footerLabel(for: .openOriginal),
            "Open source app"
        )
        XCTAssertNil(SessionBrowserPrimaryActionPolicy.footerLabel(for: .none))
    }

    func testSourceAppIsTheRowActionWhenAvailable() {
        XCTAssertEqual(
            SessionBrowserPrimaryActionPolicy.action(canOpenOriginal: true),
            .openOriginal
        )
    }

    func testRowHasNoInventedDestinationWhenOwnerRoutingIsUnavailable() {
        XCTAssertEqual(
            SessionBrowserPrimaryActionPolicy.action(canOpenOriginal: false),
            .none
        )
    }
}
